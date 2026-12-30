import { request as playwrightRequest, type APIRequestContext } from 'playwright';
import type { OlxDomain } from '../../core/types.js';
import { DEFAULT_USER_AGENT, getDomainConfig } from './domain-config.js';
import { parseOlxState } from './olx-state.js';

// Unicode letters/digits handle live category slugs on olx.pt (e.g. ciclídeo, Caca)
// and olx.bg (e.g. Cyrillic homoglyphs) while still rejecting traversal, query and host chars.
const categoryPathPattern = /^[\p{L}\p{N}][\p{L}\p{N}_-]*(?:\/[\p{L}\p{N}][\p{L}\p{N}_-]*)*$/u;
const filterKeyPattern = /^filter_(?:enum|float|bool)_[a-z0-9_]+$/;

const normalizeCategoryReference = (value: string): string => {
  const trimmed = value.trim().toLowerCase();
  let start = 0;
  let end = trimmed.length;
  while (start < end && trimmed.charCodeAt(start) === 47) start++;
  while (end > start && trimmed.charCodeAt(end - 1) === 47) end--;
  return trimmed.slice(start, end);
};

export const isOlxCategoryReference = (value: string): boolean =>
  categoryPathPattern.test(normalizeCategoryReference(value));

export const encodeCategoryPath = (path: string): string =>
  path
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');

export interface OlxCategory {
  id: string;
  path: string;
  name: string;
}

export interface CategoryFilter {
  key: string;
  label: string;
  type: string;
  values: { label: string; value: string }[];
  unit?: string;
  numericType?: 'integer' | 'float';
  ranges?: number[];
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const readCategoryId = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  return undefined;
};

const categoriesFromState = (state: unknown) =>
  record(record(record(state)?.['categories'])?.['list']);

const listingFromState = (state: unknown) => record(record(state)?.['listing']);

const filtersFromState = (state: unknown) =>
  record(record(listingFromState(state)?.['filters'])?.['data']);

export const resolveOlxCategory = (state: unknown, category: string): OlxCategory | undefined => {
  const reference = normalizeCategoryReference(category);
  if (!categoryPathPattern.test(reference)) return undefined;

  const catalog = categoriesFromState(state) ?? {};
  const categories = Object.values(catalog).flatMap(entry => {
    const item = record(entry);
    const id = readCategoryId(item?.['id']);
    const path = item?.['path'];
    const name = item?.['name'];
    return id &&
      typeof path === 'string' &&
      categoryPathPattern.test(path) &&
      typeof name === 'string'
      ? [{ id, path, name }]
      : [];
  });

  const exact = categories.find(
    item => item.id === reference || item.path.toLowerCase() === reference
  );
  if (exact || reference.includes('/')) return exact;

  const matches = categories.filter(item => item.path.toLowerCase().endsWith(`/${reference}`));
  return matches.length === 1 ? matches[0] : undefined;
};

export const categoryFiltersFromState = (
  state: unknown,
  categoryId = readCategoryId(record(listingFromState(state)?.['listing'])?.['categoryId'])
): CategoryFilter[] => {
  if (categoryId === undefined) return [];

  const filters: CategoryFilter[] = [];
  for (const [key, definitions] of Object.entries(filtersFromState(state) ?? {})) {
    if (!filterKeyPattern.test(key)) continue;

    for (const entry of list(definitions)) {
      const definition = record(entry);
      const label = definition?.['label'];
      const type = definition?.['type'];
      if (typeof label !== 'string' || typeof type !== 'string') continue;

      const options = list(definition?.['options']).map(record);
      const option = options.find(item =>
        list(item?.['categories']).some(id => readCategoryId(id) === categoryId)
      );
      if (!option) continue;

      const values = list(definition?.['values']).flatMap(entry => {
        const choice = record(entry);
        const label = choice?.['label'];
        const value = choice?.['value'];
        return typeof label === 'string' && typeof value === 'string' ? [{ label, value }] : [];
      });
      // Search accepts enum values only when OLX lists them in the catalog.
      if (key.startsWith('filter_enum_') && values.length === 0) continue;

      // OLX enables checkbox filters only when the query parameter is exactly 1.
      if (type === 'checkbox' && key.startsWith('filter_bool_') && values.length === 0) {
        values.push({ label, value: '1' });
      }
      if (key.startsWith('filter_bool_') && values.length === 0) continue;

      const filter: CategoryFilter = { key, label, type, values };
      const unit = definition?.['unit'];
      if (typeof unit === 'string' && unit.length > 0) filter.unit = unit;

      if (key.startsWith('filter_float_')) {
        const numericType = record(option['constraints'])?.['type'];
        if (numericType === 'integer' || numericType === 'float') filter.numericType = numericType;

        const ranges = list(option['ranges']).filter(
          (value): value is number => typeof value === 'number' && Number.isFinite(value)
        );
        if (ranges.length > 0) filter.ranges = ranges;
      }

      filters.push(filter);
      break;
    }
  }

  return filters;
};

export const DEFAULT_CATEGORY_STATE_TTL_MS = 10 * 60 * 1000;

interface CachedCategoryState {
  readonly state: unknown;
  readonly expiresAt: number;
}

const cachedCategoryStates = new Map<OlxDomain, CachedCategoryState>();
const pendingCategoryStates = new Map<OlxDomain, Promise<unknown>>();

export const clearOlxCategoryStateCache = (domain?: OlxDomain): void => {
  if (domain) {
    cachedCategoryStates.delete(domain);
    pendingCategoryStates.delete(domain);
    return;
  }
  cachedCategoryStates.clear();
  pendingCategoryStates.clear();
};

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Operation cancelled');
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Operation cancelled')
    );
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Operation cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

export const getCachedOlxCategoryState = async (
  domain: OlxDomain,
  loadState: () => Promise<unknown>,
  signal?: AbortSignal,
  ttlMs = DEFAULT_CATEGORY_STATE_TTL_MS
): Promise<unknown> => {
  throwIfAborted(signal);
  const cached = cachedCategoryStates.get(domain);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.state;
  }

  let pending = pendingCategoryStates.get(domain);
  if (!pending) {
    const created = Promise.resolve()
      .then(loadState)
      .then(state => {
        if (pendingCategoryStates.get(domain) === created) {
          cachedCategoryStates.set(domain, { state, expiresAt: Date.now() + ttlMs });
        }
        return state;
      })
      .finally(() => {
        if (pendingCategoryStates.get(domain) === created) {
          pendingCategoryStates.delete(domain);
        }
      });
    // Prevent Node unhandledRejection if all callers abort before the shared fetch fails.
    created.catch(() => {});
    pendingCategoryStates.set(domain, created);
    pending = created;
  }

  const state = await raceWithAbort(pending, signal);
  throwIfAborted(signal);
  return state;
};

export const fetchOlxCategoryState = async (
  domain: OlxDomain,
  request: APIRequestContext,
  signal?: AbortSignal
): Promise<unknown> => {
  signal?.throwIfAborted();
  const config = getDomainConfig(domain);
  const url = new URL(config.urlPatterns.searchPath(), config.baseUrl).href;
  const response = await request.get(url, { maxRedirects: 0, timeout: 15_000 });
  try {
    signal?.throwIfAborted();
    if (!response.ok())
      throw new Error(`Could not load ${domain} category filters (HTTP ${response.status()})`);

    // Both maps are present on each domain's main listing page, including the
    // filter definitions for categories other than the one the page displays.
    const state = parseOlxState(await response.text());
    signal?.throwIfAborted();
    const categories = categoriesFromState(state);
    const filters = filtersFromState(state);
    if (!categories || !filters) {
      throw new Error(`OLX category filter data is unavailable for ${domain}`);
    }
    return {
      categories: { list: categories },
      listing: { filters: { data: filters } },
    };
  } finally {
    await response.dispose();
  }
};

/**
 * Load and TTL-cache a domain's category catalog using a standalone Playwright APIRequestContext
 * so shared in-flight fetches are never aborted when an individual search page closes.
 */
export const loadCachedOlxCategoryState = (
  domain: OlxDomain,
  signal?: AbortSignal,
  ttlMs = DEFAULT_CATEGORY_STATE_TTL_MS
): Promise<unknown> =>
  getCachedOlxCategoryState(
    domain,
    async () => {
      const context = await playwrightRequest.newContext({ userAgent: DEFAULT_USER_AGENT });
      try {
        return await fetchOlxCategoryState(domain, context);
      } finally {
        await context.dispose();
      }
    },
    signal,
    ttlMs
  );
