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
    expect(server.isHealthy()).toBe(true);
  } finally {
    await client.close();
    await server.getServer().close();
    await server.cleanup();
  }
});
