import type { Listing, OlxPolandSearchFilters, OlxSearchCondition } from '../../core/types.js';
import { NonRetryableError } from '../base/scraper.interface.js';

interface CategoryFilterDefinition {
  readonly key: string;
  readonly values: readonly { readonly value: string }[];
  readonly numericType?: 'integer' | 'float';
}

const CONDITION_KEYS = ['filter_enum_state', 'filter_enum_condition'];
const FLOAT_BOUNDARY = /^(filter_float_[a-z0-9_]+):(from|to)$/;
const FILTER_KEY = /^filter_(?:enum|float|bool)_[a-z0-9_]+$/;
const NUMERIC_VALUE = /^-?\d+(?:\.\d+)?$/;
const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;
// Allow minor clock skew between the local machine and OLX's servers so brand-new listings aren't dropped.
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

export function applyOlxSearchFilters(
  url: URL,
  filters: OlxPolandSearchFilters,
  categoryFilters?: readonly CategoryFilterDefinition[]
): void {
  if (filters.photosOnly) url.searchParams.set('search[photos]', '1');
  if (filters.condition) {
    const key = resolveConditionKey(filters.condition, categoryFilters);
    url.searchParams.set(`search[${key}][0]`, filters.condition);
  }
  if (filters.sellerType) url.searchParams.set('search[private_business]', filters.sellerType);
  if (filters.distance !== undefined)
    url.searchParams.set('search[dist]', String(filters.distance));
}

function resolveConditionKey(
  condition: OlxSearchCondition,
  categoryFilters?: readonly CategoryFilterDefinition[]
): string {
  if (categoryFilters === undefined) return 'filter_enum_state';

  const key = CONDITION_KEYS.find(key =>
    categoryFilters.some(
      filter => filter.key === key && filter.values.some(choice => choice.value === condition)
    )
  );
  if (!key) throw new NonRetryableError(`Category does not offer condition "${condition}"`);
  return key;
}

/** Use only filter keys and enumerated values offered by the resolved category. */
export function applyOlxCategoryFilters(
  url: URL,
  attributes: NonNullable<OlxPolandSearchFilters['attributes']>,
  definitions: readonly CategoryFilterDefinition[]
): void {
  const filters = new Map(definitions.map(filter => [filter.key, filter]));

  for (const [key, input] of Object.entries(attributes)) {
    const boundary = FLOAT_BOUNDARY.exec(key);
    const filterKey = boundary?.[1] ?? key;
    const filter = filters.get(filterKey);
    if (!filter || !FILTER_KEY.test(filterKey)) {
      throw new NonRetryableError(`Category does not offer attribute "${key}"`);
    }

    const values = typeof input === 'string' ? [input] : input;
    if (filterKey.startsWith('filter_float_')) {
      applyNumericAttribute(url.searchParams, filter, key, values, boundary?.[2]);
      continue;
    }

    const allowed = new Set(filter.values.map(({ value }) => value));
    if (!values.length || values.some(value => !allowed.has(value))) {
      throw new NonRetryableError(`Use a value returned by getCategoryFilters for "${key}"`);
    }

    const uniqueValues = [...new Set(values)];
    if (filterKey.startsWith('filter_bool_')) {
      const [value] = uniqueValues;
      if (value === undefined || uniqueValues.length !== 1) {
        throw new NonRetryableError(`Attribute "${key}" requires one value`);
      }
      setAttributeParam(url.searchParams, `search[${key}]`, value);
    } else {
      uniqueValues.forEach((value, index) => {
        setAttributeParam(url.searchParams, `search[${key}][${index}]`, value);
      });
    }
  }
}

function applyNumericAttribute(
  params: URLSearchParams,
  filter: CategoryFilterDefinition,
  key: string,
  values: string[],
  boundary: string | undefined
): void {
  const [first, second] = values;
  if (
    first === undefined ||
    values.length > (boundary ? 1 : 2) ||
    values.some(value => {
      const number = Number(value);
      return (
        !NUMERIC_VALUE.test(value) ||
        !Number.isFinite(number) ||
        (filter.numericType === 'integer' && !Number.isSafeInteger(number))
      );
    })
  ) {
    throw new NonRetryableError(`Attribute "${key}" requires valid numeric bounds`);
  }

  const from = `search[${filter.key}:from]`;
  const to = `search[${filter.key}:to]`;
  if (boundary === 'from') {
    setAttributeParam(params, from, first);
  } else if (boundary === 'to') {
    setAttributeParam(params, to, first);
  } else {
    setAttributeParam(params, from, first);
    setAttributeParam(params, to, second ?? first);
  }

  const lower = params.get(from);
  const upper = params.get(to);
  if (lower !== null && upper !== null && Number(lower) > Number(upper)) {
    throw new NonRetryableError(
      `Minimum must be less than or equal to maximum for "${filter.key}"`
    );
  }
}

function setAttributeParam(params: URLSearchParams, key: string, value: string): void {
  if (params.has(key)) {
    throw new NonRetryableError(`The attribute filter "${key}" was supplied more than once`);
  }
  params.set(key, value);
}

type LocalFilterFields = Pick<Listing, 'createdAt' | 'negotiable' | 'isPromoted'>;

export function createOlxListingPredicate(
  { postedWithin, negotiableOnly, excludePromoted }: OlxPolandSearchFilters,
  now: number = Date.now()
): ((listing: LocalFilterFields) => boolean) | undefined {
  if (postedWithin === undefined && !negotiableOnly && !excludePromoted) return undefined;

  const cutoff =
    postedWithin === undefined ? undefined : now - postedWithin * MILLISECONDS_PER_HOUR;
  const upperBound = now + CLOCK_SKEW_TOLERANCE_MS;
  return listing => {
    const createdAt = listing.createdAt?.getTime();
    return (
      (cutoff === undefined ||
        (createdAt !== undefined && createdAt >= cutoff && createdAt <= upperBound)) &&
      (!negotiableOnly || listing.negotiable === true) &&
      (!excludePromoted || listing.isPromoted === false)
    );
  };
}
