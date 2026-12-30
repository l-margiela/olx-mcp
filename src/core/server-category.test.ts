import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium, type Browser } from 'playwright';
import { expect, it, vi } from 'vitest';
import { OLXMCPServer } from './server.js';

it('advertises category filter discovery with read-only annotations and idiomatic error handling', async () => {
  const browser = {
    isConnected: vi.fn().mockReturnValue(true),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Browser;
  vi.mocked(chromium.launch).mockResolvedValueOnce(browser);

  const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  // initialize() is idempotent under concurrent callers
  await Promise.all([server.initialize(), server.initialize()]);
  expect(chromium.launch).toHaveBeenCalledTimes(1);
  expect(server.isHealthy()).toBe(true);

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([
      'searchListings',
      'getListingDetails',
      'getCategoryFilters',
    ]);
    expect(tools.map(tool => tool.title)).toEqual([
      'Search OLX Listings',
      'Get OLX Listing Details',
      'Get OLX Category Filters',
    ]);
    for (const tool of tools) {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });
    }
    expect(tools.find(tool => tool.name === 'getCategoryFilters')?.inputSchema).toMatchObject({
      type: 'object',
      required: ['domain', 'category'],
      properties: {
        domain: { enum: ['olx.pt', 'olx.pl', 'olx.bg', 'olx.ro', 'olx.ua'] },
      },
    });

    // Validation/tool execution errors return MCP isError: true rather than a raw -32603 crash.
    const invalidCall = await client.callTool({
      name: 'searchListings',
      arguments: { domain: 'olx.pl' },
    });
    expect(invalidCall.isError).toBe(true);
    expect(invalidCall.content).toEqual([
      {
        type: 'text',
        text: expect.stringContaining(
          'At least one of query, category, or location must be provided'
        ),
      },
    ]);

    // Unknown tool names still raise an MCP InvalidParams protocol error.
    await expect(client.callTool({ name: 'nonexistentTool', arguments: {} })).rejects.toThrow(
      /Tool not found/
    );
  } finally {
    await client.close();
    await server.getServer().close();
    await server.cleanup();
    expect(server.isHealthy()).toBe(false);
  }
});

it('reports unhealthy when Chromium disconnects and auto-relaunches on the next tool call', async () => {
  let firstConnected = true;
  const firstBrowser = {
    isConnected: vi.fn(() => firstConnected),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Browser;
  const secondBrowser = {
    isConnected: vi.fn().mockReturnValue(true),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Browser;
  vi.mocked(chromium.launch)
    .mockResolvedValueOnce(firstBrowser)
    .mockResolvedValueOnce(secondBrowser);

  const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.initialize();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    firstConnected = false;
    expect(server.isHealthy()).toBe(false);

    // Calling a tool triggers browser relaunch before execution.
    await client.callTool({ name: 'searchListings', arguments: { domain: 'olx.pl' } });
    expect(chromium.launch).toHaveBeenCalledTimes(2);
    expect(firstBrowser.close).toHaveBeenCalledTimes(1);
    expect(server.isHealthy()).toBe(true);
  } finally {
    await client.close();
    await server.getServer().close();
    await server.cleanup();
  }
});

it('coalesces concurrent browser relaunches without launching duplicate Chromium processes', async () => {
  let firstConnected = true;
  const firstBrowser = {
    isConnected: vi.fn(() => firstConnected),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Browser;
  const secondBrowser = {
    isConnected: vi.fn().mockReturnValue(true),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Browser;

  let resolveRelaunch: ((browser: Browser) => void) | undefined;
  const relaunchDeferred = new Promise<Browser>(resolve => {
    resolveRelaunch = resolve;
  });

  vi.mocked(chromium.launch)
    .mockResolvedValueOnce(firstBrowser)
    .mockImplementationOnce(() => relaunchDeferred);

  const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0', maxConcurrency: 4 });
  const client1 = new Client({ name: 'c1', version: '1.0.0' });
  const client2 = new Client({ name: 'c2', version: '1.0.0' });
  const [ct1, st1] = InMemoryTransport.createLinkedPair();
  const [ct2, st2] = InMemoryTransport.createLinkedPair();
  const p1 = server.createProtocolServer();
  const p2 = server.createProtocolServer();

  await server.initialize();
  try {
    await Promise.all([
      p1.connect(st1),
      p2.connect(st2),
      client1.connect(ct1),
      client2.connect(ct2),
    ]);

    firstConnected = false;
    const call1 = client1.callTool({ name: 'searchListings', arguments: { domain: 'olx.pl' } });
    const call2 = client2.callTool({ name: 'searchListings', arguments: { domain: 'olx.pl' } });

    await new Promise(resolve => setTimeout(resolve, 20));
    resolveRelaunch?.(secondBrowser);

    await Promise.all([call1, call2]);
    expect(chromium.launch).toHaveBeenCalledTimes(2);
    expect(firstBrowser.close).toHaveBeenCalledTimes(1);
    expect(server.isHealthy()).toBe(true);
  } finally {
    await Promise.all([client1.close(), client2.close(), p1.close(), p2.close()]);
    await server.cleanup();
  }
});

it('closes a newly launched browser if cleanup() runs while initialize() is in flight', async () => {
  const lateBrowser = {
    isConnected: vi.fn().mockReturnValue(true),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Browser;

  let resolveLaunch: ((browser: Browser) => void) | undefined;
  const launchDeferred = new Promise<Browser>(resolve => {
    resolveLaunch = resolve;
  });
  vi.mocked(chromium.launch).mockImplementationOnce(() => launchDeferred);

  const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });
  const initPromise = server.initialize();
  const cleanupPromise = server.cleanup();

  resolveLaunch?.(lateBrowser);

  await expect(initPromise).rejects.toThrow(/shutting down/);
  await cleanupPromise;
  expect(lateBrowser.close).toHaveBeenCalledTimes(1);
  expect(server.isHealthy()).toBe(false);
});

it('auto-recovers in the background when Chromium emits disconnected while idle', async () => {
  let onDisconnected: (() => void) | undefined;
  let firstConnected = true;
  const firstBrowser = {
    isConnected: vi.fn(() => firstConnected),
    close: vi.fn().mockResolvedValue(undefined),
    once: vi.fn((event: string, listener: () => void) => {
      if (event === 'disconnected') onDisconnected = listener;
    }),
  } as unknown as Browser;
  const secondBrowser = {
    isConnected: vi.fn().mockReturnValue(true),
    close: vi.fn().mockResolvedValue(undefined),
    once: vi.fn(),
  } as unknown as Browser;

  vi.mocked(chromium.launch)
    .mockResolvedValueOnce(firstBrowser)
    .mockResolvedValueOnce(secondBrowser);

  const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });
  await server.initialize();
  try {
    expect(onDisconnected).toBeDefined();
    firstConnected = false;
    onDisconnected?.();

    await new Promise(resolve => setTimeout(resolve, 25));
    expect(chromium.launch).toHaveBeenCalledTimes(2);
    expect(server.isHealthy()).toBe(true);
  } finally {
    await server.cleanup();
  }
});

it('does not spawn a new Chromium process if cleanup() begins while closing the previous browser', async () => {
  let firstConnected = true;
  let resolveOldClose: (() => void) | undefined;
  const firstBrowser = {
    isConnected: vi.fn(() => firstConnected),
    close: vi.fn(() => new Promise<void>(resolve => (resolveOldClose = resolve))),
  } as unknown as Browser;

  vi.mocked(chromium.launch).mockResolvedValueOnce(firstBrowser);

  const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.initialize();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    firstConnected = false;
    const toolCall = client.callTool({ name: 'searchListings', arguments: { domain: 'olx.pl' } });
    await new Promise(resolve => setTimeout(resolve, 15));

    const cleanupPromise = server.cleanup();
    resolveOldClose?.();

    await expect(toolCall).rejects.toThrow();
    await cleanupPromise;
    expect(chromium.launch).toHaveBeenCalledTimes(1);
    expect(server.isHealthy()).toBe(false);
  } finally {
    await client.close().catch(() => {});
    await server
      .getServer()
      .close()
      .catch(() => {});
    await server.cleanup();
  }
});

it('retries throttled background recovery after a transient idle-crash relaunch failure', async () => {
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  let onDisconnected: (() => void) | undefined;
  let firstConnected = true;
  const firstBrowser = {
    isConnected: vi.fn(() => firstConnected),
    close: vi.fn().mockResolvedValue(undefined),
    once: vi.fn((event: string, listener: () => void) => {
      if (event === 'disconnected') onDisconnected = listener;
    }),
  } as unknown as Browser;
  const recoveredBrowser = {
    isConnected: vi.fn().mockReturnValue(true),
    close: vi.fn().mockResolvedValue(undefined),
    once: vi.fn(),
  } as unknown as Browser;

  vi.mocked(chromium.launch)
    .mockResolvedValueOnce(firstBrowser)
    .mockRejectedValueOnce(new Error('transient launch failure'))
    .mockResolvedValueOnce(recoveredBrowser);

  const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });
  try {
    await server.initialize();
    firstConnected = false;
    onDisconnected?.();
    await vi.advanceTimersByTimeAsync(10);

    // First background recovery failed; stays unhealthy during cooldown without hot-looping.
    expect(chromium.launch).toHaveBeenCalledTimes(2);
    expect(server.isHealthy()).toBe(false);
    expect(chromium.launch).toHaveBeenCalledTimes(2);

    // After the 5s cooldown elapses, the next /health check triggers a throttled retry.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(server.isHealthy()).toBe(false);
    await vi.advanceTimersByTimeAsync(10);

    expect(chromium.launch).toHaveBeenCalledTimes(3);
    expect(server.isHealthy()).toBe(true);
  } finally {
    await server.cleanup();
    errorSpy.mockRestore();
    vi.useRealTimers();
  }
});
