import { BaseTool } from '../base/base-tool.js';
import {
  GetListingDetailsArgsSchema,
  GetListingDetailsArgs,
} from '../../validation/schemas/listing.schema.js';
import { Listing, ListingId } from '../../core/types.js';
import { OlxScraperFactory } from '../../scrapers/olx/scraper.factory.js';

export class GetListingDetailsTool extends BaseTool<GetListingDetailsArgs, Listing> {
  readonly name = 'getListingDetails';
  override readonly title = 'Get OLX Listing Details';
  readonly description =
    'Get detailed information about a specific OLX listing from any supported domain (olx.pt, olx.pl, olx.bg, olx.ro, olx.ua) including description, seller info, images, shipping availability, structured price, attributes, and listing dates';
  readonly inputSchema = GetListingDetailsArgsSchema;

  constructor(private readonly scraperFactory: OlxScraperFactory) {
    super();
  }

  protected async executeImpl(args: GetListingDetailsArgs, signal?: AbortSignal): Promise<Listing> {
    const scraper = this.scraperFactory.getScraper(args.domain);
    const listingId = args.listingId as ListingId;

    // The scraper skips the corresponding DOM work entirely for disabled
    // parts, so nothing needs stripping here.
    const result = await scraper.getListingDetails(listingId, signal, {
      includeImages: args.includeImages,
      includeSellerInfo: args.includeSellerInfo,
    });

    if (!result.success) {
      throw result.error;
    }

    return result.data;
  }
}
