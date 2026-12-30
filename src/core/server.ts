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
  readonly title?: string | undefined;
  readonly description: string;
  readonly inputSchema: ReturnType<typeof zodToJsonSchema>;
  readonly annotations: typeof READ_ONLY_TOOL_ANNOTATIONS;
}

const AUTO_RELAUNCH_COOLDOWN_MS = 5_000;

class ConcurrencyGate {
  private active = 0;
  private readonly queue: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`Invalid maxConcurrency "${limit}". Expected an integer >= 1.`);
    }
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new Error('Operation cancelled');
    }

    if (this.active < this.limit) {
      this.active++;
    } else {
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

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        // Transfer the active slot directly to the next waiter so a concurrent
        // caller cannot enter across microtasks and exceed `limit`.
        next.resolve();
      } else {
        this.active--;
      }
    };

    try {
      if (signal?.aborted) {
        throw new Error('Operation cancelled');
      }
      return await fn();
    } finally {
      release();
    }
  }
}

export class OLXMCPServer {
  private readonly registry = new ToolRegistry();
  private readonly server: Server;
  private readonly concurrencyGate: ConcurrencyGate;
  private browser?: Browser | undefined;
  private scraperFactory?: OlxScraperFactory | undefined;
  private launchPromise?: Promise<void> | undefined;
  private cachedTools?: CachedToolListing[] | undefined;
  private retryRelaunchTimer?: ReturnType<typeof setTimeout> | undefined;
  private lastAutoRelaunchAt = 0;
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
    if (this.closing || this.launchPromise) return false;
    if (this.isBrowserConnected()) return true;
    // If a prior background recovery failed transiently, allow readiness probes
    // to retry after the cooldown window instead of staying stuck at 503.
    if (
      this.lastAutoRelaunchAt > 0 &&
      Date.now() - this.lastAutoRelaunchAt >= AUTO_RELAUNCH_COOLDOWN_MS
    ) {
      this.scheduleBackgroundRecovery();
    }
    return false;
  }

  async initialize(): Promise<void> {
    this.closing = false;
    if (this.launchPromise) return this.launchPromise;
    if (this.isBrowserConnected()) return;
    return this.startLaunch();
  }

  private isBrowserConnected(): boolean {
    if (!this.browser) return false;
    return typeof this.browser.isConnected === 'function' ? this.browser.isConnected() : true;
  }

  private startLaunch(): Promise<void> {
    if (this.launchPromise) return this.launchPromise;

    const previousBrowser = this.browser;
    this.browser = undefined;
    this.scraperFactory?.clearCache();
    this.scraperFactory = undefined;

    const promise = (async () => {
      if (previousBrowser) {
        await previousBrowser.close?.().catch(() => {});
      }
      await this.launchAndRegister();
    })().finally(() => {
      if (this.launchPromise === promise) {
        this.launchPromise = undefined;
      }
    });

    this.launchPromise = promise;
    return promise;
  }

  private async launchAndRegister(): Promise<void> {
    if (this.closing) {
      throw new Error('Server is shutting down');
    }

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

    if (!browser) {
      throw new Error('Failed to launch Chromium browser');
    }

    if (this.closing) {
      await browser.close?.().catch(() => {});
      throw new Error('Server is shutting down');
    }

    const scraperFactory = new OlxScraperFactory(browser);

    this.registry.clear();
    this.registry
      .register(new SearchListingsTool(scraperFactory))
      .register(new GetListingDetailsTool(scraperFactory))
      .register(new GetCategoryFiltersTool());

    this.cachedTools = this.buildToolListings();
    this.scraperFactory = scraperFactory;
    this.browser = browser;
    if (this.retryRelaunchTimer) {
      clearTimeout(this.retryRelaunchTimer);
      this.retryRelaunchTimer = undefined;
    }

    // Trigger background recovery if Chromium dies while idle so readiness probes (/health)
    // can recover without waiting for an incoming tools/call.
    if (typeof browser.once === 'function') {
      browser.once('disconnected', () => {
        if (this.closing || this.browser !== browser) return;
        this.scheduleBackgroundRecovery();
      });
    }
  }

  private scheduleBackgroundRecovery(): void {
    if (this.closing || this.launchPromise || this.retryRelaunchTimer) return;
    const elapsed = Date.now() - this.lastAutoRelaunchAt;
    const delayMs = Math.max(0, AUTO_RELAUNCH_COOLDOWN_MS - elapsed);

    const runRecovery = () => {
      this.retryRelaunchTimer = undefined;
      if (this.closing || this.launchPromise || this.isBrowserConnected()) return;
      this.lastAutoRelaunchAt = Date.now();
      void this.ensureBrowserHealthy().catch(error => {
        console.error('Background Chromium relaunch failed:', error);
      });
    };

    if (delayMs === 0) {
      runRecovery();
      return;
    }

    this.retryRelaunchTimer = setTimeout(runRecovery, delayMs);
    this.retryRelaunchTimer.unref?.();
  }

  private buildToolListings(): CachedToolListing[] {
    return this.registry.getAllTools().map(tool => ({
      name: tool.name,
      ...(tool.title ? { title: tool.title } : {}),
      description: tool.description,
      inputSchema: zodToJsonSchema(tool.inputSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    }));
  }

  private async ensureBrowserHealthy(): Promise<void> {
    if (this.closing) {
      throw new Error('Server is shutting down');
    }
    if (this.launchPromise) {
      await this.launchPromise;
      if (this.closing) {
        throw new Error('Server is shutting down');
      }
      return;
    }
    if (this.isBrowserConnected()) {
      return;
    }
    await this.startLaunch();
  }

  private setupHandlers(server: Server, requestSignal?: AbortSignal): void {
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.cachedTools ?? this.buildToolListings(),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params;

      if (this.isBrowserConnected() && !this.launchPromise && !this.registry.has(name)) {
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
    this.lastAutoRelaunchAt = 0;
    if (this.retryRelaunchTimer) {
      clearTimeout(this.retryRelaunchTimer);
      this.retryRelaunchTimer = undefined;
    }
    const inFlight = this.launchPromise;
    if (inFlight) {
      await inFlight.catch(() => {});
    }
    if (this.scraperFactory) {
      this.scraperFactory.clearCache();
      this.scraperFactory = undefined;
    }
    if (this.browser) {
      const browser = this.browser;
      this.browser = undefined;
      await browser.close?.().catch(() => {});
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
