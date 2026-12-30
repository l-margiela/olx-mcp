import { BaseTool } from '../base/base-tool.js';
import {
  SearchListingsArgsSchema,
  SearchListingsArgs,
} from '../../validation/schemas/listing.schema.js';
import { SearchResult, SearchFilters } from '../../core/types.js';
import { OlxScraperFactory } from '../../scrapers/olx/scraper.factory.js';

export class SearchListingsTool extends BaseTool<SearchListingsArgs, SearchResult> {
  readonly name = 'searchListings';
  override readonly title = 'Search OLX Listings';
  readonly description =
    'Search for listings on OLX domains (olx.pt, olx.pl, olx.bg, olx.ro, olx.ua) by query, category, location, price, shipping, photos, condition, seller type, radius, posting age, negotiability, promotion, or category attributes. Note: OLX pins promoted listings ahead of organic results even with sortBy — combine sortBy with excludePromoted: true for strict ordering.';
  readonly inputSchema = SearchListingsArgsSchema;

  constructor(private readonly scraperFactory: OlxScraperFactory) {
    super();
  }

  protected async executeImpl(
    args: SearchListingsArgs,
    signal?: AbortSignal
  ): Promise<SearchResult> {
    const scraper = this.scraperFactory.getScraper(args.domain);

    const filters: SearchFilters = {
      ...args,
      query: args.query,
      category: args.category as SearchFilters['category'],
      location: args.location as SearchFilters['location'],
    };

    const result = await scraper.scrape(filters, signal);

    if (!result.success) {
      throw result.error;
    }

    return result.data;
  }
}
