import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'playwright';

import type { ListingId } from '../../core/types.js';
import {
  createPlaywrightMocks,
  resetPlaywrightMocks,
  setupOLXScrapingMocks,
} from '../../../tests/mocks/playwright.mock.js';
import { assertIsSuccess } from '../../../tests/utils/test-helpers.js';
import { OLXPLScraper } from './olx-pl.scraper.js';
import { OLXPTScraper } from './olx-pt.scraper.js';
import { OlxScraperFactory } from './scraper.factory.js';

describe('OLX shipping', () => {
  const search = { domain: 'olx.pl', query: 'telefon' } as const;
  const detailUrl = 'https://www.olx.pl/anuncios/test-listing-IDXyz123.html';
  const detailId = 'Xyz123' as ListingId;
  let browser: ReturnType<typeof createPlaywrightMocks>['browser'];
  let mockPage: ReturnType<typeof setupOLXScrapingMocks>['mockPage'];

  beforeEach(() => {
    resetPlaywrightMocks();
    ({ browser } = createPlaywrightMocks());
    ({ mockPage } = setupOLXScrapingMocks());
  });

  const withScript = (textContent: string) => {
    const text = vi.fn().mockResolvedValue(`<script id="olx-init-config">${textContent}</script>`);
    mockPage.goto.mockResolvedValue({ text } as unknown as Response);
    return text;
  };

  const withState = (state: unknown) =>
    withScript(`window.__PRERENDERED_STATE__= ${JSON.stringify(JSON.stringify(state))};\n`);

  it('sends OLX Poland’s shipping filter alongside other search parameters', async () => {
    const result = await new OLXPLScraper(browser).scrape({
      ...search,
      shippingOnly: true,
      page: 2,
      minPrice: 100,
    });

    assertIsSuccess(result);
    const url = new URL(mockPage.goto.mock.calls[0]![0]);
    expect(url.searchParams.get('courier')).toBe('1');
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('search[filter_float_price:from]')).toBe('100');
  });

  it.each([undefined, false])('omits the filter for shippingOnly=%s', async shippingOnly => {
    const result = await new OLXPLScraper(browser).scrape({ ...search, shippingOnly });

    assertIsSuccess(result);
    expect(new URL(mockPage.goto.mock.calls[0]![0]).searchParams.has('courier')).toBe(false);
  });

  it('sends the shipping filter and reads contact.courier on non-PL domains', async () => {
    withState({
      listing: {
        listing: {
          ads: [
            {
              url: 'https://www.olx.pt/anuncios/iphone-13-pro-max-ID123.html',
              delivery: { rock: { active: false } },
              contact: { courier: true },
            },
            {
              url: 'https://www.olx.pt/anuncios/samsung-galaxy-s21-ID456.html',
              delivery: { rock: { active: false } },
              contact: { courier: false },
            },
          ],
        },
      },
    });
    const result = await new OLXPTScraper(browser).scrape({
      domain: 'olx.pt',
      query: 'iPhone',
      shippingOnly: true,
    });

    assertIsSuccess(result);
    expect(new URL(mockPage.goto.mock.calls[0]![0]).searchParams.get('courier')).toBe('1');
    expect(result.data.listings.map(({ id, hasShipping }) => [id, hasShipping])).toEqual([
      ['123', true],
      ['456', false],
    ]);
  });

  it.each(['olx.bg', 'olx.ro', 'olx.ua'] as const)(
    'extracts contact.courier shipping flag on %s',
    async domain => {
      const factory = new OlxScraperFactory(browser);
      withState({
        listing: {
          listing: {
            ads: [
              {
                url: `https://www.${domain}/anuncios/iphone-13-pro-max-ID123.html`,
                delivery: { rock: { active: false } },
                contact: { courier: true },
              },
            ],
          },
        },
      });
      const result = await factory.getScraper(domain).scrape({
        domain,
        query: 'iPhone',
        shippingOnly: true,
      });

      assertIsSuccess(result);
      expect(new URL(mockPage.goto.mock.calls[0]![0]).searchParams.get('courier')).toBe('1');
      expect(result.data.listings[0]?.hasShipping).toBe(true);
    }
  );

  it('matches each hydrated search card with its shipping flag from the original response', async () => {
    withState({
      listing: {
        listing: {
          ads: [
            {
              url: 'https://www.olx.pl/anuncios/samsung-galaxy-s21-ID456.html',
              delivery: { rock: { active: false, mode: 'NotEligible' } },
            },
            {
              url: 'https://www.olx.pl/anuncios/iphone-13-pro-max-ID123.html?source=search',
              delivery: { rock: { active: true, mode: 'BuyWithDelivery' } },
            },
          ],
        },
      },
    });

    const result = await new OLXPLScraper(browser).scrape(search);

    assertIsSuccess(result);
    expect(result.data.listings.map(({ id, hasShipping }) => [id, hasShipping])).toEqual([
      ['123', true],
      ['456', false],
    ]);
  });

  it.each([true, false])('reports %s from the listing detail page', async active => {
    withState({ ad: { ad: { url: detailUrl, delivery: { rock: { active } } } } });
    mockPage.url.mockReturnValue(`${detailUrl}?search_reason=search`);

    const result = await new OLXPLScraper(browser).getListingDetails(detailId, undefined, {
      includeImages: false,
      includeSellerInfo: false,
    });

    assertIsSuccess(result);
    expect(result.data.hasShipping).toBe(active);
  });

  it.each([
    '',
    'window.__PRERENDERED_STATE__= "invalid JSON";',
    `window.__PRERENDERED_STATE__= ${JSON.stringify(JSON.stringify({ ad: { ad: { url: detailUrl } } }))};`,
  ])('omits the field when the page cannot confirm it', async script => {
    withScript(script);
    mockPage.url.mockReturnValue(detailUrl);

    const result = await new OLXPLScraper(browser).getListingDetails(detailId);

    assertIsSuccess(result);
    expect(result.data).not.toHaveProperty('hasShipping');
  });
});
