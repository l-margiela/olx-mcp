import { Browser } from 'playwright';
import { OlxDomain } from '../../core/types.js';
import { BaseOlxScraper } from './base-olx.scraper.js';
import { OLXPTScraper } from './olx-pt.scraper.js';
import { OLXPLScraper } from './olx-pl.scraper.js';
import { clearOlxCategoryStateCache } from './category-filters.js';

// Domains with no behaviour of their own beyond their config entry.
class GenericOlxScraper extends BaseOlxScraper {}

const SCRAPERS: Record<OlxDomain, (browser: Browser) => BaseOlxScraper> = {
  'olx.pt': browser => new OLXPTScraper(browser),
  'olx.pl': browser => new OLXPLScraper(browser),
  'olx.bg': browser => new GenericOlxScraper('olx.bg', browser),
  'olx.ro': browser => new GenericOlxScraper('olx.ro', browser),
  'olx.ua': browser => new GenericOlxScraper('olx.ua', browser),
};

export class OlxScraperFactory {
  private readonly scrapers = new Map<OlxDomain, BaseOlxScraper>();

  constructor(private readonly browser: Browser) {}

  /** Returns the cached scraper for `domain`, creating it on first use. */
  createScraper(domain: OlxDomain): BaseOlxScraper {
    const existingScraper = this.scrapers.get(domain);
    if (existingScraper) {
      return existingScraper;
    }

    // Untyped callers can pass anything, including inherited keys like "toString".
    if (!Object.hasOwn(SCRAPERS, domain)) {
      throw new Error(`Unsupported OLX domain: ${domain}`);
    }

    const scraper = SCRAPERS[domain](this.browser);
    this.scrapers.set(domain, scraper);
    return scraper;
  }

  getScraper(domain: OlxDomain): BaseOlxScraper {
    return this.createScraper(domain);
  }

  getAllScrapers(): Map<OlxDomain, BaseOlxScraper> {
    return new Map(this.scrapers);
  }

  clearCache(): void {
    this.scrapers.clear();
    clearOlxCategoryStateCache();
  }
}
