import { Browser, Page } from 'playwright';
import { Result, ScraperConfig } from '../../core/types.js';

export interface IScraper<TQuery, TResult> {
  scrape(query: TQuery, signal?: AbortSignal): Promise<Result<TResult>>;
  validateQuery(query: unknown): query is TQuery;
}

/**
 * A failure that repeating the operation cannot fix — a stale selector will be
 * just as stale on the third page load. retryOperation surfaces these
 * immediately instead of spending the full backoff schedule on them.
 */
export class NonRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableError';
  }
}

export abstract class PlaywrightScraper<TQuery, TResult> implements IScraper<TQuery, TResult> {
  constructor(
    protected readonly config: ScraperConfig,
    protected readonly browser: Browser
  ) {}

  abstract scrape(query: TQuery, signal?: AbortSignal): Promise<Result<TResult>>;
  abstract validateQuery(query: unknown): query is TQuery;

  protected async withPage<T>(fn: (page: Page) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new NonRetryableError('Operation cancelled');
    }

    const newPageOptions: Parameters<typeof this.browser.newPage>[0] = {};
    if (this.config.userAgent) {
      newPageOptions.userAgent = this.config.userAgent;
    }
    const page = await this.browser.newPage(newPageOptions);

    // Memoize close so abort and finally await the exact same page-close operation,
    // ensuring in-flight navigations stop immediately and the page finishes closing before return.
    let closePromise: Promise<void> | undefined;
    const closePage = () => {
      if (!closePromise) {
        closePromise = page.close().catch(() => {});
      }
      return closePromise;
    };

    const onAbort = () => {
      void closePage();
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    try {
      if (signal?.aborted) {
        throw new NonRetryableError('Operation cancelled');
      }

      page.setDefaultTimeout(this.config.timeout);
      const result = await fn(page);
      if (signal?.aborted) {
        throw new NonRetryableError('Operation cancelled');
      }
      return result;
    } catch (error) {
      if (signal?.aborted) {
        throw new NonRetryableError('Operation cancelled');
      }
      throw error;
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      await closePage();
    }
  }

  protected async retryOperation<T>(
    operation: () => Promise<T>,
    maxRetries: number = this.config.retries,
    signal?: AbortSignal
  ): Promise<T> {
    let lastError: Error;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) {
        throw new NonRetryableError('Operation cancelled');
      }

      try {
        return await operation();
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        if (lastError instanceof NonRetryableError || signal?.aborted || attempt === maxRetries) {
          throw signal?.aborted ? new NonRetryableError('Operation cancelled') : lastError;
        }

        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
        await abortableSleep(delay, signal);
      }
    }

    throw lastError!;
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new NonRetryableError('Operation cancelled'));
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new NonRetryableError('Operation cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}
