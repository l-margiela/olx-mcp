import { createHash } from 'node:crypto';
import { Browser, Page, Response } from 'playwright';
import { NonRetryableError, PlaywrightScraper } from '../base/scraper.interface.js';
import {
  SearchFilters,
  SearchResult,
  Listing,
  ListingMetadata,
  LocationId,
  Result,
  createResult,
  createError,
  ListingId,
  OlxDomain,
  DomainConfig,
  ListingDetailsOptions,
} from '../../core/types.js';
import { DEFAULT_USER_AGENT, getDomainConfig } from './domain-config.js';
import {
  categoryFiltersFromState,
  encodeCategoryPath,
  isOlxCategoryReference,
  loadCachedOlxCategoryState,
  resolveOlxCategory,
} from './category-filters.js';
import {
  extractListingMetadataByUrl,
  lookupListingMetadata,
  type ListingMetadataMode,
} from './olx-listing-metadata.js';
import {
  applyOlxCategoryFilters,
  applyOlxSearchFilters,
  createOlxListingPredicate,
} from './search-filters.js';
import {
  extractDescriptionText,
  extractDetailPriceText,
  extractGalleryImages,
  extractLocationText,
} from './dom-extractors.js';

interface ListingDetailTarget {
  readonly url: string;
  readonly expectedId?: string;
}

export interface ListingMetadataMatch {
  readonly metadata: ListingMetadata;
  readonly canonical?: ListingDetailTarget;
}

export abstract class BaseOlxScraper extends PlaywrightScraper<SearchFilters, SearchResult> {
  private static readonly URL_CACHE_LIMIT = 2000;
  private static readonly LOCATION_PATH =
    /^[\p{L}\p{N}][\p{L}\p{N} ._-]*(?:\/[\p{L}\p{N}][\p{L}\p{N} ._-]*)*$/u;

  protected readonly domainConfig: DomainConfig;
  private readonly urlCache = new Map<string, ListingDetailTarget>();

  constructor(domain: OlxDomain, browser: Browser) {
    const domainConfig = getDomainConfig(domain);

    super(
      {
        baseUrl: domainConfig.baseUrl,
        timeout: 30000,
        retries: 3,
        userAgent: DEFAULT_USER_AGENT,
        headless: true,
      },
      browser
    );

    this.domainConfig = domainConfig;
  }

  validateQuery(query: unknown): query is SearchFilters {
    return typeof query === 'object' && query !== null;
  }

  async scrape(filters: SearchFilters, signal?: AbortSignal): Promise<Result<SearchResult>> {
    try {
      const result = await this.retryOperation(
        () => this.performSearch(filters, signal),
        undefined,
        signal
      );
      return createResult(result);
    } catch (error) {
      return createError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async performSearch(filters: SearchFilters, signal?: AbortSignal): Promise<SearchResult> {
    this.validateSearchFilters(filters);
    const searchUrl = await this.prepareSearchUrl(filters, signal);
    return await this.withPage(async page => {
      const response = await page.goto(searchUrl, { waitUntil: 'networkidle' });
      await this.waitForSearchResults(page);

      if (signal?.aborted) {
        throw new Error('Operation cancelled');
      }

      const currentPage = filters.page || 1;
      const { listings, cardCount } = await this.extractListings(
        page,
        response,
        filters.limit,
        this.searchListingPredicate(filters)
      );
      const pagination = await this.extractPaginationInfo(page, currentPage, cardCount);

      // The card selector going stale yields no cards at all, so extractListings
      // cannot see it. A result count read through an unrelated selector can:
      // "OLX says there are matches but we parsed none" is never a real state.
      // Only meaningful on the first page — paging past the end legitimately
      // returns nothing.
      if (
        listings.length === 0 &&
        cardCount === 0 &&
        pagination.totalCount > 0 &&
        currentPage === 1
      ) {
        throw new NonRetryableError(
          `${this.domainConfig.domain} reports ${pagination.totalCount} results but no listing ` +
            `cards matched "${this.domainConfig.selectors.search.listingCard}" — the card selector is likely stale.`
        );
      }

      return {
        listings,
        ...pagination,
      };
    }, signal);
  }

  protected validateSearchFilters(filters: SearchFilters): void {
    const { category, attributes, distance } = filters;
    const rawLocation = filters.location;
    const location = rawLocation?.trim();
    if (
      rawLocation !== undefined &&
      rawLocation.length > 0 &&
      (!location || !BaseOlxScraper.LOCATION_PATH.test(location))
    ) {
      throw new NonRetryableError(`Use a valid ${this.domainConfig.domain} location name or slug`);
    }
    if (distance !== undefined && !location) {
      throw new NonRetryableError('Distance requires a location');
    }
    if (attributes && Object.keys(attributes).length > 0 && !category) {
      throw new NonRetryableError('Attributes require a category');
    }
    if (category && !isOlxCategoryReference(category)) {
      throw new NonRetryableError(`Use a ${this.domainConfig.domain} category ID or path`);
    }
  }

  protected async prepareSearchUrl(filters: SearchFilters, signal?: AbortSignal): Promise<string> {
    const { category, attributes } = filters;
    const location = filters.location?.trim() as LocationId | undefined;

    const url = new URL(
      this.buildSearchUrl({ ...filters, location: location || undefined, category: undefined })
    );
    if (category) {
      const state = await loadCachedOlxCategoryState(this.domainConfig.domain, signal);
      const selectedCategory = resolveOlxCategory(state, category);
      if (!selectedCategory) {
        throw new NonRetryableError(
          `Unknown or ambiguous ${this.domainConfig.domain} category "${category}"`
        );
      }

      const { pathPrefix, searchPath } = this.domainConfig.urlPatterns;
      const listingPath = searchPath();
      const suffix = location
        ? url.pathname.slice(pathPrefix.length)
        : url.pathname.slice(listingPath.length - 1);
      url.pathname = `${pathPrefix}/${encodeCategoryPath(selectedCategory.path)}${suffix}`;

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

  protected searchListingPredicate(
    filters: SearchFilters
  ): ((listing: Listing) => boolean) | undefined {
    return createOlxListingPredicate(filters);
  }

  protected buildSearchUrl(filters: SearchFilters): string {
    const path = this.domainConfig.urlPatterns.searchPath(filters.location, filters.query);
    const url = new URL(path, this.domainConfig.baseUrl);

    // Handle category as URL parameter
    if (filters.category) {
      url.searchParams.set(this.domainConfig.urlPatterns.categoryParam, filters.category);
    }

    // Handle price filters
    if (filters.minPrice) {
      url.searchParams.set(
        this.domainConfig.urlPatterns.priceParams.min,
        filters.minPrice.toString()
      );
    }

    if (filters.maxPrice) {
      url.searchParams.set(
        this.domainConfig.urlPatterns.priceParams.max,
        filters.maxPrice.toString()
      );
    }

    // Handle sorting
    if (filters.sortBy && filters.sortBy !== 'relevance') {
      const sortValue = this.domainConfig.urlPatterns.sortParams[filters.sortBy];
      if (sortValue) {
        url.searchParams.set('search[order]', sortValue);
      }
    }

    // Handle pagination
    if (filters.page && filters.page > 1) {
      url.searchParams.set(this.domainConfig.urlPatterns.pageParam, filters.page.toString());
    }

    return url.toString();
  }

  protected async readListingMetadataByUrl(
    response: Response | null,
    mode: ListingMetadataMode,
    options: ListingDetailsOptions = {}
  ): Promise<ReadonlyMap<string, ListingMetadataMatch>> {
    if (!response) return new Map();
    const html = await response.text().catch(() => undefined);
    return html
      ? extractListingMetadataByUrl(html, this.domainConfig.domain, options.includeSellerInfo, mode)
      : new Map();
  }

  protected allowsListingNavigation(url: URL): boolean {
    return url.origin === this.domainConfig.baseUrl && !url.username && !url.password;
  }

  private async waitForSearchResults(page: Page): Promise<void> {
    // Racing this against an empty-state selector left the losing wait pending
    // and rejecting unobserved. Cards never appearing is not an error here —
    // extractListings is what distinguishes an empty page from a broken one.
    await page
      .waitForSelector(this.domainConfig.selectors.search.listingCard, { timeout: 10000 })
      .catch(() => {});
  }

  private async extractListings(
    page: Page,
    response: Response | null,
    limit?: number,
    matches?: (listing: Listing) => boolean
  ): Promise<{ listings: Listing[]; cardCount: number }> {
    const { listingCard, title, price, location, image, link } = this.domainConfig.selectors.search;

    // One round-trip for the whole page. Reading each field per card over
    // separate $eval calls cost ~5 calls x ~50 cards of browser IPC per search.
    const cardResult = page.$$eval(
      listingCard,
      (elements, selectors) =>
        elements.map(card => {
          const readText = (selector: string) =>
            card.querySelector(selector)?.textContent?.trim() || '';

          const priceElement = card.querySelector(selectors.price);
          const readPrice = () => {
            if (!priceElement) return '';
            // The amount is the element's own text; its children are injected
            // <style> tags and <span> labels for the negotiable flag ("do
            // negocjacji", "Negociavel", ...) that textContent would append to
            // the amount. Reading direct text nodes keeps this
            // language-independent.
            const ownText = Array.from(priceElement.childNodes)
              .filter(node => node.nodeType === 3)
              .map(node => node.textContent || '')
              .join('')
              .trim();
            if (ownText) return ownText;

            // No direct text node means the markup changed shape; fall back to
            // everything except the injected stylesheets.
            return Array.from(priceElement.childNodes)
              .filter(node => {
                const tag = node.nodeName.toLowerCase();
                return tag !== 'style' && tag !== 'script';
              })
              .map(node => node.textContent || '')
              .join('')
              .trim();
          };

          const imageElement = card.querySelector(selectors.image);

          return {
            title: readText(selectors.title),
            price: readPrice(),
            location: readText(selectors.location),
            imageUrl:
              imageElement?.getAttribute('src') || imageElement?.getAttribute('data-src') || '',
            relativeUrl: card.querySelector(selectors.link)?.getAttribute('href') || '',
          };
        }),
      { title, price, location, image, link }
    );
    const [cards, metadataByUrl] = await Promise.all([
      cardResult,
      this.readListingMetadataByUrl(response, 'search'),
    ]);

    const listings: Listing[] = [];
    let parsedCard = false;
    for (const card of cards) {
      // A listing without these two is not addressable, so it cannot be returned.
      if (!card.title || !card.relativeUrl) continue;

      let url: URL;
      try {
        url = new URL(card.relativeUrl, this.domainConfig.baseUrl);
      } catch {
        // One unparseable href (ad slots inject odd ones) must not sink the
        // whole page of results.
        continue;
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;

      const id = this.extractListingId(card.relativeUrl);
      parsedCard = true;
      const match = lookupListingMetadata(metadataByUrl, url);
      const listing: Listing = {
        id,
        title: card.title,
        price: card.price || undefined,
        location: card.location || undefined,
        imageUrl: card.imageUrl || undefined,
        url: url.href,
        ...match?.metadata,
      };
      if (matches && !matches(listing)) continue;

      const target =
        match?.canonical ?? (this.allowsListingNavigation(url) ? { url: url.href } : undefined);
      if (target) this.rememberUrl(id, target);
      listings.push(listing);

      if (limit !== undefined && listings.length >= limit) break;
    }

    // Track parsing independently of local filters so an empty filtered page
    // remains distinct from stale selectors.
    if (cards.length > 0 && !parsedCard) {
      throw new NonRetryableError(
        `Found ${cards.length} listing cards on ${this.domainConfig.domain} but extracted none — ` +
          `the "${title}" or "${link}" selector is likely stale.`
      );
    }

    // Local filters rely on prerendered metadata; returning [] when none could
    // be read would mask broken state extraction as zero matching ads.
    if (matches && parsedCard && metadataByUrl.size === 0) {
      throw new NonRetryableError(
        `Found ${cards.length} listing cards on ${this.domainConfig.domain} but could not read ` +
          `page metadata required for local filters.`
      );
    }

    return { listings, cardCount: cards.length };
  }

  /** Bounded LRU cache so a long-lived server cannot accumulate every URL it has seen. */
  private rememberUrl(id: ListingId, target: ListingDetailTarget): void {
    this.urlCache.delete(id);
    if (this.urlCache.size >= BaseOlxScraper.URL_CACHE_LIMIT) {
      const oldest = this.urlCache.keys().next();
      if (!oldest.done) this.urlCache.delete(oldest.value);
    }
    this.urlCache.set(id, target);
  }

  private getCachedUrl(id: ListingId): ListingDetailTarget | undefined {
    const target = this.urlCache.get(id);
    if (target) {
      this.urlCache.delete(id);
      this.urlCache.set(id, target);
    }
    return target;
  }

  private async extractPaginationInfo(page: Page, currentPage: number, cardCount: number) {
    const totalCount = await page
      .$eval(this.domainConfig.selectors.search.totalCount, el => {
        const text = el.textContent || '';
        // Domains group thousands differently ("1000", "1.000", "1 000" with a
        // regular, non-breaking or narrow no-break space), so consume the
        // separators as part of the number and strip them before parsing.
        const match = text.match(/\d[\d\u0020\u00A0\u202F.,]*\d|\d/);
        return match ? parseInt(match[0].replace(/\D/g, ''), 10) : 0;
      })
      .catch(() => 0);

    const hasNextPage = (await page.$(this.domainConfig.selectors.search.nextPage)) !== null;
    // Derived from the page actually fetched rather than a hardcoded 40, which
    // no longer matched what OLX serves. `limit` caps how many of a page's
    // listings are returned and deliberately does not enter this arithmetic:
    // totalPages counts OLX's pages, which is what `page` indexes.
    const itemsPerPage = cardCount || 40;
    const totalPages = Math.ceil(totalCount / itemsPerPage);

    return {
      totalCount,
      currentPage,
      totalPages: Math.max(totalPages, 1),
      hasNextPage,
    };
  }

  /** Extracts the OLX listing ID in linear time: .../slug-ID<id>.html */
  private static parseListingId(rawUrl: string): string | undefined {
    const queryIndex = rawUrl.indexOf('?');
    const hashIndex = rawUrl.indexOf('#');
    let pathEnd = rawUrl.length;
    if (queryIndex !== -1 && queryIndex < pathEnd) pathEnd = queryIndex;
    if (hashIndex !== -1 && hashIndex < pathEnd) pathEnd = hashIndex;

    const path = rawUrl.slice(0, pathEnd);
    if (!path.endsWith('.html')) return undefined;

    const stemEnd = path.length - '.html'.length;
    let cursor = stemEnd;
    while (cursor > 0 && isAsciiAlphaNum(path.charCodeAt(cursor - 1))) {
      cursor--;
    }
    const segment = path.slice(cursor, stemEnd);
    const idIndex = segment.indexOf('ID');
    if (idIndex === -1) return undefined;
    const id = segment.slice(idIndex + 2);
    return id.length > 0 ? id : undefined;
  }

  /** Every domain encodes the id the same way: .../slug-ID<id>.html */
  protected extractListingId(url: string): ListingId {
    const id = BaseOlxScraper.parseListingId(url);
    if (id) return id as ListingId;

    // No id in the href (promoted and redirect cards). Derive a collision-resistant
    // identifier from the URL so it stays stable across calls and unique across
    // long-lived multi-client HTTP sessions.
    const digest = createHash('sha256').update(url, 'utf8').digest('hex').slice(0, 16);
    return `u${digest}` as ListingId;
  }

  async getListingDetails(
    listingId: ListingId,
    signal?: AbortSignal,
    options: ListingDetailsOptions = {}
  ): Promise<Result<Listing>> {
    try {
      // options is captured by this closure, so every retry attempt re-applies
      // the same skip/include decisions.
      const result = await this.retryOperation(
        () => this.performGetListingDetails(listingId, signal, options),
        undefined,
        signal
      );
      return createResult(result);
    } catch (error) {
      return createError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async performGetListingDetails(
    listingId: ListingId,
    signal?: AbortSignal,
    options: ListingDetailsOptions = {}
  ): Promise<Listing> {
    return await this.withPage(async page => {
      let finalUrl = '';

      // First check if we have the URL cached from a previous search
      const cachedTarget = this.getCachedUrl(listingId);
      if (cachedTarget) {
        finalUrl = cachedTarget.url;
      } else {
        // If not cached, try to find the listing through search
        finalUrl = await this.findListingUrl(listingId, page);
      }

      if (!finalUrl) {
        throw new Error(
          `Listing with ID ${listingId} not found. Try searching first to cache the URL.`
        );
      }

      // Navigate to the listing page
      const response = await page.goto(finalUrl, { waitUntil: 'networkidle' });

      if (signal?.aborted) {
        throw new Error('Operation cancelled');
      }

      const detailUrl = new URL(page.url());
      const resolvedId = BaseOlxScraper.parseListingId(detailUrl.pathname);
      const expectedId = cachedTarget?.expectedId;
      if (
        detailUrl.origin !== this.domainConfig.baseUrl ||
        detailUrl.username !== '' ||
        detailUrl.password !== '' ||
        (expectedId !== undefined && resolvedId !== expectedId)
      ) {
        throw new NonRetryableError(`Could not verify the OLX listing for ID ${listingId}`);
      }

      const detail = this.domainConfig.selectors.detail;
      // Absent flags mean "include", matching the MCP tool schema defaults;
      // normalization happens once here so the branches below stay uniform.
      const includeImages = options.includeImages ?? true;
      const includeSellerInfo = options.includeSellerInfo ?? true;
      const [title, price, description, location, images, seller, metadataByUrl] =
        await Promise.all([
          readText(page, detail.title),
          // Read through the extractor rather than readOptionalText: the price
          // container also holds a sibling negotiable badge ("Negociável", "do
          // negocjacji") that textContent would glue onto the amount.
          page.$eval(detail.price, extractDetailPriceText).catch(() => ''),
          // Read through the extractor rather than readOptionalText: the
          // description container opens with a localised heading that the
          // container's own textContent would prepend to every description.
          page.$eval(detail.description, extractDescriptionText).catch(() => ''),
          // Same label-leak problem as the description: the map section opens
          // with a localised "Localização" heading that textContent would
          // prepend to the address.
          page.$eval(detail.location, extractLocationText).catch(() => ''),
          includeImages
            ? page.$$eval(detail.images, extractGalleryImages).catch(() => [] as string[])
            : Promise.resolve([] as string[]),
          includeSellerInfo ? this.extractSellerInfo(page) : Promise.resolve(undefined),
          this.readListingMetadataByUrl(response, 'detail', options),
        ]);
      // Cards without an embedded ID use a cached link to reach the actual ad.
      const followsCachedLink =
        cachedTarget !== undefined &&
        BaseOlxScraper.parseListingId(cachedTarget.url) === undefined &&
        detailUrl.origin === this.domainConfig.baseUrl;
      const metadata =
        resolvedId === (expectedId ?? listingId) || followsCachedLink
          ? metadataByUrl.get(`${detailUrl.origin}${detailUrl.pathname}`)?.metadata
          : undefined;

      return {
        id: listingId,
        title,
        price,
        location,
        description: description || undefined,
        // The first gallery image doubles as the listing's thumbnail, matching
        // the shape search results return. Skipped parts stay absent rather
        // than empty so callers can tell "opted out" from "none found".
        imageUrl: includeImages ? images[0] : undefined,
        images: includeImages && images.length > 0 ? images : undefined,
        url: finalUrl,
        seller,
        ...metadata,
      };
    }, signal);
  }

  /**
   * Fallback for an id that was never seen by a search: look it up through the
   * domain's own listing search. The id is encoded rather than slugified, since
   * it is case-sensitive.
   */
  protected async findListingUrl(listingId: ListingId, page: Page): Promise<string> {
    const listingPath = this.domainConfig.urlPatterns.searchPath();
    // The id reaches us from the client, so it is encoded for the path and
    // matched as a literal in the selector rather than spliced into either.
    const safeId = encodeURIComponent(listingId);

    try {
      await page.goto(`${this.domainConfig.baseUrl}${listingPath}q-${safeId}/`, {
        waitUntil: 'networkidle',
        timeout: 15000,
      });

      const href = await page
        .$$eval(
          `${this.domainConfig.selectors.search.listingCard} a[href]`,
          (anchors, needle) =>
            anchors
              .map(a => a.getAttribute('href') || '')
              .find(h => h.includes(`${needle}.html`)) || '',
          `ID${listingId}`
        )
        .catch(() => '');

      if (href) {
        const url = new URL(href, this.domainConfig.baseUrl);
        if (
          this.allowsListingNavigation(url) &&
          BaseOlxScraper.parseListingId(url.pathname) === listingId
        ) {
          return url.href;
        }
      }
    } catch {
      // Fall through: an unreachable search page just means no URL was found.
    }

    return '';
  }

  private async extractSellerInfo(page: Page) {
    const seller = this.domainConfig.selectors.detail.seller;
    const [name, verified] = await Promise.all([
      readOptionalText(page, seller.name),
      page.$(seller.verified).then(element => element !== null),
    ]);

    // Reads like the classic precedence trap but is not one: `||` binds tighter,
    // so this is (name || verified) ? ... — a seller is reported if either is known.
    return name || verified ? { name, verified } : undefined;
  }
}

const isAsciiAlphaNum = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

/** Text of the first match, or '' when the selector matches nothing. */
const readText = (page: Page, selector: string): Promise<string> =>
  page.$eval(selector, el => el.textContent?.trim() || '').catch(() => '');

/** As readText, but absent fields collapse to undefined rather than ''. */
const readOptionalText = async (page: Page, selector: string): Promise<string | undefined> =>
  (await readText(page, selector)) || undefined;
