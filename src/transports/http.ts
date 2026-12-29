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
import { DEFAULT_MAX_CONCURRENCY, isLoopbackHost, loopbackAllowedHosts } from '../cli/options.js';

export const MCP_PATH = '/mcp';
export const HEALTH_PATH = '/health';
export const DEFAULT_MAX_BODY_BYTES = 65_536;
export const DEFAULT_MAX_QUEUE_SIZE = 16;
export const DEFAULT_MAX_CONNECTIONS = 64;

const CORS_ALLOW_METHODS = 'POST, OPTIONS';
const CORS_ALLOW_HEADERS =
  'Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Session-Id';
const CORS_EXPOSE_HEADERS = 'MCP-Protocol-Version, Mcp-Session-Id';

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
  /** Maximum concurrent `/mcp` POST requests in flight (default 4). */
  readonly maxConcurrency?: number | undefined;
  /** Maximum queued `/mcp` POST requests waiting for a slot before returning 503 (default 16). */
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
    cleanup: () => void;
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
        cleanup: () => signal.removeEventListener('abort', onAbort),
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(entry);
    });

    this.active++;
    return this.createRelease();
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.waiters.shift();
      if (next) next.resolve();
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
 * concurrency with backpressure, and client-disconnect cancellation.
 */
export async function startHttpServer(
  createProtocolServer: (signal?: AbortSignal) => Server,
  options: HttpTransportOptions
): Promise<RunningHttpServer> {
  const allowAnyHost = options.allowAnyHost ?? false;
  const explicitHosts = options.allowedHosts
    ?.map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
  if (
    !allowAnyHost &&
    (!explicitHosts || explicitHosts.length === 0) &&
    !isLoopbackHost(options.host)
  ) {
    throw new Error(
      `Non-loopback bind host "${options.host}" requires allowedHosts or allowAnyHost: true.`
    );
  }

  const allowedOrigins = new Set(
    (options.allowedOrigins ?? [])
      .map(origin => origin.trim())
      .filter(origin => origin.length > 0 && origin !== '*' && origin.toLowerCase() !== 'null')
  );
  const authTokenDigest = options.authToken ? sha256(options.authToken) : undefined;
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  const maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const isHealthy = options.isHealthy ?? (() => true);

  const configRef: { current?: ResolvedHttpConfig } = {};

  const httpServer = createServer((req, res) => {
    if (!configRef.current) {
      sendJsonRpcError(res, 503, -32000, 'Server starting');
      return;
    }
    handleRequest(req, res, createProtocolServer, configRef.current).catch(error => {
      console.error('Error handling MCP HTTP request:', error);
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, 'Internal server error');
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  // Bound Slowloris / stalled-socket and connection-exhaustion exposure.
  httpServer.headersTimeout = 15_000;
  httpServer.requestTimeout = 30_000;
  httpServer.keepAliveTimeout = 5_000;
  httpServer.maxConnections = DEFAULT_MAX_CONNECTIONS;

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port, options.host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address() as AddressInfo;
  const effectiveAllowedHosts = allowAnyHost
    ? []
    : explicitHosts && explicitHosts.length > 0
      ? [...new Set(explicitHosts)]
      : loopbackAllowedHosts(address.port);

  configRef.current = {
    allowedHosts: allowAnyHost ? undefined : new Set(effectiveAllowedHosts),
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
      // closeAllConnections was added in Node 18.2.0; guard for 18.0-18.1 compatibility.
      httpServer.closeAllConnections?.();
      httpServer.close(error => (error ? reject(error) : resolve()));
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

  // 1. Validate origin-form request target before any routing.
  const rawUrl = req.url;
  if (!rawUrl || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
    sendJsonRpcError(res, 400, -32600, 'Bad Request: Invalid request target');
    return;
  }

  let pathname: string;
  try {
    pathname = new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    sendJsonRpcError(res, 400, -32600, 'Bad Request: Invalid request target');
    return;
  }

  // 2. DNS rebinding protection: validate Host on every route (including /health and 404/405).
  if (config.allowedHosts) {
    const rawHost = req.headers.host;
    const normalizedHost = typeof rawHost === 'string' ? rawHost.trim().toLowerCase() : '';
    if (!normalizedHost || !config.allowedHosts.has(normalizedHost)) {
      sendJsonRpcError(res, 403, -32000, 'Forbidden: Invalid Host header');
      return;
    }
  }

  // 3. MCP Streamable HTTP Origin validation + CORS headers for explicitly allowed origins.
  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    if (typeof rawOrigin !== 'string' || !config.allowedOrigins.has(rawOrigin)) {
      sendJsonRpcError(res, 403, -32000, 'Forbidden: Invalid Origin header');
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
      sendJsonRpcError(res, 405, -32000, 'Method not allowed.');
      return;
    }
    const healthy = config.isHealthy();
    const status = healthy ? 200 : 503;
    const payload = healthy ? '{"status":"ok"}' : '{"status":"unhealthy"}';
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(req.method === 'HEAD' ? undefined : payload);
    return;
  }

  if (pathname !== MCP_PATH) {
    sendJsonRpcError(res, 404, -32000, 'Not found');
    return;
  }

  // 5. CORS preflight for browser clients on allowed origins.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      Allow: CORS_ALLOW_METHODS,
      'Access-Control-Allow-Methods': CORS_ALLOW_METHODS,
      'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
      'Access-Control-Max-Age': '600',
    });
    res.end();
    return;
  }

  // 6. Stateless mode: no SSE stream to resume (GET) and no session to terminate (DELETE).
  if (req.method !== 'POST') {
    res.setHeader('Allow', CORS_ALLOW_METHODS);
    sendJsonRpcError(res, 405, -32000, 'Method not allowed.');
    return;
  }

  // 7. Optional Bearer authentication on /mcp.
  if (
    config.authTokenDigest &&
    !hasValidBearerToken(req.headers.authorization, config.authTokenDigest)
  ) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    sendJsonRpcError(res, 401, -32001, 'Unauthorized');
    return;
  }

  // 8. Validate Content-Type and Accept headers before reading body or allocating server instances.
  const contentTypeHeader = req.headers['content-type'];
  if (!isJsonContentType(contentTypeHeader)) {
    sendJsonRpcError(
      res,
      415,
      -32000,
      'Unsupported Media Type: Content-Type must be application/json'
    );
    return;
  }

  const acceptHeader = req.headers.accept;
  if (!acceptsJson(acceptHeader)) {
    sendJsonRpcError(res, 406, -32000, 'Not Acceptable: Client must accept application/json');
    return;
  }
  // SDK v1.17.4 requires both tokens in Accept even with enableJsonResponse: true.
  // Normalize JSON-accepting clients (e.g. curl or simple HTTP MCP clients) so unary JSON responses work.
  if (
    !acceptHeader ||
    !acceptHeader.toLowerCase().includes('application/json') ||
    !acceptHeader.toLowerCase().includes('text/event-stream')
  ) {
    req.headers.accept = 'application/json, text/event-stream';
  }

  // 9. Read & parse bounded JSON body; reject JSON-RPC batch arrays (removed in MCP 2025-06-18).
  let parsedBody: unknown;
  try {
    parsedBody = await readJsonBody(req, config.maxBodyBytes);
  } catch (error) {
    if (error instanceof HttpRequestError) {
      sendJsonRpcError(res, error.status, error.code, error.message);
      return;
    }
    throw error;
  }

  if (Array.isArray(parsedBody)) {
    sendJsonRpcError(res, 400, -32600, 'Invalid Request: JSON-RPC batching is not supported');
    return;
  }

  // 10. Propagate client disconnect cancellation and enforce bounded concurrency.
  const requestAbort = new AbortController();
  const markDisconnected = () => {
    if (!res.writableEnded) {
      requestAbort.abort(new ClientDisconnectedError());
    }
  };
  res.on('close', markDisconnected);

  let releaseSlot: (() => void) | undefined;
  try {
    releaseSlot = await config.limiter.acquire(requestAbort.signal);
  } catch (error) {
    res.off('close', markDisconnected);
    if (error instanceof ClientDisconnectedError) return;
    if (error instanceof ServerBusyError) {
      res.setHeader('Retry-After', '5');
      sendJsonRpcError(res, 503, -32000, 'Server busy: too many concurrent requests');
      return;
    }
    throw error;
  }

  const server = createProtocolServer(requestAbort.signal);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    // Host and Origin validation are enforced above across all routes and methods.
    enableDnsRebindingProtection: false,
  });

  transport.onerror = error => {
    console.error('MCP HTTP transport error:', error);
  };
  server.onerror = error => {
    console.error('MCP protocol server error:', error);
  };

  let closed = false;
  const closeTransportAndServer = () => {
    if (closed) return;
    closed = true;
    void transport.close().catch(() => {});
    void server.close().catch(() => {});
  };

  const responseDone = new Promise<void>(resolve => {
    const onDone = () => {
      res.off('finish', onDone);
      res.off('close', onDone);
      closeTransportAndServer();
      resolve();
    };
    res.once('finish', onDone);
    res.once('close', onDone);
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
    await responseDone;
  } finally {
    res.off('close', markDisconnected);
    closeTransportAndServer();
    releaseSlot();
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
  const mediaType = header.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

function acceptsJson(header: string | undefined): boolean {
  if (!header) return true;
  const ranges = header
    .split(',')
    .map(part => part.split(';', 1)[0]?.trim().toLowerCase())
    .filter(Boolean);
  return (
    ranges.length === 0 ||
    ranges.some(
      range => range === 'application/json' || range === 'application/*' || range === '*/*'
    )
  );
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    req.on('data', (chunk: Buffer | string) => {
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
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    req.on('error', () =>
      fail(new HttpRequestError(400, -32700, 'Parse error: Request stream failed'))
    );
    req.on('aborted', () =>
      fail(new HttpRequestError(400, -32700, 'Parse error: Request aborted'))
    );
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

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string
): void {
  res
    .writeHead(status, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}
