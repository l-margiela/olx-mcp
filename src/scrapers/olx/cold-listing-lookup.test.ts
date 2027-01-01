import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'playwright';
import {
  createPlaywrightMocks,
  resetPlaywrightMocks,
  setupOLXScrapingMocks,
} from '../../../tests/mocks/playwright.mock.js';
import { assertIsError, assertIsSuccess } from '../../../tests/utils/test-helpers.js';
import { OLX_DOMAINS, type ListingId, type OlxDomain } from '../../core/types.js';
import type { BaseOlxScraper } from './base-olx.scraper.js';
import { getDomainConfig } from './domain-config.js';
import { OlxScraperFactory } from './scraper.factory.js';

const PLACEHOLDER_URLS: Record<OlxDomain, string> = {
  'olx.pt': 'https://www.olx.pt/d/anuncio/x-IDXyz123.html',
  'olx.pl': 'https://www.olx.pl/d/oferta/x-IDXyz123.html',
  'olx.bg': 'https://www.olx.bg/d/ad/x-IDXyz123.html',
  'olx.ro': 'https://www.olx.ro/d/oferta/x-IDXyz123.html',
  'olx.ua': 'https://www.olx.ua/d/uk/obyavlenie/x-IDXyz123.html',
};

describe('getListingDetails without a prior search', () => {
  const listingId = 'Xyz123' as ListingId;
  const ptPlaceholder = PLACEHOLDER_URLS['olx.pt'];
  const ptSearch = 'https://www.olx.pt/ads/q-Xyz123/';
  // The listing the mocked id search resolves Xyz123 to.
  const ptSearchHit = 'https://www.olx.pt/anuncios/test-listing-IDXyz123.html';

  let factory: OlxScraperFactory;
  let mockPage: ReturnType<typeof setupOLXScrapingMocks>['mockPage'];
  let scraper: BaseOlxScraper;

  beforeEach(() => {
    resetPlaywrightMocks();
    factory = new OlxScraperFactory(createPlaywrightMocks().browser);
    ({ mockPage } = setupOLXScrapingMocks());
    scraper = factory.getScraper('olx.pt');
  });

  /** Serves `routes` by requested URL, landing on `url` when a route redirects; 200 otherwise. */
  const serve = (routes: Record<string, { status?: number; url?: string } | Error>) => {
    let current = 'about:blank';
    mockPage.url.mockImplementation(() => current);
    mockPage.goto.mockImplementation(async (requested: string) => {
      const route = routes[requested] ?? {};
      if (route instanceof Error) throw route;
      current = route.url ?? requested;
      return {
        status: () => route.status ?? 200,
        text: () => Promise.resolve(''),
      } as unknown as Response;
    });
  };

  const visited = () => mockPage.goto.mock.calls.map(([url]) => url);

  it.each(OLX_DOMAINS)('resolves and caches the canonical URL on %s', async domain => {
    const placeholder = PLACEHOLDER_URLS[domain];
    const canonical = placeholder.replace('/x-ID', '/some-bike-CID767-ID');
    serve({ [placeholder]: { url: canonical } });
    scraper = factory.getScraper(domain);

    const first = await scraper.getListingDetails(listingId);
    assertIsSuccess(first);
    expect(first.data).toMatchObject({ id: listingId, url: canonical });
    expect(visited()).toEqual([placeholder, canonical]);

    const second = await scraper.getListingDetails(listingId);
    assertIsSuccess(second);
    expect(visited()).toEqual([placeholder, canonical, canonical]);
  });

  it.each(OLX_DOMAINS)('keeps the %s detail prefix consistent with its path pattern', domain => {
    const { detailPathPrefix, detailPathPattern } = getDomainConfig(domain).urlPatterns;
    expect(`${detailPathPrefix}x-IDXyz123.html`.match(detailPathPattern)?.[1]).toBe('Xyz123');
  });

  const notFound = (status: number) =>
    `Listing with ID Xyz123 not found on olx.pt (HTTP ${status})`;
  const refused = (status: number) =>
    `olx.pt refused the request for listing Xyz123 (HTTP ${status})`;

  it.each([
    [404, notFound],
    [410, notFound],
    [403, refused],
    [429, refused],
  ])('fails at once on HTTP %i, without searching or retrying', async (status, message) => {
    serve({ [ptPlaceholder]: { status } });

    const result = await scraper.getListingDetails(listingId);
    assertIsError(result);
    expect(result.error.message).toContain(message(status));
    expect(visited()).toEqual([ptPlaceholder]);
  });

  it('reports a listing page that fails to load instead of an empty listing', async () => {
    const canonical = 'https://www.olx.pt/d/anuncio/bike-IDXyz123.html';
    serve({ [ptPlaceholder]: { url: canonical }, [canonical]: { status: 410 } });

    const result = await scraper.getListingDetails(listingId);
    assertIsError(result);
    expect(result.error.message).toContain(notFound(410));
    expect(visited()).toEqual([ptPlaceholder, canonical]);
  });

  it('retries a server error without searching', async () => {
    const canonical = 'https://www.olx.pt/d/anuncio/bike-IDXyz123.html';
    const routes: Parameters<typeof serve>[0] = { [ptPlaceholder]: { status: 502 } };
    serve(routes);

    const pending = scraper.getListingDetails(listingId);
    await vi.waitFor(() => expect(visited()).toEqual([ptPlaceholder]));
    routes[ptPlaceholder] = { url: canonical };

    const result = await pending;
    assertIsSuccess(result);
    expect(visited()).toEqual([ptPlaceholder, ptPlaceholder, canonical]);
  });

  it('reports a cancellation during the lookup', async () => {
    const controller = new AbortController();
    mockPage.goto.mockImplementation(async () => {
      controller.abort();
      throw new Error('Target page, context or browser has been closed');
    });

    const result = await scraper.getListingDetails(listingId, controller.signal);
    assertIsError(result);
    expect(result.error.message).toBe('Operation cancelled');
  });

  it.each([
    ['a failed navigation', new Error('net::ERR_CONNECTION_RESET')],
    [
      'a redirect to a partner site',
      { url: 'https://www.standvirtual.com/carros/anuncio/bmw-IDXyz123.html' },
    ],
    ['a redirect to another OLX domain', { url: 'https://www.olx.pl/d/oferta/x-IDXyz123.html' }],
    ['a redirect to another listing', { url: 'https://www.olx.pt/d/anuncio/bike-IDXyz1234.html' }],
    ['a redirect to a non-listing page', { url: 'https://www.olx.pt/ads/' }],
  ])('falls back to the id search after %s', async (_case, route) => {
    serve({ [ptPlaceholder]: route });

    const result = await scraper.getListingDetails(listingId);
    assertIsSuccess(result);
    expect(result.data.url).toBe(ptSearchHit);
    expect(visited()).toEqual([ptPlaceholder, ptSearch, ptSearchHit]);
  });

  it('never builds a detail URL from a non-alphanumeric id', async () => {
    serve({});

    const result = await scraper.getListingDetails('..-Xyz_123' as ListingId);
    assertIsError(result);
    expect(new Set(visited())).toEqual(new Set(['https://www.olx.pt/ads/q-..-Xyz_123/']));
  });
});
