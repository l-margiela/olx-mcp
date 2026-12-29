import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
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
  options: { method?: string; headers?: OutgoingHttpHeaders; body?: string } = {}
): Promise<SimpleResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      { method: options.method ?? 'GET', headers: options.headers },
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
    expect(preflight.headers['access-control-allow-origin']).toBe('http://localhost:6274');
    expect(preflight.headers['vary']).toBe('Origin');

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

  it('enforces optional Bearer authentication on /mcp while keeping /health reachable', async () => {
    const baseUrl = await start({ authToken: 'super-secret-token' });

    const health = await sendHttp(`${baseUrl}${HEALTH_PATH}`);
    expect(health.status).toBe(200);

    const unauth = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers['www-authenticate']).toBe('Bearer');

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

  it('rejects oversized bodies, JSON-RPC batch arrays, invalid media types and malformed URLs', async () => {
    const baseUrl = await start({ maxBodyBytes: 128 });

    const tooLarge = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', pad: 'x'.repeat(200) }),
    });
    expect(tooLarge.status).toBe(413);

    const batch = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
    });
    expect(batch.status).toBe(400);
    expect(batch.body).toContain('batching is not supported');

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

  it('applies concurrency backpressure (503) and aborts in-flight tool calls on client disconnect', async () => {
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

    const busy = await sendHttp(`${baseUrl}${MCP_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(busy.status).toBe(503);
    expect(busy.headers['retry-after']).toBe('5');

    req.destroy();
    await abortObservedPromise;
    expect(aborted).toBe(true);
    releaseFirst?.();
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
