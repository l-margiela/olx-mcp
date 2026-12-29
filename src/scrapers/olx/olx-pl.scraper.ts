import { Browser, Page, Response } from 'playwright';
import { ListingDetailsOptions, SearchFilters } from '../../core/types.js';
import { NonRetryableError } from '../base/scraper.interface.js';
import { BaseOlxScraper, type ListingMetadataMatch } from './base-olx.scraper.js';
import {
  categoryFiltersFromState,
  fetchOlxCategoryState,
  isOlxCategoryReference,
  resolveOlxCategory,
} from './category-filters.js';
import { extractListingMetadataByUrl } from './olx-pl-listing-metadata.js';
import {
  applyOlxCategoryFilters,
  applyOlxSearchFilters,
  createOlxListingPredicate,
} from './search-filters.js';

const LOCATION_PATH = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*(?:\/[\p{L}\p{N}][\p{L}\p{N} ._-]*)*$/u;

export class OLXPLScraper extends BaseOlxScraper {
  constructor(browser: Browser) {
    super('olx.pl', browser);
  }

  protected override async prepareSearchUrl(
    page: Page,
    filters: SearchFilters,
    signal?: AbortSignal
  ): Promise<string> {
    const { category, location, attributes, distance } = filters;
    if (location && !LOCATION_PATH.test(location)) {
      throw new NonRetryableError('Use an OLX Poland location name or slug');
    }
    if (distance !== undefined && !location) {
      throw new NonRetryableError('Distance requires a location');
    }
    if (attributes && Object.keys(attributes).length > 0 && !category) {
      throw new NonRetryableError('Attributes require a category');
    }

    const url = new URL(super.buildSearchUrl({ ...filters, category: undefined }));
    if (category) {
      if (!isOlxCategoryReference(category)) {
        throw new NonRetryableError('Use an OLX Poland category ID or path');
      }
      const state = await fetchOlxCategoryState(page.request, signal);
      const selectedCategory = resolveOlxCategory(state, category);
      if (!selectedCategory) {
        throw new NonRetryableError(`Unknown or ambiguous OLX Poland category "${category}"`);
      }

      const listingPath = this.domainConfig.urlPatterns.searchPath();
      const suffix = location ? url.pathname : url.pathname.slice(listingPath.length - 1);
      url.pathname = `/${selectedCategory.path}${suffix}`;

      const definitions = categoryFiltersFromState(state, selectedCategory.id);
      applyOlxSearchFilters(url, filters, definitions);
      if (attributes) applyOlxCategoryFilters(url, attributes, definitions);
    } else {
      applyOlxSearchFilters(url, filters);
    }

    if (filters.shippingOnly) {
      url.searchParams.set('courier', '1');
    }
    return url.href;
  }

  protected override searchListingPredicate(filters: SearchFilters) {
    return createOlxListingPredicate(filters);
  }

  protected override allowsListingNavigation(url: URL): boolean {
    return url.origin === this.domainConfig.baseUrl && !url.username && !url.password;
  }

  protected override async readListingMetadataByUrl(
    response: Response | null,
    options: ListingDetailsOptions = {}
  ): Promise<ReadonlyMap<string, ListingMetadataMatch>> {
    if (!response) return new Map();
    const html = await response.text().catch(() => undefined);
    return html ? extractListingMetadataByUrl(html, options.includeSellerInfo) : new Map();
  }
}
