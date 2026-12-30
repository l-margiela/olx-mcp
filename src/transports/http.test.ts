import { Agent as HttpAgent, request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import { createConnection } from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  HEALTH_PATH,
  MCP_PATH,
  startHttpServer,
  type HttpTransportOptions,
  type RunningHttpServer,
} from './http.js';

interface SimpleResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function sendHttp(
  url: string,
  options: {
    method?: string;
    headers?: OutgoingHttpHeaders;
    body?: string;
    agent?: HttpAgent;
  } = {}
): Promise<SimpleResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      { method: options.method ?? 'GET', headers: options.headers, agent: options.agent },
      res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function createEchoServer(
  onCall?: (args: unknown, signal?: AbortSignal) => Promise<string>
): (signal?: AbortSignal) => Server {
  return (requestSignal?: AbortSignal) => {
    const server = new Server({ name: 'test', version: '0.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'echo', description: 'Echo input', inputSchema: { type: 'object' } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
      const text = onCall
        ? await onCall(request.params.arguments, requestSignal)
        : JSON.stringify(request.params.arguments);
      return { content: [{ type: 'text', text }] };
    });
    return server;
  };
}

describe('startHttpServer', () => {
  let running: RunningHttpServer | undefined;

  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  async function start(
    overrides: Partial<HttpTransportOptions> = {},
    serverFactory = createEchoServer()
  ): Promise<string> {
    running = await startHttpServer(serverFactory, {
      host: '127.0.0.1',
      port: 0,
      ...overrides,
    });
    return `http://127.0.0.1:${running.address.port}`;
  }

  async function connect(baseUrl: string, headers?: Record<string, string>): Promise<Client> {
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(baseUrl + MCP_PATH), {
        requestInit: headers ? { headers } : undefined,
      })
    );
    return client;
  }

  it('serves stateless JSON MCP requests over Streamable HTTP on ephemeral port 0', async () => {
    const baseUrl = await start();
    expect(running?.allowedHosts).toContain(`127.0.0.1:${running?.address.port}`);

    const client = await connect(baseUrl);
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name)).toEqual(['echo']);

    const result = await client.callTool({ name: 'echo', arguments: { q: 'iphone' } });
    expect(result.content).toEqual([{ type: 'text', text: '{"q":"iphone"}' }]);
    await client.close();
  });

  it('returns application/json with security headers for plain JSON HTTP clients', async () => {
    const baseUrl = await start();
    const response = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/json');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(response.body)).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: [{ name: 'echo' }] },
    });
  });

  it('handles several clients concurrently', async () => {
    const baseUrl = await start();
    const clients = await Promise.all([connect(baseUrl), connect(baseUrl), connect(baseUrl)]);

    const results = await Promise.all(
      clients.map((client, i) => client.callTool({ name: 'echo', arguments: { i } }))
    );

    expect(results.map(r => r.content)).toEqual(
      [0, 1, 2].map(i => [{ type: 'text', text: `{"i":${i}}` }])
    );
    await Promise.all(clients.map(c => c.close()));
  });

  it('serves readiness status on GET and HEAD /health', async () => {
    let healthy = true;
    const baseUrl = await start({ isHealthy: () => healthy });

    const ok = await sendHttp(`${baseUrl}${HEALTH_PATH}`);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ status: 'ok' });

    const head = await sendHttp(`${baseUrl}${HEALTH_PATH}`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.body).toBe('');

    healthy = false;
    const unhealthy = await sendHttp(`${baseUrl}${HEALTH_PATH}`);
    expect(unhealthy.status).toBe(503);
    expect(JSON.parse(unhealthy.body)).toEqual({ status: 'unhealthy' });
  });

  it('returns 404 for unknown paths and 405 for GET /mcp', async () => {
    const baseUrl = await start();

    const notFound = await sendHttp(`${baseUrl}/nope`);
    expect(notFound.status).toBe(404);

    const methodNotAllowed = await sendHttp(`${baseUrl}${MCP_PATH}`);
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers['allow']).toBe('POST, OPTIONS');
  });

  it('enforces Host validation across /mcp, /health and 404 routes (case-insensitive)', async () => {
    const baseUrl = await start();
    const port = running!.address.port;

    for (const path of [MCP_PATH, HEALTH_PATH, '/nope']) {
      const rejected = await sendHttp(`${baseUrl}${path}`, {
        headers: { Host: 'evil.example:3000' },
      });
      expect(rejected.status).toBe(403);
      expect(rejected.headers['content-type']).toBe('application/json');
    }

    const uppercaseHost = await sendHttp(`${baseUrl}${HEALTH_PATH}`, {
      headers: { Host: `LOCALHOST:${port}` },
    });
    expect(uppercaseHost.status).toBe(200);
  });

  it('refuses non-loopback binds without allowedHosts or allowAnyHost', async () => {
    await expect(startHttpServer(createEchoServer(), { host: '0.0.0.0', port: 0 })).rejects.toThrow(
      /requires allowedHosts or allowAnyHost/
    );
  });

  it('validates Origin headers and serves CORS preflight for explicitly allowed origins', async () => {
    const baseUrl = await start({ allowedOrigins: ['http://localhost:6274'] });

    const badOrigin = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(badOrigin.status).toBe(403);

    const nullOrigin = await sendHttp(`${baseUrl}${HEALTH_PATH}`, {
      headers: { Origin: 'null' },
    });
    expect(nullOrigin.status).toBe(403);

    const preflight = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:6274' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['allow']).toBe('POST, OPTIONS');
    expect(preflight.headers['access-control-allow-origin']).toBe('http://localhost:6274');
    expect(preflight.headers['access-control-allow-methods']).toBe('GET, POST, DELETE, OPTIONS');
    expect(preflight.headers['access-control-allow-headers']).toContain('Last-Event-ID');
    expect(preflight.headers['access-control-expose-headers']).toContain('WWW-Authenticate');
    expect(preflight.headers['access-control-expose-headers']).toContain('Retry-After');
    expect(preflight.headers['vary']).toBe('Origin');

    // Non-Origin OPTIONS /mcp returns 204 Allow without advertising CORS headers.
    const plainOptions = await sendHttp(`${baseUrl}${MCP_PATH}`, { method: 'OPTIONS' });
    expect(plainOptions.status).toBe(204);
    expect(plainOptions.headers['allow']).toBe('POST, OPTIONS');
    expect(plainOptions.headers['access-control-allow-methods']).toBeUndefined();
    expect(plainOptions.headers['access-control-allow-headers']).toBeUndefined();

    // Vary: Origin is emitted even on non-Origin responses when CORS allow-listing is active.
    const noOrigin = await sendHttp(`${baseUrl}${HEALTH_PATH}`);
    expect(noOrigin.status).toBe(200);
    expect(noOrigin.headers['vary']).toBe('Origin');

    const allowed = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:6274',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:6274');
  });

  it('enforces optional Bearer authentication on /mcp (before 405, keeping OPTIONS & /health open)', async () => {
    const baseUrl = await start({
      authToken: '  super-secret-token  ',
      allowedOrigins: ['http://localhost:6274'],
    });

    const health = await sendHttp(`${baseUrl}${HEALTH_PATH}`);
    expect(health.status).toBe(200);

    const preflight = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:6274' },
    });
    expect(preflight.status).toBe(204);

    // Unauthenticated GET/DELETE probes receive 401 + WWW-Authenticate before 405.
    const unauthGet = await sendHttp(`${baseUrl}${MCP_PATH}`, { method: 'GET' });
    expect(unauthGet.status).toBe(401);
    expect(unauthGet.headers['www-authenticate']).toBe('Bearer');
    expect(JSON.parse(unauthGet.body).error.code).toBe(-32000);

    const unauth = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers['www-authenticate']).toBe('Bearer');
    expect(JSON.parse(unauth.body).error.code).toBe(-32000);

    const wrongToken = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer wrong-token',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(wrongToken.status).toBe(401);

    const client = await connect(baseUrl, { Authorization: 'Bearer super-secret-token' });
    expect((await client.listTools()).tools).toHaveLength(1);
    await client.close();
  });

  it('rejects oversized bodies cleanly on keep-alive, invalid JSON-RPC/protocol versions, bad media types and malformed URLs', async () => {
    const baseUrl = await start({ maxBodyBytes: 128 });
    const keepAliveAgent = new HttpAgent({ keepAlive: true, maxSockets: 1 });

    try {
      const tooLarge = await sendHttp(`${baseUrl}${MCP_PATH}`, {
        method: 'POST',
        agent: keepAliveAgent,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          pad: 'x'.repeat(200),
        }),
      });
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.headers['connection']).toBe('close');

      // Pooled keep-alive client immediately recovers after a 413 without hanging or desync.
      const followUp = await sendHttp(`${baseUrl}${MCP_PATH}`, {
        method: 'POST',
        agent: keepAliveAgent,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
      });
      expect(followUp.status).toBe(200);

      // Streaming chunked 413 (no Content-Length) also tears down cleanly on keep-alive.
      const chunkedTooLarge = await sendHttp(`${baseUrl}${MCP_PATH}`, {
        method: 'POST',
        agent: keepAliveAgent,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Transfer-Encoding': 'chunked',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/list',
          pad: 'y'.repeat(256),
        }),
      });
      expect(chunkedTooLarge.status).toBe(413);
      expect(chunkedTooLarge.headers['connection']).toBe('close');

      // Early 415 with unread POST body closes keep-alive cleanly without draining.
      const earlyBadCt = await sendHttp(`${baseUrl}${MCP_PATH}`, {
        method: 'POST',
        agent: keepAliveAgent,
        headers: {
          'Content-Type': 'text/plain',
          Accept: 'application/json',
          'Transfer-Encoding': 'chunked',
        },
        body: 'z'.repeat(256),
      });
      expect(earlyBadCt.status).toBe(415);
      expect(earlyBadCt.headers['connection']).toBe('close');

      // Unexpected body on unauthenticated 2xx /health & OPTIONS closes socket instead of draining.
      const healthWithBody = await sendHttp(`${baseUrl}${HEALTH_PATH}`, {
        method: 'GET',
        agent: keepAliveAgent,
        headers: { 'Transfer-Encoding': 'chunked' },
        body: 'unexpected-body',
      });
      expect(healthWithBody.status).toBe(200);
      expect(healthWithBody.headers['connection']).toBe('close');

      const optionsWithBody = await sendHttp(`${baseUrl}${MCP_PATH}`, {
        method: 'OPTIONS',
        agent: keepAliveAgent,
        headers: { 'Transfer-Encoding': 'chunked' },
        body: 'unexpected-body',
      });
      expect(optionsWithBody.status).toBe(204);
      expect(optionsWithBody.headers['connection']).toBe('close');

      // Uppercase RFC 9110 media types are normalized before SDK v1.17.4's case-sensitive checks.
      const uppercaseHeaders = await sendHttp(`${baseUrl}${MCP_PATH}`, {
        method: 'POST',
        agent: keepAliveAgent,
        headers: {
          'Content-Type': 'APPLICATION/JSON; CHARSET=UTF-8',
          Accept: 'APPLICATION/JSON, TEXT/EVENT-STREAM',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }),
      });
      expect(uppercaseHeaders.status).toBe(200);
      expect(uppercaseHeaders.headers['content-type']).toBe('application/json');
    } finally {
      keepAliveAgent.destroy();
    }

    const batch = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
    });
    expect(batch.status).toBe(400);
    expect(batch.headers['content-type']).toBe('application/json');
    expect(batch.body).toContain('batching is not supported');

    // Invalid JSON-RPC objects return application/json 400 with -32600 (no ZodError leak).
    const badJsonRpc = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
    });
    expect(badJsonRpc.status).toBe(400);
    expect(badJsonRpc.headers['content-type']).toBe('application/json');
    expect(JSON.parse(badJsonRpc.body)).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32600, message: expect.stringContaining('Invalid JSON-RPC 2.0 message') },
      id: null,
    });

    // Unsupported MCP-Protocol-Version returns application/json 400 with -32000.
    const badVersion = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'MCP-Protocol-Version': '2099-01-01',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(badVersion.status).toBe(400);
    expect(badVersion.headers['content-type']).toBe('application/json');
    expect(JSON.parse(badVersion.body).error.code).toBe(-32000);

    // Non-UTF-8 charset and Accept q=0 are rejected.
    const badCharset = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=latin1', Accept: 'application/json' },
      body: '{}',
    });
    expect(badCharset.status).toBe(415);

    const badCt = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Accept: 'application/json' },
      body: '{}',
    });
    expect(badCt.status).toBe(415);

    const badAccept = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/html' },
      body: '{}',
    });
    expect(badAccept.status).toBe(406);

    const zeroQualityAccept = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json;q=0' },
      body: '{}',
    });
    expect(zeroQualityAccept.status).toBe(406);

    const protocolRelative = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: running!.address.port }, () => {
        socket.write(
          `GET //evil.example/mcp HTTP/1.1\r\nHost: 127.0.0.1:${running!.address.port}\r\nConnection: close\r\n\r\n`
        );
      });
      let raw = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => (raw += chunk));
      socket.on('end', () => resolve(raw));
      socket.on('error', reject);
    });
    expect(protocolRelative).toContain('HTTP/1.1 400');
  });

  it('bounds tools/call concurrency without starving tools/list and aborts on disconnect', async () => {
    let releaseFirst: (() => void) | undefined;
    let firstStarted: (() => void) | undefined;
    const firstStartedPromise = new Promise<void>(resolve => (firstStarted = resolve));
    let aborted = false;
    let abortObserved: (() => void) | undefined;
    const abortObservedPromise = new Promise<void>(resolve => (abortObserved = resolve));

    const baseUrl = await start(
      { maxConcurrency: 1, maxQueueSize: 0 },
      createEchoServer(async (_args, signal) => {
        firstStarted?.();
        await new Promise<void>(resolve => {
          releaseFirst = resolve;
          signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              abortObserved?.();
              resolve();
            },
            { once: true }
          );
        });
        return 'done';
      })
    );

    const req = httpRequest(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    req.on('error', () => {});
    req.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'echo', arguments: {} },
      })
    );

    await firstStartedPromise;

    // Control-plane calls (tools/list, notifications) stay responsive during heavy scrapes.
    const listDuringScrape = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(listDuringScrape.status).toBe(200);

    const notification = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notification.status).toBe(202);

    // Concurrent tools/call receives 503 + Retry-After when capacity is full.
    const busy = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'echo', arguments: {} },
      }),
    });
    expect(busy.status).toBe(503);
    expect(busy.headers['retry-after']).toBe('5');

    req.destroy();
    await abortObservedPromise;
    expect(aborted).toBe(true);
    releaseFirst?.();
  });

  it('queues tools/call within maxQueueSize without exceeding maxConcurrency and recovers from server factory errors', async () => {
    let active = 0;
    let peakActive = 0;
    let failOnce = true;

    const baseFactory = createEchoServer(async args => {
      active++;
      peakActive = Math.max(peakActive, active);
      await new Promise(resolve => setTimeout(resolve, 25));
      active--;
      return JSON.stringify(args);
    });

    const baseUrl = await start({ maxConcurrency: 1, maxQueueSize: 4 }, signal => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient factory failure');
      }
      return baseFactory(signal);
    });

    // A throw inside createProtocolServer returns 500 and MUST release its limiter slot.
    const failed = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'tools/call',
        params: { name: 'echo', arguments: { step: 'fail' } },
      }),
    });
    expect(failed.status).toBe(500);

    // Subsequent queued tools/call requests execute strictly one at a time (atomic permit handoff).
    const responses = await Promise.all(
      [1, 2, 3].map(id =>
        sendHttp(`${baseUrl}${MCP_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name: 'echo', arguments: { id } },
          }),
        })
      )
    );
    expect(responses.map(r => r.status)).toEqual([200, 200, 200]);
    expect(peakActive).toBe(1);
  });

  it('releases a queued RequestLimiter slot when a queued client disconnects', async () => {
    let releaseFirst: (() => void) | undefined;
    let firstStarted: (() => void) | undefined;
    const firstStartedPromise = new Promise<void>(resolve => (firstStarted = resolve));

    const baseUrl = await start(
      { maxConcurrency: 1, maxQueueSize: 1 },
      createEchoServer(async args => {
        if ((args as { id?: number })?.id === 1) {
          firstStarted?.();
          await new Promise<void>(resolve => (releaseFirst = resolve));
        }
        return JSON.stringify(args);
      })
    );

    const callBody = (id: number) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'echo', arguments: { id } },
      });

    // 1. Occupy the single active slot.
    const req1Promise = sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: callBody(1),
    });
    await firstStartedPromise;

    // 2. Occupy the single queue slot, then disconnect before req1 completes.
    const req2 = httpRequest(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    req2.on('error', () => {});
    req2.end(callBody(2));
    await new Promise(resolve => setTimeout(resolve, 20));

    // Confirm queue is full while req2 is waiting.
    const busyWhileQueued = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: callBody(3),
    });
    expect(busyWhileQueued.status).toBe(503);

    // Abort queued req2 and confirm a new request can now enter the freed queue slot.
    req2.destroy();
    await new Promise(resolve => setTimeout(resolve, 20));

    const req4Promise = sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: callBody(4),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    releaseFirst?.();

    const [res1, res4] = await Promise.all([req1Promise, req4Promise]);
    expect(res1.status).toBe(200);
    expect(res4.status).toBe(200);
  });

  it('supports allowAnyHost, container loopback /health probes, POST /health 405, and strict option validation', async () => {
    // Container-style explicit allowedHosts still allows loopback GET /health while blocking evil hosts & /mcp loopback.
    const baseUrl = await start({ allowedHosts: ['olx-mcp:3000'] });

    const localHealth = await sendHttp(`${baseUrl}${HEALTH_PATH}`);
    expect(localHealth.status).toBe(200);

    const postHealth = await sendHttp(`${baseUrl}${HEALTH_PATH}`, {
      method: 'POST',
      headers: { Host: 'olx-mcp:3000' },
    });
    expect(postHealth.status).toBe(405);
    expect(postHealth.headers['allow']).toBe('GET, HEAD');

    const evilHealth = await sendHttp(`${baseUrl}${HEALTH_PATH}`, {
      headers: { Host: 'evil.example:3000' },
    });
    expect(evilHealth.status).toBe(403);

    const localMcpBlocked = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(localMcpBlocked.status).toBe(403);

    await running!.close();
    running = undefined;

    // allowAnyHost accepts arbitrary Host headers.
    const anyHostUrl = await start({ allowAnyHost: true });
    const anyHostHealth = await sendHttp(`${anyHostUrl}${HEALTH_PATH}`, {
      headers: { Host: 'any-host.internal:9999' },
    });
    expect(anyHostHealth.status).toBe(200);

    // Programmatic validation rejects unsafe / out-of-range options.
    await expect(
      startHttpServer(createEchoServer(), { host: '127.0.0.1', port: 0, allowedHosts: ['*'] })
    ).rejects.toThrow(/Invalid allowed host/);
    await expect(
      startHttpServer(createEchoServer(), { host: '127.0.0.1', port: 0, allowedOrigins: ['*'] })
    ).rejects.toThrow(/Wildcard and null origins/);
    await expect(
      startHttpServer(createEchoServer(), { host: '127.0.0.1', port: 0, authToken: '   ' })
    ).rejects.toThrow(/authToken/);
    await expect(
      startHttpServer(createEchoServer(), { host: '127.0.0.1', port: 0, maxConcurrency: 0 })
    ).rejects.toThrow(/maxConcurrency/);
    await expect(
      startHttpServer(createEchoServer(), { host: '127.0.0.1', port: 0, maxQueueSize: -1 })
    ).rejects.toThrow(/maxQueueSize/);
    await expect(
      startHttpServer(createEchoServer(), { host: '127.0.0.1', port: 0, maxBodyBytes: 0 })
    ).rejects.toThrow(/maxBodyBytes/);
  });

  it('makes close() idempotent across duplicate shutdown calls', async () => {
    await start();
    await expect(Promise.all([running!.close(), running!.close()])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    await expect(running!.close()).resolves.toBeUndefined();
    running = undefined;
  });
});
