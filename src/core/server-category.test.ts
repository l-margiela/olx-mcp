import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium, type Browser } from 'playwright';
import { expect, it, vi } from 'vitest';
import { OLXMCPServer } from './server.js';

it('advertises category filter discovery alongside the existing MCP tools', async () => {
  vi.mocked(chromium.launch).mockResolvedValueOnce({ close: vi.fn() } as unknown as Browser);
  const server = new OLXMCPServer({ name: 'olx-mcp-test', version: '1.0.0' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.initialize();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([
      'searchListings',
      'getListingDetails',
      'getCategoryFilters',
    ]);
    expect(tools.find(tool => tool.name === 'getCategoryFilters')?.inputSchema).toMatchObject({
      type: 'object',
      required: ['domain', 'category'],
      properties: {
        domain: { enum: ['olx.pt', 'olx.pl', 'olx.bg', 'olx.ro', 'olx.ua'] },
      },
    });
  } finally {
    await client.close();
    await server.getServer().close();
    await server.cleanup();
  }
});
