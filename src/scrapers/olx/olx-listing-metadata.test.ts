import { performance } from 'node:perf_hooks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'playwright';
import type { ListingId } from '../../core/types.js';
import { ListingSchema } from '../../validation/schemas/listing.schema.js';
import {
  createPlaywrightMocks,
  resetPlaywrightMocks,
  setupOLXScrapingMocks,
} from '../../../tests/mocks/playwright.mock.js';
import { assertIsError, assertIsSuccess } from '../../../tests/utils/test-helpers.js';
import { OLXPLScraper } from './olx-pl.scraper.js';
import { OLXPTScraper } from './olx-pt.scraper.js';
import { extractListingPageMetadata } from './olx-listing-metadata.js';
import { parseOlxState } from './olx-state.js';
import { OlxScraperFactory } from './scraper.factory.js';

describe('OLX Poland listing metadata', () => {
  const search = { domain: 'olx.pl', query: 'telefon' } as const;
  const detailUrl = 'https://www.olx.pl/anuncios/test-listing-IDXyz123.html';
  const listingId = 'Xyz123' as ListingId;
  const createdTime = '2026-12-01T10:00:00+01:00';
  const lastRefreshTime = '2026-12-02T10:00:00+01:00';
  const validToTime = '2026-12-31T10:00:00+01:00';
  const memberSince = '2021-08-03T11:00:00+02:00';
  const lastSeen = '2026-12-02T15:00:00+01:00';
  let scraper: OLXPLScraper;
  let mockPage: ReturnType<typeof setupOLXScrapingMocks>['mockPage'];

  beforeEach(() => {
    resetPlaywrightMocks();
    scraper = new OLXPLScraper(createPlaywrightMocks().browser);
    ({ mockPage } = setupOLXScrapingMocks());
    mockPage.url.mockReturnValue(detailUrl);
  });

  const withState = (state: unknown) => {
    const literal = JSON.stringify(JSON.stringify(state));
    const text = vi
      .fn()
      .mockResolvedValue(
        `<script id="olx-init-config">window.__PRERENDERED_STATE__=${literal};</script>`
      );
    mockPage.goto.mockResolvedValue({ text } as unknown as Response);
    return text;
  };

  it('joins normalized data to matching search cards and preserves their display fields', async () => {
    const text = withState({
      listing: {
        listing: {
          ads: [
            {
              url: 'https://www.olx.pl/anuncios/samsung-galaxy-s21-ID456.html',
              price: { free: true },
              isBusiness: false,
              photos: [],
              user: { lastSeen: 'yesterday' },
              params: [{ key: 'condition', value: 'Nieuszkodzony', normalizedValue: 'notdamaged' }],
            },
            { url: 'invalid URL', isBusiness: true },
            {
              url: 'https://www.olx.pl/anuncios/iphone-13-pro-max-ID123.html?source=search',
              price: { regularPrice: { value: 800.5, currencyCode: 'PLN', negotiable: false } },
              delivery: { rock: { active: true } },
              payAndShip: {
                sellerPaidDeliveryEnabled: false,
                deliveryPrice: { baseAmount: { currency: 'PLN', cents: 999 } },
              },
              createdTime,
              lastRefreshTime,
              validToTime,
              isBusiness: true,
              isPromoted: false,
              photos: ['https://example.com/image.jpg'],
              user: { memberSince, lastSeen },
              params: [
                { key: 'state', name: 'Stan', value: 'Używane', normalizedValue: 'used' },
                {
                  key: 'equipment',
                  name: 'Wyposażenie',
                  value: 'Ekran 16"; ładowarka',
                  normalizedValue: ['screen', 'charger'],
                },
              ],
            },
          ],
        },
      },
    });

    const result = await scraper.scrape(search);
    assertIsSuccess(result);
    expect(text).toHaveBeenCalledTimes(1);
    const [first, second] = result.data.listings;
    expect(ListingSchema.parse(first)).toMatchObject({
      id: '123',
      title: 'iPhone 13 Pro Max',
      price: '800€',
      priceValue: 800.5,
      currency: 'PLN',
      negotiable: false,
      condition: 'used',
      hasShipping: true,
      sellerPaidDelivery: false,
      shippingBasePrice: 9.99,
      shippingCurrency: 'PLN',
      createdAt: new Date(createdTime),
      refreshedAt: new Date(lastRefreshTime),
      expiresAt: new Date(validToTime),
      isBusiness: true,
      isPromoted: false,
      photoCount: 1,
      sellerMemberSince: new Date(memberSince),
      sellerLastSeen: new Date(lastSeen),
      // No "state" entry: it would repeat `condition`.
      attributes: [
        {
          key: 'equipment',
          label: 'Wyposażenie',
          value: ['screen', 'charger'],
          valueLabel: 'Ekran 16"; ładowarka',
        },
      ],
    });
    expect(second).toMatchObject({
      id: '456',
      priceValue: 0,
      isBusiness: false,
      photoCount: 0,
      condition: 'notdamaged',
    });
    expect(second).not.toHaveProperty('attributes');
    expect(second).not.toHaveProperty('sellerLastSeen');
    expect(second).not.toHaveProperty('currency');
  });

  it('takes the image from page state for cards whose own image has not loaded', async () => {
    const cards = ['a', 'b', 'c', 'd'].map(name => ({
      title: `Card ${name}`,
      price: '',
      location: '',
      imageUrl: '',
      relativeUrl: `/d/oferta/${name}-IDimg${name}.html?keep=1&search_reason=search%7Corganic`,
    }));
    cards[0]!.imageUrl = 'https://cdn.example.com/own/image;s=216x152;q=50';
    cards[2]!.relativeUrl = 'https://partner.example.com/c?sig=a%20b~c&flag';
    mockPage.$$eval.mockResolvedValueOnce(cards);
    const photos: Record<string, unknown> = {
      a: ['https://cdn.example.com:443/state/image;s=1020x765'],
      b: ['https://cdn.example.com:443/state/image;s=1020x765', 'https://cdn.example.com/2'],
      c: [],
      d: ['/app/static/media/no_thumbnail.123.svg'],
    };
    withState({
      listing: {
        listing: {
          ads: Object.entries(photos).map(([name, value]) => ({
            url: `https://www.olx.pl/d/oferta/${name}-IDimg${name}.html`,
            photos: value,
          })),
        },
      },
    });

    const result = await scraper.scrape(search);
    assertIsSuccess(result);
    expect(result.data.listings.map(({ imageUrl }) => imageUrl)).toEqual([
      'https://cdn.example.com/own/image;s=216x152;q=50',
      'https://cdn.example.com/state/image;s=216x152;q=50',
      undefined,
      undefined,
    ]);
    expect(result.data.listings[1]!.url).toBe('https://www.olx.pl/d/oferta/b-IDimgb.html?keep=1');
    expect(result.data.listings[2]!.url).toBe('https://partner.example.com/c?sig=a%20b~c&flag');
  });

  it('keeps known fields when a second result for the same URL is partial', async () => {
    const url = 'https://www.olx.pl/anuncios/iphone-13-pro-max-ID123.html';
    withState({
      listing: {
        listing: {
          ads: [
            {
              url,
              delivery: { rock: { active: true } },
              price: { regularPrice: { value: 800, negotiable: true } },
            },
            {
              url: `${url}?reason=promoted`,
              price: { regularPrice: { negotiable: false } },
            },
          ],
        },
      },
    });

    const result = await scraper.scrape(search);
    assertIsSuccess(result);
    expect(result.data.listings[0]).toMatchObject({
      hasShipping: true,
      priceValue: 800,
      negotiable: false,
    });
  });

  it('joins partner cards by external URL and fetches their details from the canonical OLX URL', async () => {
    const url = 'https://www.olx.pl/d/oferta/skoda-CID5-ID1dyeau.html';
    const externalPath = '/osobowe/oferta/skoda-ID6IloAr.html';
    const externalUrl = `https://www.otomoto.pl${externalPath}`;
    mockPage.$$eval.mockResolvedValueOnce([
      { title: 'OTOMOTO card', relativeUrl: `${externalUrl}?reason=search` },
      { title: 'OLX card', relativeUrl: url },
      { title: 'Other card', relativeUrl: `https://other.invalid${externalPath}` },
    ]);
    withState({
      listing: {
        listing: {
          ads: [
            {
              url: `${url}?source=listing`,
              externalUrl,
              isBusiness: true,
              createdTime,
              price: { regularPrice: { value: 100000, currencyCode: 'PLN' } },
              params: [{ key: 'condition', value: 'Nieuszkodzony', normalizedValue: 'notdamaged' }],
            },
          ],
        },
      },
    });

    const result = await scraper.scrape(search);

    assertIsSuccess(result);
    const [externalCard, canonicalCard, otherCard] = result.data.listings;
    for (const card of [externalCard, canonicalCard]) {
      expect(card).toMatchObject({
        priceValue: 100000,
        currency: 'PLN',
        isBusiness: true,
        createdAt: new Date(createdTime),
        condition: 'notdamaged',
      });
    }
    expect(otherCard).not.toHaveProperty('priceValue');
    expect(mockPage.goto).toHaveBeenCalledTimes(1);
    expect(externalCard).toMatchObject({ id: '6IloAr', url: `${externalUrl}?reason=search` });

    withState({ ad: { ad: { url, itemCondition: 'Uszkodzone' } } });
    mockPage.url.mockReturnValue(`${url}?source=details`);

    const details = await scraper.getListingDetails(externalCard!.id);
    assertIsSuccess(details);
    expect(mockPage.goto.mock.calls.at(-1)?.[0]).toBe(url);
    expect(details.data).toMatchObject({ id: externalCard!.id, condition: 'damaged', url });
    expect(details.data).not.toHaveProperty('canonical');
  });

  it.each([
    'https://www.olx.pl/d/oferta/skoda-CID5-IDdifferent.html',
    'https://www.olx.pl/d/oferta/skoda-CID5-ID1dyeau.html/another-page',
    'https://other.invalid/d/oferta/skoda-CID5-ID1dyeau.html',
  ])('rejects a partner detail page that resolves to %s', async redirectedUrl => {
    const url = 'https://www.olx.pl/d/oferta/skoda-CID5-ID1dyeau.html';
    const externalUrl = 'https://www.otomoto.pl/osobowe/oferta/skoda-ID6IloAr.html';
    mockPage.$$eval.mockResolvedValueOnce([{ title: 'OTOMOTO card', relativeUrl: externalUrl }]);
    withState({ listing: { listing: { ads: [{ url, externalUrl }] } } });

    const searchResult = await scraper.scrape(search);
    assertIsSuccess(searchResult);

    mockPage.url.mockReturnValue(redirectedUrl);
    const result = await scraper.getListingDetails(searchResult.data.listings[0]!.id);
    assertIsError(result);
    expect(result.error.message).toBe('Could not verify the OLX listing for ID 6IloAr');
    expect(mockPage.goto.mock.calls.at(-1)?.[0]).toBe(url);
  });

  it('does not navigate to a partner URL without a trusted canonical match', async () => {
    const externalUrl = 'https://www.otomoto.pl/osobowe/oferta/skoda-ID6IloAr.html';
    mockPage.$$eval.mockResolvedValue([{ title: 'OTOMOTO card', relativeUrl: externalUrl }]);
    withState({
      listing: {
        listing: {
          ads: [{ url: 'https://other.invalid/d/oferta/skoda-CID5-ID1dyeau.html', externalUrl }],
        },
      },
    });

    const searchResult = await scraper.scrape(search);
    assertIsSuccess(searchResult);

    mockPage.$$eval.mockResolvedValue(externalUrl);
    const result = await scraper.getListingDetails(searchResult.data.listings[0]!.id);
    assertIsError(result);
    expect(result.error.message).toContain('Listing with ID 6IloAr not found');
    const detailAttempts = mockPage.goto.mock.calls.slice(1).map(([url]) => url);
    expect(new Set(detailAttempts)).toEqual(
      new Set([
        'https://www.olx.pl/d/oferta/x-ID6IloAr.html',
        'https://www.olx.pl/oferty/q-6IloAr/',
      ])
    );
  });

  it.each([true, false])('respects includeSellerInfo=%s on details', async includeSellerInfo => {
    withState({
      ad: {
        ad: {
          url: detailUrl,
          itemCondition: 'Uszkodzone',
          photos: ['https://example.com/gallery1.jpg'],
          user: { created: memberSince, lastSeen },
          params: [{ key: 'unsupported', value: { opaque: true } }],
        },
      },
    });
    mockPage.url.mockReturnValue(`${detailUrl}?reason=search`);

    const result = await scraper.getListingDetails(listingId, undefined, {
      includeImages: false,
      includeSellerInfo,
    });
    assertIsSuccess(result);
    expect(result.data).toMatchObject({ id: listingId, condition: 'damaged', photoCount: 1 });
    expect(result.data.images).toBeUndefined();
    expect(result.data).not.toHaveProperty('attributes');
    expect(result.data).not.toHaveProperty('shippingBasePrice');
    if (includeSellerInfo) {
      expect(result.data.sellerMemberSince).toEqual(new Date(memberSince));
      expect(result.data.sellerLastSeen).toEqual(new Date(lastSeen));
    } else {
      expect(result.data).not.toHaveProperty('sellerMemberSince');
      expect(result.data).not.toHaveProperty('sellerLastSeen');
    }
  });

  it('omits metadata when the ad in the detail state belongs to another listing', async () => {
    withState({
      ad: {
        ad: { url: 'https://www.olx.pl/another-ad', externalUrl: detailUrl, isBusiness: true },
      },
    });

    const result = await scraper.getListingDetails(listingId);
    assertIsSuccess(result);
    expect(result.data).not.toHaveProperty('isBusiness');
  });

  it('omits metadata when detail navigation lands on a different listing ID', async () => {
    const redirectUrl = 'https://www.olx.pl/anuncios/test-listing-IDXyz1234.html';
    withState({ ad: { ad: { url: redirectUrl, isBusiness: true } } });
    mockPage.url.mockReturnValue(redirectUrl);

    const result = await scraper.getListingDetails(listingId);
    assertIsSuccess(result);
    expect(result.data).not.toHaveProperty('isBusiness');
  });

  it('omits empty attribute arrays and maps Odnowione to refurbished', async () => {
    withState({
      ad: {
        ad: {
          url: detailUrl,
          itemCondition: 'Odnowione',
          params: [
            { key: 'empty_list', name: 'Empty', value: '', normalizedValue: [] },
            { key: 'valid', name: 'Valid', value: 'Yes', normalizedValue: 'yes' },
          ],
        },
      },
    });

    const result = await scraper.getListingDetails(listingId);
    assertIsSuccess(result);
    expect(result.data.condition).toBe('refurbished');
    expect(result.data.attributes).toEqual([
      { key: 'valid', label: 'Valid', value: 'yes', valueLabel: 'Yes' },
    ]);
  });

  it('reads detail metadata even when the prerendered state also contains an empty listing.ads array', async () => {
    withState({
      listing: { listing: { ads: [] } },
      ad: {
        ad: {
          url: detailUrl,
          isBusiness: true,
          delivery: { rock: { active: true } },
        },
      },
    });

    const result = await scraper.getListingDetails(listingId);
    assertIsSuccess(result);
    expect(result.data).toMatchObject({ isBusiness: true, hasShipping: true });
  });

  it('parses window.__PRERENDERED_STATE__ when preceded by another statement on the same line', async () => {
    const literal = JSON.stringify(
      JSON.stringify({ ad: { ad: { url: detailUrl, isBusiness: true } } })
    );
    mockPage.goto.mockResolvedValue({
      text: vi
        .fn()
        .mockResolvedValue(
          `<SCRIPT id="olx-init-config">window.__CONFIG__={};window.__PRERENDERED_STATE__=${literal};</SCRIPT>`
        ),
    } as unknown as Response);

    const result = await scraper.getListingDetails(listingId);
    assertIsSuccess(result);
    expect(result.data.isBusiness).toBe(true);
  });

  it('preserves per-slot isPromoted when the same listing appears both promoted and organic', async () => {
    const baseUrl = 'https://www.olx.pl/anuncios/iphone-13-pro-max-ID123.html';
    mockPage.$$eval.mockResolvedValueOnce([
      {
        title: 'iPhone 13 Pro Max',
        price: '800 zł',
        location: 'Warszawa',
        imageUrl: '',
        relativeUrl: '/anuncios/iphone-13-pro-max-ID123.html?search_reason=search%7Cpromoted',
      },
      {
        title: 'iPhone 13 Pro Max',
        price: '800 zł',
        location: 'Warszawa',
        imageUrl: '',
        relativeUrl: '/anuncios/iphone-13-pro-max-ID123.html?search_reason=search%7Corganic',
      },
    ]);
    withState({
      listing: {
        listing: {
          ads: [
            {
              url: baseUrl,
              searchReason: 'promoted',
              isPromoted: true,
              price: { regularPrice: { value: 800, currencyCode: 'PLN' } },
            },
            {
              url: baseUrl,
              searchReason: 'organic',
              isPromoted: false,
            },
          ],
        },
      },
    });

    const all = await scraper.scrape(search);
    assertIsSuccess(all);
    expect(
      all.data.listings.map(l => ({
        url: l.url,
        isPromoted: l.isPromoted,
        priceValue: l.priceValue,
      }))
    ).toEqual([
      { url: baseUrl, isPromoted: true, priceValue: 800 },
      { url: baseUrl, isPromoted: false, priceValue: 800 },
    ]);

    mockPage.$$eval.mockResolvedValueOnce([
      {
        title: 'iPhone 13 Pro Max',
        price: '800 zł',
        location: 'Warszawa',
        imageUrl: '',
        relativeUrl: '/anuncios/iphone-13-pro-max-ID123.html?search_reason=search%7Cpromoted',
      },
      {
        title: 'iPhone 13 Pro Max',
        price: '800 zł',
        location: 'Warszawa',
        imageUrl: '',
        relativeUrl: '/anuncios/iphone-13-pro-max-ID123.html?search_reason=search%7Corganic',
      },
    ]);
    const organicOnly = await scraper.scrape({ ...search, excludePromoted: true });
    assertIsSuccess(organicOnly);
    expect(organicOnly.data.listings).toHaveLength(1);
    expect(organicOnly.data.listings[0]).toMatchObject({
      url: baseUrl,
      isPromoted: false,
      priceValue: 800,
    });
  });

  it('extracts RON shipping prices, contact.courier and localized condition labels on olx.ro', async () => {
    const roScraper = new OlxScraperFactory(createPlaywrightMocks().browser).getScraper('olx.ro');
    ({ mockPage } = setupOLXScrapingMocks());
    withState({
      listing: {
        listing: {
          ads: [
            {
              url: 'https://www.olx.ro/anuncios/iphone-13-pro-max-ID123.html',
              price: { regularPrice: { value: 2500, currencyCode: 'RON', negotiable: true } },
              contact: { courier: true },
              payAndShip: {
                sellerPaidDeliveryEnabled: false,
                deliveryPrice: { baseAmount: { currency: 'RON', cents: 1349 } },
              },
              itemCondition: 'Nou',
            },
          ],
        },
      },
    });

    const result = await roScraper.scrape({ domain: 'olx.ro', query: 'iphone' });
    assertIsSuccess(result);
    expect(result.data.listings[0]).toMatchObject({
      hasShipping: true,
      priceValue: 2500,
      currency: 'RON',
      negotiable: true,
      condition: 'new',
      shippingBasePrice: 13.49,
      shippingCurrency: 'RON',
    });
  });

  it('joins Standvirtual partner cards on olx.pt and fetches canonical /d/anuncio/ details', async () => {
    const ptScraper = new OLXPTScraper(createPlaywrightMocks().browser);
    ({ mockPage } = setupOLXScrapingMocks());
    const canonicalUrl = 'https://www.olx.pt/d/anuncio/skoda-octavia-IDJBaJ1.html';
    const externalUrl = 'https://www.standvirtual.com/carros/anuncio/skoda-octavia-ID8Q0ZeD.html';
    mockPage.$$eval.mockResolvedValueOnce([{ title: 'Skoda Octavia', relativeUrl: externalUrl }]);
    withState({
      listing: {
        listing: {
          ads: [
            {
              url: canonicalUrl,
              externalUrl,
              isBusiness: true,
              price: { regularPrice: { value: 18990, currencyCode: 'EUR' } },
            },
          ],
        },
      },
    });

    const searchResult = await ptScraper.scrape({ domain: 'olx.pt', query: 'skoda' });
    assertIsSuccess(searchResult);
    expect(searchResult.data.listings[0]).toMatchObject({
      id: '8Q0ZeD',
      priceValue: 18990,
      currency: 'EUR',
      isBusiness: true,
    });

    withState({ ad: { ad: { url: canonicalUrl, itemCondition: 'Usado' } } });
    mockPage.url.mockReturnValue(canonicalUrl);
    const details = await ptScraper.getListingDetails(searchResult.data.listings[0]!.id);
    assertIsSuccess(details);
    expect(mockPage.goto.mock.calls.at(-1)?.[0]).toBe(canonicalUrl);
    expect(details.data).toMatchObject({ id: '8Q0ZeD', condition: 'used', url: canonicalUrl });
  });

  it('reads metadata when a cached card without an OLX ID redirects to its ad', async () => {
    mockPage.$$eval.mockResolvedValueOnce([
      { title: 'Promoted listing', relativeUrl: '/promoted/redirect?ad=123' },
    ]);

    const searchResult = await scraper.scrape(search);
    assertIsSuccess(searchResult);
    const [card] = searchResult.data.listings;
    expect(card?.id).toMatch(/^u/);

    withState({ ad: { ad: { url: detailUrl, delivery: { rock: { active: false } } } } });
    const result = await scraper.getListingDetails(card!.id);
    assertIsSuccess(result);
    expect(mockPage.goto.mock.calls.at(-1)?.[0]).toBe(card!.url);
    expect(result.data).toMatchObject({ id: card!.id, hasShipping: false });
  });

  it('rejects non-partner detail navigations that redirect off-origin', async () => {
    mockPage.url.mockReturnValue('https://other.invalid/d/oferta/phish-IDXyz123.html');

    const result = await scraper.getListingDetails(listingId);
    assertIsError(result);
    expect(result.error.message).toBe(`Could not verify the OLX listing for ID ${listingId}`);
  });

  it('ignores state served by another site that then moved on to the OLX listing', async () => {
    withState({ ad: { ad: { url: detailUrl, isBusiness: true } } });
    const served = await mockPage.goto('');
    mockPage.goto.mockResolvedValue({
      ...served,
      url: () => 'https://other.invalid/promo',
    } as unknown as Response);

    const result = await scraper.getListingDetails(listingId);
    assertIsSuccess(result);
    expect(result.data).not.toHaveProperty('isBusiness');
  });

  it('reads the fields again when the page moves while they are being read', async () => {
    withState({});
    const readTitles: string[] = [];
    let current = 'https://other.invalid/promo';
    mockPage.url.mockImplementation(() => current);
    const evaluate = mockPage.$eval.getMockImplementation()!;
    mockPage.$eval.mockImplementation(async (...args) => {
      if (args[0] !== scraper['domainConfig'].selectors.detail.title) return evaluate(...args);
      const title = current === detailUrl ? 'Real title' : 'Title from the other site';
      readTitles.push(title);
      current = detailUrl;
      return title;
    });
    let goIdle = () => {};
    mockPage.waitForLoadState.mockImplementation(
      () => new Promise<void>(resolve => (goIdle = resolve))
    );

    const pending = scraper.getListingDetails(listingId);
    setTimeout(() => goIdle(), 150);
    const result = await pending;
    assertIsSuccess(result);
    expect(readTitles[0]).toBe('Title from the other site');
    expect(result.data.title).toBe('Real title');
  });

  it('ignores same-origin externalUrl entries and non-HTTP card hrefs', async () => {
    const victimUrl = 'https://www.olx.pl/d/oferta/victim-CID5-IDvictim1.html';
    const attackerUrl = 'https://www.olx.pl/d/oferta/attacker-CID5-IDattack1.html';
    mockPage.$$eval.mockResolvedValueOnce([
      { title: 'Victim card', relativeUrl: victimUrl },
      { title: 'Script card', relativeUrl: 'javascript:alert(1)' },
    ]);
    withState({
      listing: {
        listing: {
          ads: [
            {
              url: attackerUrl,
              externalUrl: victimUrl,
              isBusiness: true,
            },
          ],
        },
      },
    });

    const searchResult = await scraper.scrape(search);
    assertIsSuccess(searchResult);
    expect(searchResult.data.listings).toHaveLength(1);
    expect(searchResult.data.listings[0]).not.toHaveProperty('isBusiness');

    mockPage.url.mockReturnValue(victimUrl);
    const details = await scraper.getListingDetails(searchResult.data.listings[0]!.id);
    assertIsSuccess(details);
    expect(mockPage.goto.mock.calls.at(-1)?.[0]).toBe(victimUrl);
  });

  it('handles malformed HTML and long ID-like hrefs linearly without catastrophic backtracking', () => {
    const start = Date.now();
    expect(parseOlxState('<script '.repeat(5000))).toBeUndefined();
    expect(parseOlxState('<script id="olx-init-config">'.repeat(5000))).toBeUndefined();
    // Took 2 s at this size when the tag regex backtracked over every repeated id.
    expect(parseOlxState(`<script${' id="olx-init-config"'.repeat(8000)}`)).toBeUndefined();
    const id = (scraper as unknown as { extractListingId(url: string): string }).extractListingId(
      `${'IDa'.repeat(15000)}x`
    );
    expect(id).toMatch(/^u/);
    expect(Date.now() - start).toBeLessThan(200);
  });

  it('reads the state literal wherever it ends, and only when it is complete', () => {
    const value = { text: 'say "hi" \\ </b>\n' };
    const literal = JSON.stringify(JSON.stringify(value));
    const parse = (script: string) =>
      parseOlxState(`<script id="olx-init-config">${script}</script>`);
    const assign = `window.__PRERENDERED_STATE__ = ${literal}`;

    for (const script of [
      `\n${assign};\n`,
      `\r\n${assign};\r\nwindow.x = "1";\r\n`,
      `${assign}\nwindow.x = "1"`,
      `var a = "1";${assign};window.x = "1";`,
      `${assign}; // "quoted"`,
      `window.__PRERENDERED_STATE__ = "bad" + x;\n${assign};`,
    ]) {
      expect(parse(script), script).toEqual(value);
    }
    for (const script of [
      '',
      `${assign} window.x = "1";`,
      `\n${assign.slice(0, -1)};\n`,
      'window.__PRERENDERED_STATE__ = "{\\"a\\":";',
      'window.__PRERENDERED_STATE__ = "";',
      'window.__PRERENDERED_STATE__ = {"a":1};',
    ]) {
      expect(parse(script), script).toBeUndefined();
    }
  });

  it('parses a state too large for the regex backtracking stack', () => {
    const serialized = JSON.stringify({ pad: 'a'.repeat(16_000_000) });
    const state = parseOlxState(
      `<script id="olx-init-config">\nwindow.__PRERENDERED_STATE__= ${JSON.stringify(serialized)};\n</script>`
    ) as { pad: string };
    expect(state.pad).toHaveLength(16_000_000);
  });

  it('caps scraped attribute count and string lengths', async () => {
    const huge = 'x'.repeat(1000);
    withState({
      ad: {
        ad: {
          url: detailUrl,
          params: Array.from({ length: 60 }, (_, i) => ({
            key: `attr_${i}`,
            name: huge,
            value: huge,
            normalizedValue: huge,
          })),
        },
      },
    });

    const result = await scraper.getListingDetails(listingId);
    assertIsSuccess(result);
    expect(result.data.attributes).toHaveLength(50);
    expect(result.data.attributes?.[0]?.value).toHaveLength(500);
    expect(result.data.attributes?.[0]?.label).toHaveLength(500);
    expect(result.data.attributes?.[0]?.valueLabel).toHaveLength(500);
  });

  it.each(['__proto__', 'constructor', 'toString', 'CONSTRUCTOR'])(
    'ignores Object.prototype keys in itemCondition (%s)',
    async prototypeKey => {
      withState({
        ad: {
          ad: {
            url: detailUrl,
            itemCondition: prototypeKey,
          },
        },
      });

      const result = await scraper.getListingDetails(listingId);
      assertIsSuccess(result);
      expect(result.data).not.toHaveProperty('condition');
      expect(() => ListingSchema.parse(result.data)).not.toThrow();
    }
  );

  it('strips location-date bump suffixes, drops no_thumbnail relative image paths, and falls back to prerendered detail location', async () => {
    const { browser } = createPlaywrightMocks();
    ({ mockPage } = setupOLXScrapingMocks());
    mockPage.$$eval.mockResolvedValueOnce([
      {
        title: 'Bicicleta PT',
        price: '120 €',
        location: 'Alhadas - Para o topo a 29 de dezembro de 2026',
        imageUrl: '/app/static/media/no_thumbnail.15f456ec5.svg',
        relativeUrl: '/d/anuncio/bicicleta-IDabc1.html',
      },
      {
        title: 'Bicicleta RO',
        price: '500 lei',
        location: 'Targu-Mures - Reactualizat la 27 decembrie 2026',
        imageUrl: 'https://ireland.apollo.olxcdn.com/v1/files/real-photo/image',
        relativeUrl: '/d/anuncio/bicicleta-IDabc2.html',
      },
    ]);
    const ptScraper = new OLXPTScraper(browser);
    const searchRes = await ptScraper.scrape({ domain: 'olx.pt', query: 'bicicleta' });
    assertIsSuccess(searchRes);

    expect(searchRes.data.listings[0]).toMatchObject({
      title: 'Bicicleta PT',
      location: 'Alhadas',
    });
    expect(searchRes.data.listings[0]).not.toHaveProperty('imageUrl');
    expect(searchRes.data.listings[1]).toMatchObject({
      title: 'Bicicleta RO',
      location: 'Targu-Mures',
      imageUrl: 'https://ireland.apollo.olxcdn.com/v1/files/real-photo/image',
    });

    // When DOM map-aside-section yields "" (unhydrated "Localização" heading only),
    // detail scraping falls back cleanly to ad.location.pathName from prerendered state.
    const detailPtUrl = 'https://www.olx.pt/d/anuncio/bicicleta-IDabc1.html';
    mockPage.url.mockReturnValue(detailPtUrl);
    mockPage.$eval.mockImplementation(async (selector: string) => {
      if (selector === '[data-testid="map-aside-section"]') return '';
      if (selector === '[data-testid="offer_title"]') return 'Bicicleta PT';
      if (selector === '[data-testid="ad-price-container"]') return '120 €';
      if (selector === '[data-testid="ad_description"]') return 'Em bom estado';
      return '';
    });
    withState({
      ad: {
        ad: {
          url: detailPtUrl,
          location: { pathName: 'Coimbra, Alhadas', cityName: 'Alhadas' },
        },
      },
    });

    const details = await ptScraper.getListingDetails('abc1' as ListingId, undefined, {
      includeImages: false,
      includeSellerInfo: false,
    });
    assertIsSuccess(details);
    expect(details.data.location).toBe('Coimbra, Alhadas');
    expect(details.data.description).toBe('Em bom estado');
    expect(details.data).not.toHaveProperty('imageUrl');
    expect(details.data).not.toHaveProperty('images');
    expect(details.data).not.toHaveProperty('seller');
  });

  it('handles null prerendered state safely, omits hasSearchListingState in detail mode, and supports cityName/regionName fallbacks', () => {
    const nullStateHtml = `<script id="olx-init-config">window.__PRERENDERED_STATE__= ${JSON.stringify('null')};</script>`;
    const nullRes = extractListingPageMetadata(nullStateHtml, 'olx.pt', true, 'search');
    expect(nullRes.metadataByUrl.size).toBe(0);
    expect(nullRes.hasSearchListingState).toBeUndefined();

    const arrayStateHtml = `<script id="olx-init-config">window.__PRERENDERED_STATE__= ${JSON.stringify('[]')};</script>`;
    const arrayRes = extractListingPageMetadata(arrayStateHtml, 'olx.pt', true, 'search');
    expect(arrayRes.hasSearchListingState).toBeUndefined();

    const detailHtml = `<script id="olx-init-config">window.__PRERENDERED_STATE__= ${JSON.stringify(
      JSON.stringify({
        ad: {
          ad: {
            url: 'https://www.olx.pt/d/anuncio/item-ID1.html',
            location: { cityName: '   Guarda   ' },
          },
        },
        listing: { listing: { ads: [] } },
      })
    )};</script>`;
    const detailRes = extractListingPageMetadata(detailHtml, 'olx.pt', true, 'detail');
    expect(detailRes.hasSearchListingState).toBeUndefined();
    expect(
      detailRes.metadataByUrl.get('https://www.olx.pt/d/anuncio/item-ID1.html')?.location
    ).toBe('Guarda');

    const regionHtml = `<script id="olx-init-config">window.__PRERENDERED_STATE__= ${JSON.stringify(
      JSON.stringify({
        listing: {
          listing: {
            ads: [
              {
                url: 'https://www.olx.pt/d/anuncio/item-ID2.html',
                location: { regionName: 'A'.repeat(250) },
              },
            ],
          },
        },
      })
    )};</script>`;
    const regionRes = extractListingPageMetadata(regionHtml, 'olx.pt', true, 'search');
    expect(regionRes.hasSearchListingState).toBe(true);
    expect(
      regionRes.metadataByUrl.get('https://www.olx.pt/d/anuncio/item-ID2.html')?.location
    ).toHaveLength(200);
  });

  it('preserves multi-part place names without dates, strips NBSP/en-dash dates, falls back on date-only cards, and drops credentialed image URLs', async () => {
    const { browser } = createPlaywrightMocks();
    ({ mockPage } = setupOLXScrapingMocks());
    mockPage.$$eval.mockResolvedValueOnce([
      {
        title: 'Place with dash',
        price: '100 €',
        location: 'Caldas da Rainha - Santo Onofre',
        imageUrl: 'https://user:pass@cdn.olx.pt/photo.jpg',
        relativeUrl: '/d/anuncio/place-ID11.html',
      },
      {
        title: 'Place containing azi substring',
        price: '110 €',
        location: 'Kraków - Kazimierz',
        imageUrl: '',
        relativeUrl: '/d/anuncio/kazimierz-ID14.html',
      },
      {
        title: 'RO place containing azi substring',
        price: '115 €',
        location: 'București - Bazilescu',
        imageUrl: '',
        relativeUrl: '/d/anuncio/bazilescu-ID15.html',
      },
      {
        title: 'Adversarial ReDoS location',
        price: '118 €',
        location: `a -${' '.repeat(20_000)}x`,
        imageUrl: '',
        relativeUrl: '/d/anuncio/redos-ID16.html',
      },
      {
        title: 'En-dash NBSP date',
        price: '120 €',
        location: 'Paranhos\u00A0–\u00A0Hoje às 00:13',
        imageUrl: 'https://www.olx.pt/app/static/media/no_thumbnail.15f456ec5.svg',
        relativeUrl: '/d/anuncio/date-ID12.html',
      },
      {
        title: 'Date only',
        price: '',
        location: ' - Hoje às 00:13',
        imageUrl: 'data:image/gif;base64,R0lGOD',
        relativeUrl: '/d/anuncio/onlydate-ID13.html',
      },
    ]);
    mockPage.goto.mockResolvedValueOnce({
      status: () => 200,
      text: () =>
        Promise.resolve(
          `<script id="olx-init-config">window.__PRERENDERED_STATE__= ${JSON.stringify(
            JSON.stringify({
              listing: {
                listing: {
                  ads: [
                    {
                      url: 'https://www.olx.pt/d/anuncio/onlydate-ID13.html',
                      location: { pathName: 'Lisboa, Arroios' },
                    },
                  ],
                },
              },
            })
          )};</script>`
        ),
    });

    const ptScraper = new OLXPTScraper(browser);
    const start = performance.now();
    const res = await ptScraper.scrape({ domain: 'olx.pt', query: 'bicicleta' });
    expect(performance.now() - start).toBeLessThan(1000);
    assertIsSuccess(res);

    expect(res.data.listings[0]).toMatchObject({ location: 'Caldas da Rainha - Santo Onofre' });
    expect(res.data.listings[0]).not.toHaveProperty('imageUrl');

    expect(res.data.listings[1]).toMatchObject({ location: 'Kraków - Kazimierz' });
    expect(res.data.listings[2]).toMatchObject({ location: 'București - Bazilescu' });
    expect(res.data.listings[3]?.location?.length).toBeLessThanOrEqual(200);

    expect(res.data.listings[4]).toMatchObject({ location: 'Paranhos' });
    expect(res.data.listings[4]).not.toHaveProperty('imageUrl');

    expect(res.data.listings[5]).toMatchObject({ location: 'Lisboa, Arroios' });
    expect(res.data.listings[5]).not.toHaveProperty('imageUrl');
  });
});
