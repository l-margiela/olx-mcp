import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { chromium, Browser } from 'playwright';

import { ToolRegistry } from './tool-registry.js';
import { SearchListingsTool } from '../tools/search/search-listings.tool.js';
import { GetListingDetailsTool } from '../tools/listing/get-listing-details.tool.js';
import { GetCategoryFiltersTool } from '../tools/category/get-category-filters.tool.js';
import { OlxScraperFactory } from '../scrapers/olx/scraper.factory.js';
import { DEFAULT_MAX_CONCURRENCY } from '../cli/options.js';

export interface ServerConfig {
  readonly name: string;
  readonly version: string;
  readonly headless?: boolean;
  /** Maximum concurrent tool executions sharing the Chromium instance (default 4). */
  readonly maxConcurrency?: number;
}

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

interface CachedToolListing {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ReturnType<typeof zodToJsonSchema>;
  readonly annotations: typeof READ_ONLY_TOOL_ANNOTATIONS;
}

class ConcurrencyGate {
  private active = 0;
  private readonly queue: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new Error('Operation cancelled');
    }

    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const index = this.queue.indexOf(entry);
          if (index !== -1) this.queue.splice(index, 1);
          reject(new Error('Operation cancelled'));
        };
        const entry = {
          resolve: () => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          },
          reject,
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        this.queue.push(entry);
      });
    }

    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next.resolve();
    }
  }
}

export class OLXMCPServer {
  private readonly registry = new ToolRegistry();
  private readonly server: Server;
  private readonly concurrencyGate: ConcurrencyGate;
  private browser?: Browser | undefined;
  private scraperFactory?: OlxScraperFactory | undefined;
  private initPromise?: Promise<void> | undefined;
  private relaunchPromise?: Promise<void> | undefined;
  private cachedTools?: CachedToolListing[] | undefined;
  private closing = false;

  constructor(private readonly config: ServerConfig) {
    this.concurrencyGate = new ConcurrencyGate(config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.server = this.createProtocolServer();
  }

  /**
   * Create a new MCP protocol server bound to this instance's tools.
   *
   * An MCP `Server` can be connected to only one transport at a time. The STDIO
   * entrypoint uses the default instance (see `connect`), while the HTTP transport
   * creates one per request so concurrent clients share the same browser and tools.
   */
  createProtocolServer(requestSignal?: AbortSignal): Server {
    const server = new Server(
      {
        name: this.config.name,
        version: this.config.version,
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupHandlers(server, requestSignal);
    return server;
  }

  /** Returns true when Chromium is launched and connected. */
  isHealthy(): boolean {
    if (!this.browser || this.closing) return false;
    return typeof this.browser.isConnected === 'function' ? this.browser.isConnected() : true;
  }

  async initialize(): Promise<void> {
    if (this.browser) return;
    if (this.initPromise) return this.initPromise;

    this.closing = false;
    this.initPromise = this.launchAndRegister().finally(() => {
      this.initPromise = undefined;
    });
    return this.initPromise;
  }

  private async launchAndRegister(): Promise<void> {
    const browser = await chromium.launch({
      headless: this.config.headless ?? true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu',
      ],
    });

    this.browser = browser;
    this.scraperFactory = new OlxScraperFactory(browser);

    this.registry.clear();
    this.registry
      .register(new SearchListingsTool(this.scraperFactory))
      .register(new GetListingDetailsTool(this.scraperFactory))
      .register(new GetCategoryFiltersTool());

    this.cachedTools = this.registry.getAllTools().map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: zodToJsonSchema(tool.inputSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    }));
  }

  private async ensureBrowserHealthy(): Promise<void> {
    if (this.closing) {
      throw new Error('Server is shutting down');
    }
    if (!this.browser) {
      await this.initialize();
      return;
    }
    if (typeof this.browser.isConnected === 'function' && !this.browser.isConnected()) {
      if (!this.relaunchPromise) {
        this.relaunchPromise = (async () => {
          this.scraperFactory?.clearCache();
          this.browser = undefined;
          await this.launchAndRegister();
        })().finally(() => {
          this.relaunchPromise = undefined;
        });
      }
      await this.relaunchPromise;
    }
  }

  private setupHandlers(server: Server, requestSignal?: AbortSignal): void {
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools:
        this.cachedTools ??
        this.registry.getAllTools().map(tool => ({
          name: tool.name,
          description: tool.description,
          inputSchema: zodToJsonSchema(tool.inputSchema),
          annotations: READ_ONLY_TOOL_ANNOTATIONS,
        })),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params;

      if (this.browser && !this.registry.has(name)) {
        throw new McpError(ErrorCode.InvalidParams, `Tool not found: ${name}`);
      }

      const combined = combineAbortSignals(extra?.signal, requestSignal);
      try {
        const result = await this.concurrencyGate.run(async () => {
          await this.ensureBrowserHealthy();
          const tool = this.registry.get(name);
          if (!tool) {
            throw new McpError(ErrorCode.InvalidParams, `Tool not found: ${name}`);
          }
          return await tool.execute(args || {}, combined.signal);
        }, combined.signal);

        if (!result.success) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: result.error.message,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(result.data, null, 2),
            },
          ],
        };
      } finally {
        combined.cleanup();
      }
    });
  }

  getServer(): Server {
    return this.server;
  }

  async cleanup(): Promise<void> {
    this.closing = true;
    this.cachedTools = undefined;
    if (this.scraperFactory) {
      this.scraperFactory.clearCache();
      this.scraperFactory = undefined;
    }
    if (this.browser) {
      const browser = this.browser;
      this.browser = undefined;
      await browser.close().catch(() => {});
    }
  }

  async connect(transport: any): Promise<void> {
    await this.server.connect(transport);
  }
}

/** Node 18-compatible AbortSignal combiner (AbortSignal.any requires Node 20.3+). */
function combineAbortSignals(
  first?: AbortSignal,
  second?: AbortSignal
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (!first) return { signal: second, cleanup: () => {} };
  if (!second) return { signal: first, cleanup: () => {} };

  const controller = new AbortController();
  const abortFrom = (source: AbortSignal) => () => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason ?? new Error('Operation cancelled'));
    }
  };

  if (first.aborted) {
    controller.abort(first.reason ?? new Error('Operation cancelled'));
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (second.aborted) {
    controller.abort(second.reason ?? new Error('Operation cancelled'));
    return { signal: controller.signal, cleanup: () => {} };
  }

  const onFirst = abortFrom(first);
  const onSecond = abortFrom(second);
  first.addEventListener?.('abort', onFirst, { once: true });
  second.addEventListener?.('abort', onSecond, { once: true });

  return {
    signal: controller.signal,
    cleanup: () => {
      first.removeEventListener?.('abort', onFirst);
      second.removeEventListener?.('abort', onSecond);
    },
  };
}
