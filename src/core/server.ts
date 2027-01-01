import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  type CallToolRequest,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { chromium, type Browser, type LaunchOptions } from 'playwright';

import { raceWithAbort, throwIfAborted } from './abort.js';
import { installChromium, isMissingChromium } from './chromium-install.js';
import { ToolRegistry } from './tool-registry.js';
import { SearchListingsTool } from '../tools/search/search-listings.tool.js';
import { GetListingDetailsTool } from '../tools/listing/get-listing-details.tool.js';
import { GetCategoryFiltersTool } from '../tools/category/get-category-filters.tool.js';
import { OlxScraperFactory } from '../scrapers/olx/scraper.factory.js';
import { DEFAULT_MAX_CONCURRENCY } from '../cli/options.js';
import { createError, type OlxDomain, type Result } from './types.js';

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
/** How long a failed Chromium download is reported again instead of being repeated. */
const DOWNLOAD_RETRY_DELAY_MS = 30_000;

const CHROMIUM_ARGS = [
  '--disable-dev-shm-usage',
  '--disable-accelerated-2d-canvas',
  '--no-first-run',
  '--disable-gpu',
];
// Chromium refuses --no-zygote unless its sandbox is off too.
const UNSANDBOXED_ARGS = ['--no-sandbox', '--disable-setuid-sandbox', '--no-zygote'];
const FIRST_PAGE_TIMEOUT_MS = 15_000;
/** How Playwright and Chromium report a sandbox that this system does not allow. */
const SANDBOX_FAILURE =
  /Chromium sandboxing failed|No usable sandbox|crbug\.com\/(?:357670|638180)/;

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
  private sandboxUnavailable = false;
  private installAbort?: AbortController | undefined;
  private failedDownload?: { readonly error: unknown; readonly retryAt: number } | undefined;
  private closing = false;
  private readonly activeCalls = new Set<Promise<unknown>>();

  constructor(private readonly config: ServerConfig) {
    this.concurrencyGate = new ConcurrencyGate(config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.registerTools();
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

    const browser = await this.launchChromium().catch(async (error: unknown) => {
      if (!isMissingChromium(error)) throw error;
      await this.downloadChromium();
      return this.launchChromium();
    });

    if (!browser) {
      throw new Error('Failed to launch Chromium browser');
    }

    if (this.closing) {
      await browser.close?.().catch(() => {});
      throw new Error('Server is shutting down');
    }

    this.scraperFactory = new OlxScraperFactory(browser);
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

  private async downloadChromium(): Promise<void> {
    if (this.closing) throw new Error('Server is shutting down');
    if (this.failedDownload && Date.now() < this.failedDownload.retryAt) {
      throw this.failedDownload.error;
    }
    this.installAbort = new AbortController();
    try {
      await installChromium({
        headless: this.config.headless ?? true,
        signal: this.installAbort.signal,
      });
      this.failedDownload = undefined;
    } catch (error) {
      this.failedDownload = { error, retryAt: Date.now() + DOWNLOAD_RETRY_DELAY_MS };
      throw error;
    } finally {
      this.installAbort = undefined;
    }
    if (this.closing) throw new Error('Server is shutting down');
  }

  /**
   * Chromium's sandbox contains a hostile page, but some systems do not allow it, such as
   * most containers and apps that are sandboxed themselves. There it runs without one.
   */
  private async launchChromium(): Promise<Browser> {
    const headless = this.config.headless ?? true;
    const unsandboxed = { headless, args: [...CHROMIUM_ARGS, ...UNSANDBOXED_ARGS] };
    if (this.sandboxUnavailable) return chromium.launch(unsandboxed);

    let reason: unknown;
    // A crash on the first page is how macOS shows it, but also has passing causes: try twice.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await launchUsable({ headless, chromiumSandbox: true, args: CHROMIUM_ARGS });
      } catch (error) {
        if (this.closing) throw new Error('Server is shutting down');
        reason = error;
        if (SANDBOX_FAILURE.test(String(error))) break;
        if (!(error instanceof FirstPageError)) throw error;
      }
    }

    // Only a browser that works without the sandbox shows that the sandbox was the problem.
    const browser = await launchUsable(unsandboxed);
    this.sandboxUnavailable = true;
    console.error(
      'WARNING: Chromium cannot use its sandbox on this system, so it runs without one.',
      `(${SANDBOX_FAILURE.exec(String(reason))?.[0] ?? String(reason).split('\n')[0]})`
    );
    return browser;
  }

  /**
   * Register tools once, before any browser exists, so tools/list can answer during launch.
   * Scraping tools reach whichever scraper factory belongs to the current browser.
   */
  private registerTools(): void {
    const scraperFactory = {
      getScraper: (domain: OlxDomain) => {
        if (!this.scraperFactory) throw new Error('Browser is not available');
        return this.scraperFactory.getScraper(domain);
      },
    } as OlxScraperFactory;

    this.registry
      .register(new SearchListingsTool(scraperFactory))
      .register(new GetListingDetailsTool(scraperFactory))
      .register(new GetCategoryFiltersTool());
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

  /**
   * Waits for a working browser. Resolves with a tool error when there is none to be had, and
   * rejects when the call is cancelled or the server closes.
   */
  private async findBrowserProblem(signal?: AbortSignal): Promise<Result<never> | undefined> {
    throwIfAborted(signal);
    try {
      // A cancelled call stops waiting, but other calls may need the same launch, and a
      // download under way is not wasted.
      await raceWithAbort(this.ensureBrowserHealthy(), signal);
      return undefined;
    } catch (error) {
      if (this.closing || signal?.aborted) throw error;
      return createError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private setupHandlers(server: Server, requestSignal?: AbortSignal): void {
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: (this.cachedTools ??= this.buildToolListings()),
    }));

    type CallExtra = { signal?: AbortSignal };
    const callTool = async (request: CallToolRequest, extra?: CallExtra) => {
      const { name, arguments: args } = request.params;

      const tool = this.registry.get(name);
      if (!tool) {
        throw new McpError(ErrorCode.InvalidParams, `Tool not found: ${name}`);
      }

      const combined = combineAbortSignals(extra?.signal, requestSignal);
      try {
        // getCategoryFilters uses plain HTTP requests, so it does not wait for Chromium.
        const findBrowserProblem = async () =>
          tool instanceof GetCategoryFiltersTool
            ? undefined
            : this.findBrowserProblem(combined.signal);

        // Checked before taking a slot, as the first launch may include a download and would
        // hold up calls that need no browser. Checked again in case it died in the queue.
        const result =
          (await findBrowserProblem()) ??
          (await this.concurrencyGate.run(
            async () =>
              (await findBrowserProblem()) ?? (await tool.execute(args || {}, combined.signal)),
            combined.signal
          ));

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
              text: serializeResult(result.data),
            },
          ],
        };
      } finally {
        combined.cleanup();
      }
    };

    server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
      const call = callTool(request, extra);
      this.activeCalls.add(call);
      const done = () => void this.activeCalls.delete(call);
      call.then(done, done);
      return call;
    });
  }

  /** Resolves when the tool calls running now have finished. */
  async idle(): Promise<void> {
    await Promise.allSettled(this.activeCalls);
  }

  getServer(): Server {
    return this.server;
  }

  async cleanup(): Promise<void> {
    this.closing = true;
    this.lastAutoRelaunchAt = 0;
    if (this.retryRelaunchTimer) {
      clearTimeout(this.retryRelaunchTimer);
      this.retryRelaunchTimer = undefined;
    }
    this.installAbort?.abort();
    const inFlight = this.launchPromise;
    if (inFlight) {
      await inFlight.catch(() => {});
    }
    this.failedDownload = undefined;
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

class FirstPageError extends Error {}

/**
 * Launches Chromium and checks that it can open a page: inside another sandbox on macOS it
 * launches, but dies on the first one. A browser that fails the check is closed.
 */
async function launchUsable(options: LaunchOptions): Promise<Browser> {
  const browser = await chromium.launch(options);
  if (!browser) return browser;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Chromium did not open a page within ${FIRST_PAGE_TIMEOUT_MS} ms`)),
      FIRST_PAGE_TIMEOUT_MS
    );
  });
  const openPage = browser
    .newPage()
    .then(page => page.close())
    .catch(error => {
      throw new FirstPageError(error instanceof Error ? error.message : String(error));
    });
  try {
    await Promise.race([openPage, timeout]);
    return browser;
  } catch (error) {
    // Not awaited, as a browser that hangs may not close either.
    browser.close().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Compact on purpose: the reader is a model, and indentation was over a quarter of a
 * search result. Dates lose the ".000" that Date adds, as OLX times have no milliseconds.
 */
function serializeResult(data: unknown): string {
  return JSON.stringify(data, function (this: Record<string, unknown>, key, value: unknown) {
    return typeof value === 'string' && this[key] instanceof Date
      ? value.replace('.000Z', 'Z')
      : value;
  });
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
