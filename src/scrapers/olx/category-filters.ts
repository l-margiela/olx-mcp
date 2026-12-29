import type { APIRequestContext } from 'playwright';
import { getDomainConfig } from './domain-config.js';
import { parseOlxState } from './olx-state.js';

const categoryPathPattern = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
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

  const exact = categories.find(item => item.id === reference || item.path === reference);
  if (exact || reference.includes('/')) return exact;

  const matches = categories.filter(item => item.path.endsWith(`/${reference}`));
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

let cachedCategoryState: CachedCategoryState | undefined;
let pendingCategoryState: Promise<unknown> | undefined;

export const clearOlxCategoryStateCache = (): void => {
  cachedCategoryState = undefined;
  pendingCategoryState = undefined;
};

export const getCachedOlxCategoryState = async (
  loadState: () => Promise<unknown>,
  signal?: AbortSignal,
  ttlMs = DEFAULT_CATEGORY_STATE_TTL_MS
): Promise<unknown> => {
  signal?.throwIfAborted();
  if (cachedCategoryState && cachedCategoryState.expiresAt > Date.now()) {
    return cachedCategoryState.state;
  }

  if (!pendingCategoryState) {
    pendingCategoryState = Promise.resolve()
      .then(loadState)
      .then(state => {
        cachedCategoryState = { state, expiresAt: Date.now() + ttlMs };
        return state;
      })
      .finally(() => {
        pendingCategoryState = undefined;
      });
  }

  const state = await pendingCategoryState;
  signal?.throwIfAborted();
  return state;
};

export const fetchOlxCategoryState = async (
  request: APIRequestContext,
  signal?: AbortSignal
): Promise<unknown> => {
  signal?.throwIfAborted();
  const config = getDomainConfig('olx.pl');
  const url = new URL(config.urlPatterns.searchPath(), config.baseUrl).href;
  const response = await request.get(url, { maxRedirects: 0, timeout: 15_000 });
  try {
    signal?.throwIfAborted();
    if (!response.ok())
      throw new Error(`Could not load OLX category filters (HTTP ${response.status()})`);

    // Both maps are present on the main OLX Poland listing page, including the
    // filter definitions for categories other than the one the page displays.
    const state = parseOlxState(await response.text());
    signal?.throwIfAborted();
    const categories = categoriesFromState(state);
    const filters = filtersFromState(state);
    if (!categories || !filters) {
      throw new Error('OLX category filter data is unavailable');
    }
    return {
      categories: { list: categories },
      listing: { filters: { data: filters } },
    };
  } finally {
    await response.dispose();
  }
};
