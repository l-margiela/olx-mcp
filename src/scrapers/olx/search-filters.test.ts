import { performance } from 'node:perf_hooks';
import { request, type APIRequestContext } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CategoryId, LocationId, OlxDomain } from '../../core/types.js';
import {
  createPlaywrightMocks,
  resetPlaywrightMocks,
  setupOLXScrapingMocks,
} from '../../../tests/mocks/playwright.mock.js';
import { assertIsError, assertIsSuccess } from '../../../tests/utils/test-helpers.js';
import { clearOlxCategoryStateCache, getCachedOlxCategoryState } from './category-filters.js';
import { getDomainConfig, isDomainSupported } from './domain-config.js';
import { OLXPLScraper } from './olx-pl.scraper.js';
import { OLXPTScraper } from './olx-pt.scraper.js';
import { OlxScraperFactory } from './scraper.factory.js';
import {
  applyOlxCategoryFilters,
  applyOlxSearchFilters,
  createOlxListingPredicate,
} from './search-filters.js';

const definitions = [
  {
    key: 'filter_enum_disksize_desktops',
    values: [{ value: '257gb-512gb' }, { value: '1tb-and-more' }],
  },
  { key: 'filter_enum_state', values: [{ value: 'used' }] },
  { key: 'filter_float_milage', values: [], numericType: 'integer' as const },
  { key: 'filter_bool_manager', values: [{ value: '1' }] },
];

describe('OLX Poland search filters', () => {
  it('encodes OLX search filters alongside other parameters', () => {
    const url = new URL('https://www.olx.pl/warszawa/q-komputer/?courier=1&page=2');

    applyOlxSearchFilters(url, {
      photosOnly: true,
      condition: 'refurbished',
      sellerType: 'business',
      distance: 30,
      postedWithin: 48,
      negotiableOnly: true,
      excludePromoted: true,
    });

    expect(Object.fromEntries(url.searchParams)).toEqual({
      courier: '1',
      page: '2',
      'search[photos]': '1',
      'search[filter_enum_state][0]': 'refurbished',
      'search[private_business]': 'business',
      'search[dist]': '30',
    });
  });

  it('encodes catalog options with their observed scalar, indexed, and range formats', () => {
    const url = new URL('https://www.olx.pl/oferty/');

    applyOlxCategoryFilters(
      url,
      {
        filter_enum_disksize_desktops: ['1tb-and-more', '257gb-512gb', '1tb-and-more'],
        filter_float_milage: ['10000', '50000'],
        filter_bool_manager: '1',
      },
      definitions
    );

    expect(Object.fromEntries(url.searchParams)).toEqual({
      'search[filter_enum_disksize_desktops][0]': '1tb-and-more',
      'search[filter_enum_disksize_desktops][1]': '257gb-512gb',
      'search[filter_float_milage:from]': '10000',
      'search[filter_float_milage:to]': '50000',
      'search[filter_bool_manager]': '1',
    });
  });

  it('allows one-sided ranges', () => {
    const url = new URL('https://www.olx.pl/oferty/');

    applyOlxCategoryFilters(url, { 'filter_float_milage:to': '50000' }, definitions);

    expect(Object.fromEntries(url.searchParams)).toEqual({
      'search[filter_float_milage:to]': '50000',
    });
  });

  it.each<Record<string, string | string[]>>([
    { page: '2' },
    { 'filter_enum_state][0]': 'used' },
    { filter_enum_make: 'kia' },
    { filter_enum_state: 'Używane' },
    { filter_enum_state: [] },
    { filter_bool_manager: 'true' },
    { filter_float_milage: ['100000', '50000'] },
    { filter_float_milage: ['10000.5', '50000'] },
    { 'filter_float_milage:from': '50', 'filter_float_milage:to': '10' },
    { 'filter_float_milage:to': ['10000', '50000'] },
    { filter_float_milage: '10', 'filter_float_milage:to': '20' },
  ])('rejects invalid attribute input %o', attributes => {
    const url = new URL('https://www.olx.pl/oferty/');

    expect(() => applyOlxCategoryFilters(url, attributes, definitions)).toThrow();
  });

  it('rejects conflicting condition filters', () => {
    const url = new URL('https://www.olx.pl/oferty/');
    applyOlxSearchFilters(url, { condition: 'new' });

    expect(() => applyOlxCategoryFilters(url, { filter_enum_state: 'used' }, definitions)).toThrow(
      'was supplied more than once'
    );
  });

  it('requires confirmed metadata for the active page-local filters', () => {
    const now = new Date('2026-12-29T11:00:00Z').getTime();
    const predicate = createOlxListingPredicate(
      { postedWithin: 2, negotiableOnly: true, excludePromoted: true },
      now
    )!;
    const matching = {
      createdAt: new Date('2026-12-29T09:00:00Z'),
      negotiable: true,
      isPromoted: false,
    };

    expect(predicate(matching)).toBe(true);
    expect(predicate({ ...matching, createdAt: new Date('2026-12-29T08:59:59Z') })).toBe(false);
    // Minor clock skew between local machine and OLX should not drop brand-new ads.
    expect(predicate({ ...matching, createdAt: new Date('2026-12-29T11:00:05Z') })).toBe(true);
    expect(predicate({ ...matching, createdAt: new Date('2026-12-29T11:05:01Z') })).toBe(false);
    expect(predicate({ ...matching, createdAt: undefined })).toBe(false);
    expect(predicate({ ...matching, negotiable: false })).toBe(false);
    expect(predicate({ ...matching, negotiable: undefined })).toBe(false);
    expect(predicate({ ...matching, isPromoted: true })).toBe(false);
    expect(predicate({ ...matching, isPromoted: undefined })).toBe(false);
  });

  it('does not require page metadata when only server filters are active', () => {
    expect(createOlxListingPredicate({ photosOnly: true, excludePromoted: false })).toBeUndefined();
  });
});

describe('OLX Poland filtered searches', () => {
  const search = { domain: 'olx.pl' } as const;
  const categoryPath = 'elektronika/komputery/komputery-stacjonarne';
  let mockPage: ReturnType<typeof setupOLXScrapingMocks>['mockPage'];
  let mockCatalogGet: ReturnType<typeof vi.fn>;
  let scraper: OLXPLScraper;

  const prerendered = (state: unknown) =>
    `<script id="olx-init-config">window.__PRERENDERED_STATE__= ${JSON.stringify(JSON.stringify(state))};\n</script>`;

  beforeEach(() => {
    resetPlaywrightMocks();
    clearOlxCategoryStateCache();
    const { browser } = createPlaywrightMocks();
    ({ mockPage } = setupOLXScrapingMocks());
    scraper = new OLXPLScraper(browser);

    const filter = (categoryId: number, value: string) => [
      {
        label: value,
        type: 'select',
        values: [{ label: value, value }],
        options: [{ categories: [categoryId] }],
      },
    ];
    const state = {
      categories: {
        list: {
          1197: { id: 1197, path: categoryPath, name: 'Komputery stacjonarne' },
          84: { id: 84, path: 'motoryzacja/samochody', name: 'Samochody' },
        },
      },
      listing: {
        filters: {
          data: {
            filter_enum_state: filter(1197, 'used'),
            filter_enum_disksize_desktops: filter(1197, '1tb-and-more'),
            filter_enum_condition: filter(84, 'damaged'),
          },
        },
      },
    };
    mockCatalogGet = vi.fn().mockResolvedValue({
      ok: () => true,
      text: () => Promise.resolve(prerendered(state)),
      dispose: vi.fn().mockResolvedValue(undefined),
    });
    vi.mocked(request.newContext).mockResolvedValue({
      get: mockCatalogGet,
      dispose: vi.fn().mockResolvedValue(undefined),
    } as unknown as APIRequestContext);
  });

  it.each(['1197', 'elektronika/komputery/komputery-stacjonarne'])(
    'combines a category, location, query, shipping, and verified attributes for %s',
    async category => {
      const result = await scraper.scrape({
        ...search,
        category: category as CategoryId,
        location: 'Warszawa' as LocationId,
        query: 'Mac mini',
        distance: 30,
        photosOnly: true,
        sellerType: 'private',
        condition: 'used',
        shippingOnly: true,
        page: 2,
        attributes: { filter_enum_disksize_desktops: '1tb-and-more' },
      });

      assertIsSuccess(result);
      const url = new URL(mockPage.goto.mock.calls[0]![0]);
      expect(url.pathname).toBe(`/${categoryPath}/warszawa/q-mac-mini/`);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        page: '2',
        courier: '1',
        'search[dist]': '30',
        'search[photos]': '1',
        'search[private_business]': 'private',
        'search[filter_enum_state][0]': 'used',
        'search[filter_enum_disksize_desktops][0]': '1tb-and-more',
      });
    }
  );

  it('uses the vehicle-specific condition filter where available', async () => {
    const result = await scraper.scrape({
      ...search,
      category: '84' as CategoryId,
      condition: 'damaged',
    });

    assertIsSuccess(result);
    const url = new URL(mockPage.goto.mock.calls[0]![0]);
    expect(url.pathname).toBe('/motoryzacja/samochody/');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      'search[filter_enum_condition][0]': 'damaged',
    });
  });

  it.each([
    [{ category: '12345678' }, 'Unknown or ambiguous olx.pl category'],
    [{ category: 'https://other.invalid' }, 'Use a olx.pl category ID or path'],
    [{ location: '/other.invalid' }, 'Use a valid olx.pl location name or slug'],
    [{ category: '84', condition: 'used' }, 'Category does not offer condition'],
    [
      { category: '1197', attributes: { filter_enum_disksize_desktops: 'invalid' } },
      'Use a value returned by getCategoryFilters',
    ],
  ])('does not navigate on invalid filter input %o', async (input, message) => {
    const result = await scraper.scrape({ ...search, ...input } as Parameters<
      OLXPLScraper['scrape']
    >[0]);

    assertIsError(result);
    expect(result.error.message).toContain(message);
    expect(mockPage.goto).not.toHaveBeenCalled();
  });

  it('filters the fetched page before limit and retains the OLX pagination', async () => {
    const html = prerendered({
      listing: {
        listing: {
          ads: [
            {
              url: 'https://www.olx.pl/anuncios/iphone-13-pro-max-ID123.html',
              isPromoted: true,
            },
            {
              url: 'https://www.olx.pl/anuncios/samsung-galaxy-s21-ID456.html',
              isPromoted: false,
            },
          ],
        },
      },
    });
    mockPage.goto.mockResolvedValue({ text: () => Promise.resolve(html) });
    const result = await scraper.scrape({
      ...search,
      query: 'telefon',
      excludePromoted: true,
      limit: 1,
    });

    assertIsSuccess(result);
    expect(result.data.listings.map(({ id }) => id)).toEqual(['456']);
    expect(result.data.totalCount).toBe(2);
    expect(result.data.hasNextPage).toBe(true);
  });

  it('trims surrounding whitespace from location and caches the category catalog across searches', async () => {
    const first = await scraper.scrape({
      ...search,
      category: '1197' as CategoryId,
      location: ' Warszawa ' as LocationId,
    });
    const second = await scraper.scrape({
      ...search,
      category: '84' as CategoryId,
      condition: 'damaged',
    });

    assertIsSuccess(first);
    assertIsSuccess(second);
    expect(new URL(mockPage.goto.mock.calls[0]![0]).pathname).toBe(`/${categoryPath}/warszawa/`);
    expect(mockCatalogGet).toHaveBeenCalledOnce();
  });

  it('returns an empty page when the local filters exclude every listing', async () => {
    const html = prerendered({
      listing: {
        listing: {
          ads: [
            {
              url: 'https://www.olx.pl/anuncios/iphone-13-pro-max-ID123.html',
              price: { regularPrice: { value: 800, negotiable: false } },
            },
            {
              url: 'https://www.olx.pl/anuncios/samsung-galaxy-s21-ID456.html',
              price: { regularPrice: { value: 600, negotiable: false } },
            },
          ],
        },
      },
    });
    mockPage.goto.mockResolvedValue({ text: () => Promise.resolve(html) });
    const result = await scraper.scrape({ ...search, query: 'telefon', negotiableOnly: true });

    assertIsSuccess(result);
    expect(result.data.listings).toEqual([]);
    expect(result.data.totalCount).toBe(2);
  });

  it('fails instead of returning [] when local filters are active but prerendered metadata is unavailable', async () => {
    const result = await scraper.scrape({ ...search, query: 'telefon', negotiableOnly: true });

    assertIsError(result);
    expect(result.error.message).toContain(
      'could not read page metadata required for local filters'
    );
  });

  it('builds /uk/<category>/<location>/q-<query>/ URLs on olx.ua', async () => {
    const { browser } = createPlaywrightMocks();
    ({ mockPage } = setupOLXScrapingMocks());
    const uaState = {
      categories: { list: { 37: { id: 37, path: 'elektronika', name: 'Електроніка' } } },
      listing: { filters: { data: {} } },
    };
    vi.mocked(request.newContext).mockResolvedValueOnce({
      get: vi.fn().mockResolvedValue({
        ok: () => true,
        text: () => Promise.resolve(prerendered(uaState)),
        dispose: vi.fn().mockResolvedValue(undefined),
      }),
      dispose: vi.fn().mockResolvedValue(undefined),
    } as unknown as APIRequestContext);
    const uaScraper = new OlxScraperFactory(browser).getScraper('olx.ua');
    const result = await uaScraper.scrape({
      domain: 'olx.ua',
      category: 'elektronika' as CategoryId,
      location: 'kiev' as LocationId,
      query: 'macbook',
      distance: 30,
      photosOnly: true,
      sellerType: 'private',
      shippingOnly: true,
    });

    assertIsSuccess(result);
    const url = new URL(mockPage.goto.mock.calls[0]![0]);
    expect(url.pathname).toBe('/uk/elektronika/kiev/q-macbook/');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      courier: '1',
      'search[dist]': '30',
      'search[photos]': '1',
      'search[private_business]': 'private',
    });
  });

  it('percent-encodes Unicode category paths on olx.pt', async () => {
    const { browser } = createPlaywrightMocks();
    ({ mockPage } = setupOLXScrapingMocks());
    const ptState = {
      categories: { list: { 30: { id: 30, path: 'animais/peixes/ciclídeo', name: 'Ciclídeo' } } },
      listing: { filters: { data: {} } },
    };
    vi.mocked(request.newContext).mockResolvedValueOnce({
      get: vi.fn().mockResolvedValue({
        ok: () => true,
        text: () => Promise.resolve(prerendered(ptState)),
        dispose: vi.fn().mockResolvedValue(undefined),
      }),
      dispose: vi.fn().mockResolvedValue(undefined),
    } as unknown as APIRequestContext);
    const ptScraper = new OLXPTScraper(browser);
    const result = await ptScraper.scrape({
      domain: 'olx.pt',
      category: '30' as CategoryId,
      query: 'aquario',
    });

    assertIsSuccess(result);
    const url = new URL(mockPage.goto.mock.calls[0]![0]);
    expect(url.pathname).toBe('/animais/peixes/cicl%C3%ADdeo/q-aquario/');
  });

  it.each([
    ['olx.pt', { location: 'Guarda', query: 'robô', distance: 50 }, '/guarda-guarda/q-robo/', '50'],
    [
      'olx.pt',
      { location: 'Lisboa', query: 'bicicleta', distance: 30 },
      '/lisboacity/q-bicicleta/',
      '30',
    ],
    ['olx.pt', { location: 'Lisboa', query: 'bicicleta' }, '/lisboa/q-bicicleta/', null],
    [
      'olx.pt',
      { location: 'Évora', query: 'bicicleta', distance: 30 },
      '/evora-evora/q-bicicleta/',
      '30',
    ],
    ['olx.pt', { location: 'Évora', query: 'bicicleta' }, '/evora/q-bicicleta/', null],
    ['olx.pt', { location: 'Castelo Branco', distance: 30 }, '/castelobranco-castelobranco/', '30'],
    ['olx.pt', { location: 'Castelo Branco' }, '/castelobranco/', null],
    ['olx.pt', { location: 'Vila Nova de Gaia', distance: 30 }, '/vilanovadegaia/', '30'],
    ['olx.pt', { location: 'Sintra', distance: 30 }, '/sintra-lisboa/', '30'],
    ['olx.pt', { location: 'Barreiro' }, '/barreiro-setubal/', null],
    ['olx.pt', { location: 'Bragança', distance: 30 }, '/braganzacity/', '30'],
    ['olx.pt', { location: 'Braganza' }, '/braganca/', null],
    ['olx.pt', { location: 'Braganza', distance: 30 }, '/braganzacity/', '30'],
    ['olx.pt', { location: 'Açores' }, '/acores-saomiguel/', null],
    ['olx.pt', { location: 'Açores', distance: 30 }, '/pontadelgadasaosebastiao/', '30'],
    ['olx.pt', { location: 'Madeira', distance: 30 }, '/funchal/', '30'],
    ['olx.pt', { location: 'vila-franca-de-xira' }, '/vilafrancadexira/', null],
    ['olx.pt', { location: 'E\u0301vora', distance: 30 }, '/evora-evora/', '30'],
    ['olx.pl', { location: 'Gorzów Wielkopolski' }, '/gorzow/', null],
    ['olx.pl', { location: 'Bielsko - Biała' }, '/bielsko-biala/', null],
    ['olx.pl', { location: 'Krako\u0301w' }, '/krakow/', null],
    ['olx.bg', { location: 'София', distance: 30 }, '/sofiya/', '30'],
    ['olx.bg', { location: 'Русе', distance: 30 }, '/ruse/', '30'],
    ['olx.bg', { location: 'Стара Загора' }, '/stara-zagora/', null],
    ['olx.bg', { location: 'Велико Търново' }, '/veliko-tarnovo/', null],
    ['olx.ro', { location: 'Braşov' }, '/brasov/', null],
    ['olx.ro', { location: 'Constanţa' }, '/constanta/', null],
    ['olx.ro', { location: 'Cluj - Napoca' }, '/cluj-napoca/', null],
    ['olx.ua', { location: 'Київ', distance: 30 }, '/uk/kiev/', '30'],
    ['olx.ua', { location: 'Киі\u0308в', distance: 30 }, '/uk/kiev/', '30'],
    ['olx.ua', { location: 'Вінниця' }, '/uk/vinnitsa/', null],
    ['olx.ua', { location: 'Vinnytsia' }, '/uk/vinnitsa/', null],
    ['olx.ua', { location: 'Полтава' }, '/uk/poltava/', null],
    ['olx.ua', { location: 'Запоріжжя' }, '/uk/zaporozhe/', null],
    ['olx.ua', { location: "Кам'янець-Подільський" }, '/uk/kamyanets-podilskyy/', null],
  ] as const)(
    'resolves %s location/distance slugs (%o -> %s)',
    async (domain, params, expectedPath, expectedDist) => {
      const { browser } = createPlaywrightMocks();
      ({ mockPage } = setupOLXScrapingMocks());
      const domainScraper = new OlxScraperFactory(browser).getScraper(domain);

      const result = await domainScraper.scrape({
        domain,
        ...(params as Record<string, unknown>),
      } as Parameters<OLXPLScraper['scrape']>[0]);

      assertIsSuccess(result);
      const url = new URL(mockPage.goto.mock.calls[0]![0]);
      expect(url.pathname).toBe(expectedPath);
      expect(url.searchParams.get('search[dist]')).toBe(expectedDist);
    }
  );

  it('rejects slash-qualified locations, invalid distances, and prototype keys on domain guards', async () => {
    const slashResult = await scraper.scrape({
      ...search,
      location: 'warszawa/mokotow' as LocationId,
    });
    assertIsError(slashResult);
    expect(slashResult.error.message).toContain('without "/"');
    expect(mockPage.goto).not.toHaveBeenCalled();

    const negDist = await scraper.scrape({
      ...search,
      location: 'warszawa' as LocationId,
      distance: -5,
    });
    assertIsError(negDist);
    expect(negDist.error.message).toContain('positive whole number');

    const ptConfig = getDomainConfig('olx.pt');
    expect(ptConfig.urlPatterns.searchPath('   ', 'bike')).toBe('/ads/q-bike/');
    expect(ptConfig.urlPatterns.searchPath('/evil.example', 'bike')).toBe('/evilexample/q-bike/');
    expect(ptConfig.urlPatterns.searchPath('///', 'bike')).toBe('/ads/q-bike/');

    // Empty-transliteration locations (apostrophe-only or Ukrainian soft sign) must be rejected.
    const apostropheLoc = await scraper.scrape({ ...search, location: 'ʼ' as LocationId });
    assertIsError(apostropheLoc);
    expect(apostropheLoc.error.message).toContain('Use a valid olx.pl location');

    const { browser: uaBrowser } = createPlaywrightMocks();
    const uaScraper = new OlxScraperFactory(uaBrowser).getScraper('olx.ua');
    const softSignLoc = await uaScraper.scrape({
      domain: 'olx.ua',
      location: 'ь' as LocationId,
    });
    assertIsError(softSignLoc);
    expect(softSignLoc.error.message).toContain('Use a valid olx.ua location');

    // Linear-time guard for direct searchPath() calls with huge slash/space runs.
    const t0 = performance.now();
    expect(ptConfig.urlPatterns.searchPath(`a${'/'.repeat(50_000)}b`, 'bike')).toBe('/ads/q-bike/');
    expect(ptConfig.urlPatterns.searchPath(`a${' '.repeat(50_000)}b`, 'bike')).toBe('/ads/q-bike/');
    expect(performance.now() - t0).toBeLessThan(200);

    expect(isDomainSupported('constructor')).toBe(false);
    expect(isDomainSupported('__proto__')).toBe(false);
    expect(() => getDomainConfig('constructor' as OlxDomain)).toThrow('Unsupported OLX domain');
  });

  it('fails fast on HTTP 404 search pages without waiting for cards even when distance is omitted', async () => {
    mockPage.goto.mockResolvedValueOnce({
      status: () => 404,
      text: () => Promise.resolve('<html>Not found</html>'),
    });

    const result = await scraper.scrape({
      ...search,
      location: '\r\nnonexistent-city\r\n' as LocationId,
    });

    assertIsError(result);
    expect(result.error.message).toContain('HTTP 404');
    expect(result.error.message).toContain('"nonexistent-city"');
    expect(result.error.message).not.toContain('\r');
    expect(result.error.message).not.toContain('\n');
    expect(mockPage.waitForSelector).not.toHaveBeenCalled();
  });

  it('fails with an actionable error instead of 0 results when OLX rejects region + distance', async () => {
    mockPage.$$eval.mockResolvedValueOnce([]);
    // OLX returns an SSR page whose __PRERENDERED_STATE__ omits listing.listing when
    // search[dist] is paired with a region-only location (e.g. mazowieckie on olx.pl).
    const errorHtml = prerendered({ categories: { list: {} } });
    mockPage.goto.mockResolvedValueOnce({
      status: () => 200,
      text: () => Promise.resolve(errorHtml),
    });

    const result = await scraper.scrape({
      ...search,
      location: '\r\nmazowieckie\r\n' as LocationId,
      query: 'rower',
      distance: 30,
    });

    assertIsError(result);
    expect(result.error.message).toContain('could not apply distance (30 km)');
    expect(result.error.message).toContain('"mazowieckie"');
    expect(result.error.message).not.toContain('\r');
    expect(result.error.message).toContain('city-level location slug');
  });

  it('does not falsely trigger region+distance error on HTTP 200 when __PRERENDERED_STATE__ is absent', async () => {
    mockPage.$$eval.mockResolvedValueOnce([]);
    mockPage.$eval.mockResolvedValueOnce(0);
    mockPage.goto.mockResolvedValueOnce({
      status: () => 200,
      text: () => Promise.resolve('<html><body>No state</body></html>'),
    });

    const result = await scraper.scrape({
      ...search,
      location: 'warszawa' as LocationId,
      query: 'zzzznonexistent',
      distance: 30,
    });

    assertIsSuccess(result);
    expect(result.data.listings).toEqual([]);
    expect(result.data.totalCount).toBe(0);
  });

  it('still returns empty results for a valid city + distance with 0 genuine matches', async () => {
    mockPage.$$eval.mockResolvedValueOnce([]);
    mockPage.$eval.mockResolvedValueOnce(0);
    const emptyValidHtml = prerendered({
      listing: { listing: { ads: [], totalElements: 0, params: { city_id: 17871, distance: 30 } } },
    });
    mockPage.goto.mockResolvedValueOnce({
      status: () => 200,
      text: () => Promise.resolve(emptyValidHtml),
    });

    const result = await scraper.scrape({
      ...search,
      location: 'warszawa' as LocationId,
      query: 'zzzznonexistent',
      distance: 30,
    });

    assertIsSuccess(result);
    expect(result.data.listings).toEqual([]);
    expect(result.data.totalCount).toBe(0);
  });

  it('aborts waiting on a shared category catalog fetch without breaking in-flight callers or cache-clear isolation', async () => {
    clearOlxCategoryStateCache();
    let resolveFirst: ((value: unknown) => void) | undefined;
    const firstFetch = new Promise<unknown>(resolve => (resolveFirst = resolve));

    const controller = new AbortController();
    const abortedCaller = getCachedOlxCategoryState('olx.pl', () => firstFetch, controller.signal);
    const healthyCaller = getCachedOlxCategoryState('olx.pl', () => firstFetch);

    controller.abort(new Error('client gone'));
    await expect(abortedCaller).rejects.toThrow(/client gone/);

    // Clearing cache mid-flight prevents the old request from overwriting a newer fetch.
    clearOlxCategoryStateCache('olx.pl');
    const freshResult = getCachedOlxCategoryState('olx.pl', async () => ({ fresh: true }));
    resolveFirst?.({ stale: true });

    await expect(healthyCaller).resolves.toEqual({ stale: true });
    await expect(freshResult).resolves.toEqual({ fresh: true });
    await expect(
      getCachedOlxCategoryState('olx.pl', async () => ({ unused: true }))
    ).resolves.toEqual({ fresh: true });
  });

  it('fails with Operation cancelled and closes the page once when aborted during detail extraction', async () => {
    // Prime the listing URL cache via a search so getListingDetails navigates directly.
    const searchRes = await scraper.scrape({ ...search, query: 'telefon' });
    assertIsSuccess(searchRes);
    const cachedId = searchRes.data.listings[0]!.id;
    const cachedUrl = searchRes.data.listings[0]!.url;

    mockPage.close.mockClear();
    const controller = new AbortController();
    mockPage.url.mockReturnValue(cachedUrl);
    mockPage.$eval.mockImplementation(async () => {
      controller.abort();
      throw new Error('Target page closed');
    });

    const result = await scraper.getListingDetails(cachedId, controller.signal, {
      includeImages: false,
      includeSellerInfo: false,
    });

    assertIsError(result);
    expect(result.error.message).toBe('Operation cancelled');
    expect(mockPage.close).toHaveBeenCalledTimes(1);
  });
});
