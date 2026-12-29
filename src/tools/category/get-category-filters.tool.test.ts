import { request, type APIRequestContext } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categoryFiltersFromState,
  clearOlxCategoryStateCache,
  fetchOlxCategoryState,
  isOlxCategoryReference,
  resolveOlxCategory,
} from '../../scrapers/olx/category-filters.js';
import { DEFAULT_USER_AGENT } from '../../scrapers/olx/domain-config.js';
import { GetCategoryFiltersTool } from './get-category-filters.tool.js';

vi.mock('playwright', () => ({ request: { newContext: vi.fn() } }));

const category = {
  id: 1197,
  path: 'elektronika/komputery/komputery-stacjonarne',
  name: 'Komputery stacjonarne',
};
const expectedCategory = { ...category, id: '1197' };

const state = {
  categories: {
    list: {
      [category.id]: category,
      4: { id: 4, path: 'praca', name: 'Praca' },
      10: { id: 10, path: 'zwierzeta/pozostale', name: 'Pozostałe' },
      20: { id: 20, path: 'elektronika/pozostale', name: 'Pozostałe' },
    },
  },
  listing: {
    listing: { categoryId: 1197 },
    filters: {
      data: {
        filter_enum_brand: [
          {
            type: 'select',
            label: 'Producent',
            values: [{ label: 'Inny', value: 'other' }],
            options: [{ categories: [10] }],
          },
          {
            type: 'select',
            label: 'Marka',
            unit: null,
            values: [{ label: 'Apple', value: 'apple', icon: null }],
            options: [{ categories: [1197] }],
          },
        ],
        filter_float_price: [
          {
            type: 'price',
            label: 'Cena',
            unit: 'zł',
            values: [],
            options: [
              { categories: [1197], ranges: [50, 100], constraints: { type: 'float' } },
              { categories: [10], ranges: [5, 10], constraints: { type: 'float' } },
            ],
          },
        ],
        filter_bool_manager: [
          {
            type: 'checkbox',
            label: 'Kadra kierownicza',
            values: [],
            options: [{ categories: [4] }],
          },
        ],
        owner_type: [
          { type: 'select', label: 'Prywatnie czy jako firma', options: [{ categories: [1197] }] },
        ],
      },
    },
  },
};

const emptyEnumFilters = {
  filter_enum_vin: [{ type: 'input', label: 'VIN', values: [], options: [{ categories: [84] }] }],
  filter_enum_compatibility_list: [
    {
      type: 'dynamicmultichoice',
      label: 'Lista kompatybilności',
      values: [],
      options: [{ categories: [84] }],
    },
  ],
};

const stateHtml = (value: unknown) =>
  `<script id="olx-init-config">\nwindow.__PRERENDERED_STATE__ = ${JSON.stringify(JSON.stringify(value))};\n</script>`;

const mockRequest = (html = stateHtml(state), status = 200) => {
  const dispose = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn().mockResolvedValue(undefined);
  const get = vi.fn().mockResolvedValue({
    ok: () => status === 200,
    status: () => status,
    text: async () => html,
    dispose,
  });
  const newContext = vi.mocked(request.newContext);
  newContext.mockResolvedValueOnce({ get, dispose: close } as unknown as APIRequestContext);
  return { newContext, get, close, dispose };
};

describe('OLX category catalog', () => {
  it('resolves known IDs, full slug paths, mixed-case/Unicode paths and unique short slugs', () => {
    const unicodeState = {
      ...state,
      categories: {
        list: {
          ...state.categories.list,
          30: { id: 30, path: 'animais/peixes/ciclídeo', name: 'Ciclídeo' },
          31: { id: 31, path: 'desporto-e-lazer/Caca', name: 'Caça' },
          32: { id: 32, path: 'avtochasti-aksesoari/aksesоari', name: 'Аксесоари' },
        },
      },
    };
    for (const reference of [
      '1197',
      `/${category.path}/`,
      'Elektronika/Komputery/Komputery-Stacjonarne',
      'komputery-stacjonarne',
    ]) {
      expect(resolveOlxCategory(unicodeState, reference)).toEqual(expectedCategory);
    }
    expect(resolveOlxCategory(unicodeState, 'animais/peixes/ciclídeo')).toEqual({
      id: '30',
      path: 'animais/peixes/ciclídeo',
      name: 'Ciclídeo',
    });
    expect(resolveOlxCategory(unicodeState, 'desporto-e-lazer/caca')).toEqual({
      id: '31',
      path: 'desporto-e-lazer/Caca',
      name: 'Caça',
    });
    expect(resolveOlxCategory(unicodeState, 'avtochasti-aksesoari/aksesоari')).toEqual({
      id: '32',
      path: 'avtochasti-aksesoari/aksesоari',
      name: 'Аксесоари',
    });
    expect(resolveOlxCategory(state, 'pozostale')).toBeUndefined();
    expect(resolveOlxCategory(state, '99999')).toBeUndefined();
    expect(resolveOlxCategory(state, 'elektronika/../praca')).toBeUndefined();
  });

  it('normalizes slash-heavy category references in linear time', () => {
    const start = Date.now();
    expect(isOlxCategoryReference(`a${'/'.repeat(40_000)}b`)).toBe(false);
    expect(resolveOlxCategory(state, `///${category.path}///`)).toEqual(expectedCategory);
    expect(Date.now() - start).toBeLessThan(200);
  });

  it('retains only category and filter slices when fetching catalog state', async () => {
    const html = stateHtml({
      ...state,
      listing: {
        ...state.listing,
        listing: { ...state.listing.listing, ads: [{ id: 1, title: 'Large ad payload' }] },
      },
      extraBulkData: 'should-not-be-cached',
    });
    const dispose = vi.fn().mockResolvedValue(undefined);
    const requestContext = {
      get: vi.fn().mockResolvedValue({
        ok: () => true,
        status: () => 200,
        text: async () => html,
        dispose,
      }),
    } as unknown as APIRequestContext;

    const cached = (await fetchOlxCategoryState('olx.pl', requestContext)) as Record<
      string,
      unknown
    >;
    expect(cached).not.toHaveProperty('extraBulkData');
    expect((cached['listing'] as Record<string, unknown>)['listing']).toBeUndefined();
    expect(resolveOlxCategory(cached, '1197')).toEqual(expectedCategory);
    expect(categoryFiltersFromState(cached, '1197')).toHaveLength(2);
  });

  it('selects definitions and options for the requested category', () => {
    expect(categoryFiltersFromState(state)).toEqual([
      {
        key: 'filter_enum_brand',
        label: 'Marka',
        type: 'select',
        values: [{ label: 'Apple', value: 'apple' }],
      },
      {
        key: 'filter_float_price',
        label: 'Cena',
        type: 'price',
        values: [],
        unit: 'zł',
        numericType: 'float',
        ranges: [50, 100],
      },
    ]);
    expect(categoryFiltersFromState(state, '4')).toEqual([
      {
        key: 'filter_bool_manager',
        label: 'Kadra kierownicza',
        type: 'checkbox',
        values: [{ label: 'Kadra kierownicza', value: '1' }],
      },
    ]);
    expect(categoryFiltersFromState(state, '20')).toEqual([]);
    expect(categoryFiltersFromState(undefined)).toEqual([]);
  });

  it('omits enum and non-checkbox boolean filters without selectable values', () => {
    const listing = {
      filters: {
        data: {
          ...emptyEnumFilters,
          filter_bool_toggle: [
            { type: 'toggle', label: 'Toggle', values: [], options: [{ categories: [84] }] },
          ],
        },
      },
    };
    expect(categoryFiltersFromState({ listing }, '84')).toEqual([]);
  });
});

describe('GetCategoryFiltersTool', () => {
  beforeEach(() => {
    clearOlxCategoryStateCache();
  });

  it('loads the catalog with the browser user-agent, caches it, and closes the request context', async () => {
    const { newContext, get, close, dispose } = mockRequest();
    const tool = new GetCategoryFiltersTool();

    await expect(tool.execute({ domain: 'olx.pl', category: '1197' })).resolves.toEqual({
      success: true,
      data: {
        domain: 'olx.pl',
        category: expectedCategory,
        filters: categoryFiltersFromState(state),
      },
    });
    expect(newContext).toHaveBeenCalledWith({ userAgent: DEFAULT_USER_AGENT });
    expect(get).toHaveBeenCalledWith('https://www.olx.pl/oferty/', {
      maxRedirects: 0,
      timeout: 15_000,
    });
    expect(dispose).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();

    // Second call reuses the cached state without opening a new request context.
    await expect(tool.execute({ domain: 'olx.pl', category: '4' })).resolves.toMatchObject({
      success: true,
      data: { category: { id: '4', path: 'praca' } },
    });
    expect(newContext).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledOnce();
  });

  it.each([
    'https://outside.example/path',
    '//outside.example/path',
    'praca?param=1',
    '%2e%2e/praca',
  ])('rejects invalid category references before fetching (%s)', async category => {
    const { newContext } = mockRequest();
    const tool = new GetCategoryFiltersTool();
    await expect(tool.execute({ domain: 'olx.pl', category })).resolves.toMatchObject({
      success: false,
    });
    expect(newContext).not.toHaveBeenCalled();
  });

  it('rejects unsupported portals before fetching', async () => {
    const { newContext } = mockRequest();
    const tool = new GetCategoryFiltersTool();
    expect(tool.inputSchema.safeParse({ domain: 'olx.de', category: '1197' }).success).toBe(false);
    expect(newContext).not.toHaveBeenCalled();
  });

  it.each([
    ['olx.pt', 'https://www.olx.pt/ads/'],
    ['olx.pl', 'https://www.olx.pl/oferty/'],
    ['olx.bg', 'https://www.olx.bg/ads/'],
    ['olx.ro', 'https://www.olx.ro/oferte/'],
    ['olx.ua', 'https://www.olx.ua/uk/list/'],
  ] as const)(
    'fetches the canonical catalog URL for %s and isolates per-domain cache',
    async (domain, expectedUrl) => {
      const { get } = mockRequest();
      const tool = new GetCategoryFiltersTool();

      const result = await tool.execute({ domain, category: '1197' });
      expect(result).toMatchObject({ success: true, data: { domain, category: expectedCategory } });
      expect(get).toHaveBeenCalledWith(expectedUrl, { maxRedirects: 0, timeout: 15_000 });
    }
  );

  it('reports an unknown category and closes the request context', async () => {
    const { close } = mockRequest();
    const tool = new GetCategoryFiltersTool();
    await expect(tool.execute({ domain: 'olx.pl', category: '99999' })).resolves.toMatchObject({
      success: false,
      error: { message: expect.stringContaining('category not found') },
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    { html: '', status: 200, message: 'OLX category filter data is unavailable for olx.pl' },
    { html: '', status: 403, message: 'Could not load olx.pl category filters (HTTP 403)' },
  ])(
    'reports unavailable catalog data ($status) without caching the failure',
    async ({ html, status, message }) => {
      const { close, dispose } = mockRequest(html, status);
      const tool = new GetCategoryFiltersTool();
      await expect(tool.execute({ domain: 'olx.pl', category: '1197' })).resolves.toMatchObject({
        success: false,
        error: { message },
      });
      expect(dispose).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();

      // A subsequent request retries rather than reusing the failure.
      const retry = mockRequest();
      await expect(tool.execute({ domain: 'olx.pl', category: '1197' })).resolves.toMatchObject({
        success: true,
      });
      expect(retry.get).toHaveBeenCalledOnce();
    }
  );
});
