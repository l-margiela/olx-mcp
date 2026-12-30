import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  isInitializeRequest,
  isJSONRPCRequest,
  JSONRPCMessageSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js';
import {
  DEFAULT_MAX_CONCURRENCY,
  isLoopbackHost,
  loopbackAllowedHosts,
  normalizeBindHost,
  validateAllowedHosts,
  validateAllowedOrigins,
} from '../cli/options.js';

export const MCP_PATH = '/mcp';
export const HEALTH_PATH = '/health';
export const DEFAULT_MAX_BODY_BYTES = 65_536;
export const DEFAULT_MAX_QUEUE_SIZE = 16;
export const DEFAULT_MAX_CONNECTIONS = 128;

const HTTP_ALLOW_METHODS = 'POST, OPTIONS';
// Include GET and DELETE in CORS preflight so browser MCP clients (e.g. MCP Inspector /
// StreamableHTTPClientTransport) can probe SSE/session endpoints and observe HTTP 405
// cleanly instead of failing preflight with a CORS TypeError.
const CORS_ALLOW_METHODS = 'GET, POST, DELETE, OPTIONS';
const CORS_ALLOW_HEADERS =
  'Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID';
const CORS_EXPOSE_HEADERS = 'MCP-Protocol-Version, Mcp-Session-Id, WWW-Authenticate, Retry-After';

export interface HttpTransportOptions {
  readonly host: string;
  readonly port: number;
  /**
   * Exact `Host` header values to accept (case-insensitive).
   * When omitted on a loopback bind, automatically resolved from the bound port after `listen()`.
   */
  readonly allowedHosts?: readonly string[] | undefined;
  /** Explicitly disable `Host` header validation (required on non-loopback without `allowedHosts`). */
  readonly allowAnyHost?: boolean | undefined;
  /** Exact `Origin` header values accepted for browser clients. Empty rejects all `Origin` headers. */
  readonly allowedOrigins?: readonly string[] | undefined;
  /** Optional Bearer token required on `/mcp` requests. */
  readonly authToken?: string | undefined;
  /** Maximum concurrent `tools/call` executions in flight (default 4). */
  readonly maxConcurrency?: number | undefined;
  /** Maximum queued `tools/call` requests waiting for a slot before returning 503 (default 16). */
  readonly maxQueueSize?: number | undefined;
  /** Maximum JSON request body size in bytes (default 64 KiB). */
  readonly maxBodyBytes?: number | undefined;
  /** Readiness callback backing `GET /health` (returns 503 when false). */
  readonly isHealthy?: (() => boolean) | undefined;
}

export interface RunningHttpServer {
  readonly server: HttpServer;
  /** The actual address (useful when started with port 0). */
  readonly address: AddressInfo;
  /** Effective lowercase `Host` allow-list active on this server (empty when `allowAnyHost` is true). */
  readonly allowedHosts: readonly string[];
  close(): Promise<void>;
}

interface ResolvedHttpConfig {
  readonly allowedHosts?: ReadonlySet<string>;
  readonly healthLoopbackHosts: ReadonlySet<string>;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly authTokenDigest?: Buffer;
  readonly maxBodyBytes: number;
  readonly isHealthy: () => boolean;
  readonly limiter: RequestLimiter;
}

/**
 * Bounded concurrency semaphore with abortable queueing for HTTP backpressure.
 */
class RequestLimiter {
  private active = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];

  constructor(
    private readonly maxConcurrency: number,
    private readonly maxQueueSize: number
  ) {}

  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      throw new ClientDisconnectedError();
    }

    if (this.active < this.maxConcurrency) {
      this.active++;
      return this.createRelease();
    }

    if (this.waiters.length >= this.maxQueueSize) {
      throw new ServerBusyError();
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(entry);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new ClientDisconnectedError());
      };
      const entry = {
        resolve: () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject,
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(entry);
    });

    const release = this.createRelease();
    if (signal.aborted) {
      release();
      throw new ClientDisconnectedError();
    }
    return release;
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        // Transfer permit ownership directly to the next waiter so a concurrent
        // caller cannot slip in across microtasks and exceed maxConcurrency.
        next.resolve();
      } else {
        this.active--;
      }
    };
  }
}

class ClientDisconnectedError extends Error {
  constructor() {
    super('Client disconnected');
  }
}

class ServerBusyError extends Error {
  constructor() {
    super('Server busy');
  }
}

class HttpRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: number,
    message: string
  ) {
    super(message);
  }
}

/**
 * Serve MCP over Streamable HTTP in stateless JSON-response mode.
 *
 * Every POST to /mcp gets a fresh protocol server and transport (no session state),
 * enforcing DNS-rebinding Host validation, MCP-spec Origin validation + CORS preflight,
 * optional Bearer authentication, body-size limits, no JSON-RPC batching, bounded
 * `tools/call` concurrency with backpressure, and client-disconnect cancellation.
 */
export async function startHttpServer(
  createProtocolServer: (signal?: AbortSignal) => Server,
  options: HttpTransportOptions
): Promise<RunningHttpServer> {
  const bindHost = normalizeBindHost(options.host);
  if (!bindHost) {
    throw new Error('Invalid host "". Expected a non-empty bind address.');
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error(`Invalid port "${options.port}". Expected an integer between 0 and 65535.`);
  }

  const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new Error(`Invalid maxConcurrency "${maxConcurrency}". Expected an integer >= 1.`);
  }

  const maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
  if (!Number.isInteger(maxQueueSize) || maxQueueSize < 0) {
    throw new Error(`Invalid maxQueueSize "${maxQueueSize}". Expected an integer >= 0.`);
  }

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new Error(`Invalid maxBodyBytes "${maxBodyBytes}". Expected an integer >= 1.`);
  }

  const allowAnyHost = options.allowAnyHost ?? false;
  const explicitHosts =
    options.allowedHosts && options.allowedHosts.length > 0
      ? validateAllowedHosts(options.allowedHosts)
      : undefined;
  if (!allowAnyHost && !explicitHosts && !isLoopbackHost(bindHost)) {
    throw new Error(
      `Non-loopback bind host "${bindHost}" requires allowedHosts or allowAnyHost: true.`
    );
  }

  const allowedOrigins = new Set(
    options.allowedOrigins && options.allowedOrigins.length > 0
      ? validateAllowedOrigins(options.allowedOrigins)
      : []
  );

  const trimmedAuthToken = options.authToken?.trim();
  if (options.authToken !== undefined && !trimmedAuthToken) {
    throw new Error('Invalid authToken: token cannot be empty or whitespace-only.');
  }
  const authTokenDigest = trimmedAuthToken ? sha256(trimmedAuthToken) : undefined;
  const isHealthy = options.isHealthy ?? (() => true);

  const configRef: { current?: ResolvedHttpConfig } = {};

  const httpServer = createServer((req, res) => {
    if (!configRef.current) {
      sendJsonRpcError(req, res, 503, -32000, 'Server starting');
      return;
    }
    handleRequest(req, res, createProtocolServer, configRef.current).catch(error => {
      console.error('Error handling MCP HTTP request:', error);
      if (!res.headersSent) {
        sendJsonRpcError(req, res, 500, -32603, 'Internal server error');
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  // Bound Slowloris / stalled-socket and connection-exhaustion exposure while
  // scaling above configured concurrency + queue depth so /health stays reachable.
  httpServer.headersTimeout = 15_000;
  httpServer.requestTimeout = 30_000;
  httpServer.keepAliveTimeout = 5_000;
  httpServer.maxConnections = Math.max(
    DEFAULT_MAX_CONNECTIONS,
    (maxConcurrency + maxQueueSize) * 4
  );

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port, bindHost, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address() as AddressInfo;
  const loopbackHosts = loopbackAllowedHosts(address.port, bindHost);
  const effectiveAllowedHosts = allowAnyHost ? [] : (explicitHosts ?? loopbackHosts);

  configRef.current = {
    allowedHosts: allowAnyHost ? undefined : new Set(effectiveAllowedHosts),
    healthLoopbackHosts: new Set(loopbackHosts),
    allowedOrigins,
    authTokenDigest,
    maxBodyBytes,
    isHealthy,
    limiter: new RequestLimiter(maxConcurrency, maxQueueSize),
  };

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolve, reject) => {
      if (!httpServer.listening) {
        resolve();
        return;
      }
      // Stop accepting new connections first, close idle keep-alive sockets immediately,
      // and force-close any remaining in-flight sockets after a brief drain window.
      const forceTimer = setTimeout(() => {
        httpServer.closeAllConnections?.();
      }, 2_000);
      forceTimer.unref?.();

      httpServer.close(error => {
        clearTimeout(forceTimer);
        if (error) reject(error);
        else resolve();
      });
      // closeIdleConnections / closeAllConnections were added in Node 18.2.0.
      httpServer.closeIdleConnections?.();
    });
    return closePromise;
  };

  return {
    server: httpServer,
    address,
    allowedHosts: effectiveAllowedHosts,
    close,
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  createProtocolServer: (signal?: AbortSignal) => Server,
  config: ResolvedHttpConfig
): Promise<void> {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  if (config.allowedOrigins.size > 0) {
    res.setHeader('Vary', 'Origin');
  }

  // 1. Validate origin-form request target before any routing.
  const rawUrl = req.url;
  if (!rawUrl || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
    sendJsonRpcError(req, res, 400, -32600, 'Bad Request: Invalid request target');
    return;
  }

  let pathname: string;
  try {
    pathname = new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    sendJsonRpcError(req, res, 400, -32600, 'Bad Request: Invalid request target');
    return;
  }

  // 2. DNS rebinding protection: validate Host on every route.
  // Read-only GET/HEAD /health also permits loopback Host values so container
  // healthchecks (e.g. curl http://127.0.0.1:3000/health) work alongside --allowed-hosts.
  if (config.allowedHosts) {
    const rawHost = req.headers.host;
    const normalizedHost = typeof rawHost === 'string' ? rawHost.trim().toLowerCase() : '';
    const isHealthProbe =
      pathname === HEALTH_PATH && (req.method === 'GET' || req.method === 'HEAD');
    const hostAllowed =
      normalizedHost.length > 0 &&
      (config.allowedHosts.has(normalizedHost) ||
        (isHealthProbe && config.healthLoopbackHosts.has(normalizedHost)));
    if (!hostAllowed) {
      sendJsonRpcError(req, res, 403, -32000, 'Forbidden: Invalid Host header');
      return;
    }
  }

  // 3. MCP Streamable HTTP Origin validation + CORS headers for explicitly allowed origins.
  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    if (typeof rawOrigin !== 'string' || !config.allowedOrigins.has(rawOrigin)) {
      sendJsonRpcError(req, res, 403, -32000, 'Forbidden: Invalid Origin header');
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', rawOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
  }

  // 4. Health / readiness probe (unauthenticated so orchestrators can probe without secrets).
  if (pathname === HEALTH_PATH) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendJsonRpcError(req, res, 405, -32000, 'Method not allowed.');
      return;
    }
    const healthy = config.isHealthy();
    const status = healthy ? 200 : 503;
    const payload = healthy ? '{"status":"ok"}' : '{"status":"unhealthy"}';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (hasUnreadRequestBody(req, false)) {
      applyUnreadBodyClose(req, res, headers, true);
    }
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : payload);
    return;
  }

  if (pathname !== MCP_PATH) {
    sendJsonRpcError(req, res, 404, -32000, 'Not found');
    return;
  }

  // 5. CORS preflight for browser clients on allowed origins (must remain unauthenticated).
  if (req.method === 'OPTIONS') {
    const headers: Record<string, string> = { Allow: HTTP_ALLOW_METHODS };
    if (rawOrigin !== undefined) {
      headers['Access-Control-Allow-Methods'] = CORS_ALLOW_METHODS;
      headers['Access-Control-Allow-Headers'] = CORS_ALLOW_HEADERS;
      headers['Access-Control-Max-Age'] = '600';
    }
    if (hasUnreadRequestBody(req, false)) {
      applyUnreadBodyClose(req, res, headers, true);
    }
    res.writeHead(204, headers);
    res.end();
    return;
  }

  // 6. Optional Bearer authentication on /mcp (checked before 405 so unauthenticated probes get 401).
  if (
    config.authTokenDigest &&
    !hasValidBearerToken(req.headers.authorization, config.authTokenDigest)
  ) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    sendJsonRpcError(req, res, 401, -32000, 'Unauthorized');
    return;
  }

  // 7. Stateless mode: no SSE stream to resume (GET) and no session to terminate (DELETE).
  if (req.method !== 'POST') {
    res.setHeader('Allow', HTTP_ALLOW_METHODS);
    sendJsonRpcError(req, res, 405, -32000, 'Method not allowed.');
    return;
  }

  // 8. Validate Content-Type and Accept headers before reading body or allocating server instances.
  const contentTypeHeader = req.headers['content-type'];
  if (!isJsonContentType(contentTypeHeader)) {
    sendJsonRpcError(
      req,
      res,
      415,
      -32000,
      'Unsupported Media Type: Content-Type must be application/json'
    );
    return;
  }
  // Normalize case-insensitive RFC 9110 media type before passing to SDK v1.17.4, which
  // checks content-type.includes("application/json") case-sensitively.
  req.headers['content-type'] = 'application/json';

  const acceptHeader = req.headers.accept;
  if (!acceptsJson(acceptHeader)) {
    sendJsonRpcError(req, res, 406, -32000, 'Not Acceptable: Client must accept application/json');
    return;
  }
  // SDK v1.17.4 checks Accept case-sensitively for both tokens even with enableJsonResponse: true.
  // Normalize unconditionally after verifying JSON acceptance so curl and uppercase headers work.
  req.headers.accept = 'application/json, text/event-stream';

  // 9. Read & parse bounded JSON body; pre-validate JSON-RPC 2.0 and MCP-Protocol-Version
  // so invalid payloads return clean application/json 400s without leaking ZodErrors or taking slots.
  let parsedBody: unknown;
  try {
    parsedBody = await readJsonBody(req, config.maxBodyBytes);
  } catch (error) {
    if (error instanceof ClientDisconnectedError) return;
    if (error instanceof HttpRequestError) {
      sendJsonRpcError(req, res, error.status, error.code, error.message);
      return;
    }
    throw error;
  }

  if (Array.isArray(parsedBody)) {
    sendJsonRpcError(req, res, 400, -32600, 'Invalid Request: JSON-RPC batching is not supported');
    return;
  }

  const parsedMessage = JSONRPCMessageSchema.safeParse(parsedBody);
  if (!parsedMessage.success) {
    sendJsonRpcError(req, res, 400, -32600, 'Invalid Request: Invalid JSON-RPC 2.0 message');
    return;
  }
  const message = parsedMessage.data;

  if (!isInitializeRequest(message)) {
    const rawVersion = req.headers['mcp-protocol-version'];
    if (rawVersion !== undefined) {
      const protocolVersion = Array.isArray(rawVersion)
        ? rawVersion[rawVersion.length - 1]
        : rawVersion;
      if (!protocolVersion || !SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)) {
        sendJsonRpcError(
          req,
          res,
          400,
          -32000,
          `Bad Request: Unsupported protocol version (supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')})`
        );
        return;
      }
    }
  }

  // 10. Propagate client disconnect cancellation and bound heavy tools/call concurrency
  // without starving lightweight control-plane calls (initialize, notifications, tools/list, ping).
  if (res.closed || res.destroyed || res.writableEnded) return;

  const requestAbort = new AbortController();
  const markDisconnected = () => {
    if (!res.writableEnded) {
      requestAbort.abort(new ClientDisconnectedError());
    }
  };
  res.on('close', markDisconnected);

  const requiresScrapeSlot = isJSONRPCRequest(message) && message.method === 'tools/call';
  let releaseSlot: (() => void) | undefined;
  if (requiresScrapeSlot) {
    try {
      releaseSlot = await config.limiter.acquire(requestAbort.signal);
    } catch (error) {
      res.off('close', markDisconnected);
      if (error instanceof ClientDisconnectedError) return;
      if (error instanceof ServerBusyError) {
        res.setHeader('Retry-After', '5');
        sendJsonRpcError(req, res, 503, -32000, 'Server busy: too many concurrent requests');
        return;
      }
      throw error;
    }
  }

  let transport: StreamableHTTPServerTransport | undefined;
  let server: Server | undefined;
  let closed = false;
  const closeTransportAndServer = () => {
    if (closed) return;
    closed = true;
    void transport?.close().catch(() => {});
    void server?.close().catch(() => {});
  };

  try {
    if (res.closed || res.destroyed || res.writableEnded) return;

    server = createProtocolServer(requestAbort.signal);
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      // Host and Origin validation are enforced above across all routes and methods.
      enableDnsRebindingProtection: false,
    });

    transport.onerror = error => {
      if (requestAbort.signal.aborted) return;
      console.error('MCP HTTP transport error:', error);
    };
    server.onerror = error => {
      if (requestAbort.signal.aborted) return;
      console.error('MCP protocol server error:', error);
    };

    const responseDone =
      res.writableFinished || res.closed || res.destroyed
        ? Promise.resolve()
        : new Promise<void>(resolve => {
            const onDone = () => {
              res.off('finish', onDone);
              res.off('close', onDone);
              closeTransportAndServer();
              resolve();
            };
            res.once('finish', onDone);
            res.once('close', onDone);
          });

    await server.connect(transport);
    await transport.handleRequest(req, res, message);
    await responseDone;
  } finally {
    res.off('close', markDisconnected);
    closeTransportAndServer();
    releaseSlot?.();
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function hasValidBearerToken(authorization: string | undefined, expectedDigest: Buffer): boolean {
  if (typeof authorization !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const token = match?.[1]?.trim();
  if (!token) return false;
  return timingSafeEqual(sha256(token), expectedDigest);
}

function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false;
  const parts = header.split(';');
  const mediaType = parts[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') return false;
  for (let i = 1; i < parts.length; i++) {
    const param = parts[i]?.trim();
    if (!param) continue;
    const eq = param.indexOf('=');
    if (eq === -1) continue;
    if (param.slice(0, eq).trim().toLowerCase() === 'charset') {
      const rawValue = param.slice(eq + 1).trim();
      const unquoted =
        rawValue.startsWith('"') && rawValue.endsWith('"')
          ? rawValue.slice(1, -1).trim()
          : rawValue;
      const normalized = unquoted.toLowerCase();
      if (normalized !== 'utf-8' && normalized !== 'utf8') {
        return false;
      }
    }
  }
  return true;
}

function acceptsJson(header: string | undefined): boolean {
  if (!header || !header.trim()) return true;
  const ranges = header
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  if (ranges.length === 0) return true;

  return ranges.some(part => {
    const [rawType, ...params] = part.split(';');
    const mediaType = rawType?.trim().toLowerCase();
    if (mediaType !== 'application/json' && mediaType !== 'application/*' && mediaType !== '*/*') {
      return false;
    }
    for (const param of params) {
      const trimmed = param.trim();
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      if (trimmed.slice(0, eq).trim().toLowerCase() === 'q') {
        const q = Number(trimmed.slice(eq + 1).trim());
        if (!Number.isFinite(q) || q <= 0) return false;
      }
    }
    return true;
  });
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const rawContentLength = req.headers['content-length'];
  if (rawContentLength !== undefined) {
    const contentLength = Number(rawContentLength);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.pause();
      throw new HttpRequestError(
        413,
        -32000,
        `Payload Too Large: Request body exceeds ${maxBytes} bytes`
      );
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(
          new HttpRequestError(
            413,
            -32000,
            `Payload Too Large: Request body exceeds ${maxBytes} bytes`
          )
        );
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = () =>
      fail(new HttpRequestError(400, -32700, 'Parse error: Request stream failed'));
    const onAborted = () => fail(new ClientDisconnectedError());
    const onClose = () => {
      if (!settled && (!req.complete || !req.readableEnded)) {
        fail(new ClientDisconnectedError());
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });

  const text = Buffer.concat(chunks, totalBytes).toString('utf8');
  if (!text.trim()) {
    throw new HttpRequestError(400, -32700, 'Parse error: Empty request body');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpRequestError(400, -32700, 'Parse error: Invalid JSON');
  }
}

function hasUnreadRequestBody(req: IncomingMessage, includeBodyBearingMethods: boolean): boolean {
  if (req.complete) return false;
  return (
    req.headers['transfer-encoding'] !== undefined ||
    (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
    (includeBodyBearingMethods &&
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      req.method !== 'OPTIONS')
  );
}

function applyUnreadBodyClose(
  req: IncomingMessage,
  res: ServerResponse,
  headers: Record<string, string>,
  forceClose = false
): void {
  if (!forceClose && !hasUnreadRequestBody(req, true)) return;
  req.pause();
  res.shouldKeepAlive = false;
  headers['Connection'] = 'close';
  res.once('finish', () => {
    if (req.destroyed) return;
    const timer = setTimeout(() => {
      if (!req.destroyed) req.destroy();
    }, 250);
    timer.unref?.();
    req.once('close', () => clearTimeout(timer));
  });
}

function sendJsonRpcError(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  code: number,
  message: string
): void {
  if (res.destroyed || res.writableEnded) return;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  applyUnreadBodyClose(req, res, headers, status === 413);
  res
    .writeHead(status, headers)
    .end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}
