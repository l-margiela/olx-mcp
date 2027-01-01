import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium, type Browser } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromium } from './chromium-install.js';
import { withSimulatedTime } from '../../tests/utils/test-helpers.js';
import { BaseTool } from '../tools/base/base-tool.js';
import { OLXMCPServer } from './server.js';

// Tests must never download a browser.
vi.mock('./chromium-install.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./chromium-install.js')>()),
  installChromium: vi.fn(),
}));

/** A browser that can open pages, which the server checks after launching one. */
const openPage = async () => ({ close: async () => {} });

it('advertises category filter discovery with read-only annotations and idiomatic error handling', async () => {
  const browser = {
    isConnected: vi.fn().mockReturnValue(true),
    newPage: openPage,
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
    newPage: openPage,
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Browser;
  const secondBrowser = {
    isConnected: vi.fn().mockReturnValue(true),
    newPage: openPage,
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
    newPage: openPage,
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Browser;
  const secondBrowser = {
    isConnected: vi.fn().mockReturnValue(true),
    newPage: openPage,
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
    newPage: openPage,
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
    newPage: openPage,
    close: vi.fn().mockResolvedValue(undefined),
    once: vi.fn((event: string, listener: () => void) => {
      if (event === 'disconnected') onDisconnected = listener;
    }),
  } as unknown as Browser;
  const secondBrowser = {
    isConnected: vi.fn().mockReturnValue(true),
    newPage: openPage,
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
    newPage: openPage,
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
    newPage: openPage,
    close: vi.fn().mockResolvedValue(undefined),
    once: vi.fn((event: string, listener: () => void) => {
      if (event === 'disconnected') onDisconnected = listener;
    }),
  } as unknown as Browser;
  const recoveredBrowser = {
    isConnected: vi.fn().mockReturnValue(true),
    newPage: openPage,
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

it('lists tools and answers getCategoryFilters without waiting for Chromium', async () => {
  let resolveLaunch: ((browser: Browser) => void) | undefined;
  vi.mocked(chromium.launch).mockImplementationOnce(
    () => new Promise<Browser>(resolve => (resolveLaunch = resolve))
  );

  const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const launch = server.initialize();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    expect((await client.listTools()).tools).toHaveLength(3);
    // Fails validation, so no request is made, but only after getting past the browser wait.
    const filters = await client.callTool({
      name: 'getCategoryFilters',
      arguments: { domain: 'olx.pl' },
    });
    expect(filters.isError).toBe(true);
    expect(server.isHealthy()).toBe(false);
  } finally {
    resolveLaunch?.({
      newPage: openPage,
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Browser);
    await launch;
    await client.close();
    await server.cleanup();
  }
});

it('launches Chromium on the first call that needs it, and again after a failed launch', async () => {
  const browser = {
    isConnected: vi.fn().mockReturnValue(true),
    newPage: openPage,
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as Browser;
  vi.mocked(chromium.launch)
    .mockRejectedValueOnce(new Error('spawn ENOMEM'))
    .mockResolvedValueOnce(browser);
  const data = {
    title: 'Seen at 2026-12-01T09:00:00.000Z',
    createdAt: new Date('2026-12-01T09:00:00Z'),
    refreshedAt: new Date('2026-12-01T09:00:00.120Z'),
  };
  vi.spyOn(BaseTool.prototype, 'execute').mockResolvedValue({ success: true, data });

  const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const search = { name: 'searchListings', arguments: { domain: 'olx.pl', query: 'rower' } };

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await client.listTools();
    expect(chromium.launch).not.toHaveBeenCalled();

    expect(await client.callTool(search)).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'spawn ENOMEM' }],
    });
    const result = await client.callTool(search);
    await client.callTool(search);
    expect(chromium.launch).toHaveBeenCalledTimes(2);

    // Compact, and only dates lose the ".000" that Date adds.
    expect(result.content).toEqual([
      {
        type: 'text',
        text:
          '{"title":"Seen at 2026-12-01T09:00:00.000Z",' +
          '"createdAt":"2026-12-01T09:00:00Z","refreshedAt":"2026-12-01T09:00:00.120Z"}',
      },
    ]);
  } finally {
    await client.close();
    await server.cleanup();
  }
});

describe('Chromium sandbox', () => {
  const launches = () =>
    vi.mocked(chromium.launch).mock.calls.map(([options]) => ({
      sandbox: options?.chromiumSandbox === true,
      disabled: options?.args?.includes('--no-sandbox'),
    }));
  const SANDBOXED = { sandbox: true, disabled: false };
  const UNSANDBOXED = { sandbox: false, disabled: true };
  const makeBrowser = (newPage: () => Promise<unknown> = openPage) =>
    ({
      isConnected: () => true,
      newPage,
      close: vi.fn().mockResolvedValue(undefined),
    }) as unknown as Browser;
  const makeServer = () => new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });

  it('is on when the system supports it', async () => {
    vi.mocked(chromium.launch).mockResolvedValueOnce(makeBrowser());
    await makeServer().initialize();
    expect(launches()).toEqual([SANDBOXED]);
  });

  const dying = () => makeBrowser(() => Promise.reject(new Error('Target crashed')));

  it.each([
    [
      'Chromium refuses to start',
      [() => Promise.reject(new Error('Chromium sandboxing failed!'))],
      'Chromium sandboxing failed',
    ],
    [
      'it dies on its first page twice',
      [() => Promise.resolve(dying()), () => Promise.resolve(dying())],
      'Target crashed',
    ],
  ])('is off from then on, with a warning, when %s', async (_case, sandboxed, reason) => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const launch of sandboxed) vi.mocked(chromium.launch).mockImplementationOnce(launch);
    let connected = true;
    const first = { ...makeBrowser(), isConnected: () => connected } as unknown as Browser;
    vi.mocked(chromium.launch).mockResolvedValueOnce(first).mockResolvedValueOnce(makeBrowser());
    const server = makeServer();
    await server.initialize();

    const expected = [...sandboxed.map(() => SANDBOXED), UNSANDBOXED];
    expect(launches()).toEqual(expected);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('cannot use its sandbox'),
      expect.stringContaining(reason)
    );

    connected = false;
    await server.initialize();
    expect(launches()).toEqual([...expected, UNSANDBOXED]);
  });

  it('stays on after a single crash, and closes the crashed browser', async () => {
    const crashed = dying();
    vi.mocked(chromium.launch).mockResolvedValueOnce(crashed).mockResolvedValueOnce(makeBrowser());
    await makeServer().initialize();
    expect(launches()).toEqual([SANDBOXED, SANDBOXED]);
    expect(crashed.close).toHaveBeenCalledTimes(1);
  });

  it('is tried again next time when Chromium does not work without it either', async () => {
    const server = makeServer();
    for (let i = 0; i < 3; i++) vi.mocked(chromium.launch).mockResolvedValueOnce(dying());
    await expect(server.initialize()).rejects.toThrow('Target crashed');

    vi.mocked(chromium.launch).mockResolvedValueOnce(makeBrowser());
    await server.initialize();
    expect(launches()).toEqual([SANDBOXED, SANDBOXED, UNSANDBOXED, SANDBOXED]);
  });

  it('gives up on a browser that hangs, without blaming the sandbox', async () => {
    const hanging = makeBrowser(() => new Promise(() => {}));
    vi.mocked(chromium.launch).mockResolvedValueOnce(hanging);
    const server = makeServer();
    await withSimulatedTime(() =>
      expect(server.initialize()).rejects.toThrow('did not open a page within 15000 ms')
    );
    expect(launches()).toEqual([SANDBOXED]);
    expect(hanging.close).toHaveBeenCalledTimes(1);
  });

  it('launches nothing more when the server closes while the first page opens', async () => {
    let failPage = (_error: Error) => {};
    const browser = makeBrowser(() => new Promise((_, reject) => (failPage = reject)));
    vi.mocked(chromium.launch).mockResolvedValueOnce(browser);
    const server = makeServer();
    const launch = server.initialize();
    const rejected = expect(launch).rejects.toThrow('shutting down');
    await vi.waitFor(() => expect(chromium.launch).toHaveBeenCalled());
    const cleanup = server.cleanup();
    await Promise.resolve();
    failPage(new Error('Target closed'));
    await Promise.all([rejected, cleanup]);
    expect(launches()).toEqual([SANDBOXED]);
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('stays on when the launch fails for another reason', async () => {
    vi.mocked(chromium.launch).mockRejectedValueOnce(new Error('spawn ENOMEM'));
    await expect(makeServer().initialize()).rejects.toThrow('spawn ENOMEM');
    expect(launches()).toEqual([SANDBOXED]);
  });
});

describe('missing Chromium', () => {
  const missing = new Error("browserType.launch: Executable doesn't exist at /browsers/chromium");
  const usable = () =>
    ({
      isConnected: () => true,
      newPage: openPage,
      close: vi.fn().mockResolvedValue(undefined),
    }) as unknown as Browser;
  const search = { name: 'searchListings', arguments: { domain: 'olx.pl', query: 'rower' } };
  const makeServer = () => new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });
  const connect = async (server: OLXMCPServer) => {
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  };
  let finishInstall: () => void;

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(installChromium).mockImplementation(
      () => new Promise<void>(resolve => (finishInstall = resolve))
    );
  });

  it('is downloaded once for all calls, even if the first one is cancelled', async () => {
    vi.mocked(chromium.launch).mockRejectedValueOnce(missing).mockResolvedValueOnce(usable());
    vi.spyOn(BaseTool.prototype, 'execute').mockResolvedValue({ success: true, data: {} });
    const server = makeServer();
    const client = await connect(server);
    try {
      const controller = new AbortController();
      const first = client.callTool(search, undefined, { signal: controller.signal });
      const cancelled = expect(first).rejects.toThrow();
      await vi.waitFor(() => expect(installChromium).toHaveBeenCalled());
      controller.abort();
      await cancelled;

      const second = client.callTool(search);
      finishInstall();
      expect((await second).isError).toBeUndefined();
      expect(installChromium).toHaveBeenCalledTimes(1);
      expect(installChromium).toHaveBeenCalledWith(expect.objectContaining({ headless: true }));
      expect(chromium.launch).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
      await server.cleanup();
    }
  });

  it('is reported when the download fails, and tried again after a while', async () => {
    vi.mocked(chromium.launch)
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(missing)
      .mockResolvedValueOnce(usable());
    vi.mocked(installChromium)
      .mockRejectedValueOnce(new Error('could not be downloaded (offline)'))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(BaseTool.prototype, 'execute').mockResolvedValue({ success: true, data: {} });
    const server = makeServer();
    const client = await connect(server);
    try {
      // Calls within the next 30 seconds get the same answer without another download.
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      for (let i = 0; i < 2; i++) {
        expect(await client.callTool(search)).toMatchObject({
          isError: true,
          content: [{ text: 'could not be downloaded (offline)' }],
        });
      }
      expect(installChromium).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(start + 30_000);
      expect((await client.callTool(search)).isError).toBeUndefined();
      expect(installChromium).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
      await server.cleanup();
    }
  });

  it('does not hold up calls that need no browser while it downloads', async () => {
    vi.mocked(chromium.launch).mockRejectedValueOnce(missing).mockResolvedValueOnce(usable());
    vi.spyOn(BaseTool.prototype, 'execute').mockResolvedValue({ success: true, data: {} });
    const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0', maxConcurrency: 1 });
    const client = await connect(server);
    try {
      const waiting = client.callTool(search);
      await vi.waitFor(() => expect(installChromium).toHaveBeenCalled());
      const filters = { domain: 'olx.pl', category: 'elektronika' };
      const answer = await client.callTool({ name: 'getCategoryFilters', arguments: filters });
      expect(answer.isError).toBeUndefined();
      finishInstall();
      expect((await waiting).isError).toBeUndefined();
    } finally {
      await client.close();
      await server.cleanup();
    }
  });

  it('is not downloaded over and over when it is still missing afterwards', async () => {
    vi.mocked(chromium.launch).mockRejectedValue(missing);
    vi.mocked(installChromium).mockResolvedValue(undefined);
    await expect(makeServer().initialize()).rejects.toThrow("Executable doesn't exist");
    expect(installChromium).toHaveBeenCalledTimes(1);
  });

  it('stops downloading when the server shuts down', async () => {
    vi.mocked(chromium.launch).mockRejectedValueOnce(missing);
    vi.mocked(installChromium).mockImplementation(
      ({ signal }) =>
        new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(new Error('cancelled')))
        )
    );
    const server = makeServer();
    const rejected = expect(server.initialize()).rejects.toThrow('cancelled');
    await vi.waitFor(() => expect(installChromium).toHaveBeenCalled());
    await server.cleanup();
    await rejected;
    expect(chromium.launch).toHaveBeenCalledTimes(1);
  });
});
