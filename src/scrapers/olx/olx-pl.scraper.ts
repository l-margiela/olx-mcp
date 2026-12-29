import { Browser } from 'playwright';
import { BaseOlxScraper } from './base-olx.scraper.js';

/**
 * OLX Poland. Category discovery, filtering, metadata extraction, and listing
 * lookup live in BaseOlxScraper; domain-specific differences are configured in
 * OLX_DOMAIN_CONFIGS.
 */
export class OLXPLScraper extends BaseOlxScraper {
  constructor(browser: Browser) {
    super('olx.pl', browser);
  }
}
