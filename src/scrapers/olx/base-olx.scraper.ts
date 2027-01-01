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
  extractListingPageMetadata,
  lookupListingMetadata,
  type ListingMetadataMode,
  type ParsedListingPageMetadata,
} from './olx-listing-metadata.js';
import {
  applyOlxCategoryFilters,
  applyOlxSearchFilters,
  createOlxListingPredicate,
} from './search-filters.js';
import {
  extractCleanText,
  extractDescriptionText,
  extractDetailPriceText,
  extractGalleryImages,
  extractLocationText,
} from './dom-extractors.js';

interface ListingDetailTarget {
  readonly url: string;
  readonly expectedId?: string;
}

/** Outcome of one way of looking up an id. */
interface ListingLookup {
  readonly url?: string;
  /** Set when the page is already on the listing, so it need not be loaded again. */
  readonly response?: Response;
  /** False when OLX could not be reached, so the same lookup may still succeed later. */
  readonly conclusive: boolean;
}

interface DetailFields {
  readonly title: string;
  readonly price: string;
  readonly description: string;
  readonly location: string;
  readonly images?: string[];
  readonly seller?: Listing['seller'];
}

export interface ListingMetadataMatch {
  readonly metadata: ListingMetadata;
  readonly location?: string | undefined;
  /** Thumbnail from the page state, for cards whose own image loads only on scroll. */
  readonly imageUrl?: string | undefined;
  readonly canonical?: ListingDetailTarget;
}

export abstract class BaseOlxScraper extends PlaywrightScraper<SearchFilters, SearchResult> {
  private static readonly URL_CACHE_LIMIT = 2000;
  private static readonly DETAIL_POLL_MS = 100;
  /** Ids as they appear in listing URLs, unlike the wider set the tool schema accepts. */
  private static readonly EMBEDDED_ID = /^[A-Za-z0-9]+$/;
  private static readonly LOCATION_PATH = /^[\p{L}\p{N}][\p{L}\p{N} ._'’ʼ-]*$/u;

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
      // Cards, result count and pagination are all in the server-rendered HTML.
      const response = await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
      const safeLocation = filters.location?.normalize('NFC').trim().slice(0, 200);
      if (response?.status?.() === 404) {
        throw new NonRetryableError(
          safeLocation
            ? `${this.domainConfig.domain} returned HTTP 404 for location "${safeLocation}" — verify the location slug on ${this.domainConfig.domain}.`
            : `${this.domainConfig.domain} returned HTTP 404 for search page.`
        );
      }
      // An error page has no cards, so it would otherwise read as zero results.
      this.assertNoHttpError(response, 'search results');
      await this.waitForSearchResults(page);

      if (signal?.aborted) {
        throw new Error('Operation cancelled');
      }

      const currentPage = filters.page || 1;
      const { listings, cardCount, hasSearchListingState } = await this.extractListings(
        page,
        response,
        filters.limit,
        this.searchListingPredicate(filters)
      );

      // OLX requires a city_id for search[dist]: sending distance with a region/district
      // slug returns HTTP 200 with listing.listing omitted from SSR state. Surface an
      // actionable error before pagination queries rather than silently returning 0 results.
      if (filters.distance !== undefined && cardCount === 0 && hasSearchListingState === false) {
        throw new NonRetryableError(
          `${this.domainConfig.domain} could not apply distance (${filters.distance} km) to location ` +
            `"${safeLocation ?? ''}" — OLX requires a city-level location slug (not a region/district). ` +
            `Try a specific city slug or omit distance.`
        );
      }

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
    const location = rawLocation?.normalize('NFC').trim();
    if (rawLocation !== undefined && rawLocation.length > 0) {
      if (!location || location.length > 200) {
        throw new NonRetryableError(
          `Use a valid ${this.domainConfig.domain} location name or slug`
        );
      }
      if (location.includes('/') && !location.startsWith('/')) {
        throw new NonRetryableError(
          `Use a valid ${this.domainConfig.domain} location name or slug — pass a single city or region without "/" (e.g. "cascais" or "warszawa")`
        );
      }
      if (
        !BaseOlxScraper.LOCATION_PATH.test(location) ||
        this.domainConfig.urlPatterns.searchPath(location, undefined, { distance }) ===
          this.domainConfig.urlPatterns.searchPath()
      ) {
        throw new NonRetryableError(
          `Use a valid ${this.domainConfig.domain} location name or slug`
        );
      }
    }
    if (distance !== undefined) {
      if (!Number.isSafeInteger(distance) || distance <= 0) {
        throw new NonRetryableError('Distance must be a positive whole number of kilometres');
      }
      if (!location) {
        throw new NonRetryableError('Distance requires a location');
      }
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
    const location = filters.location?.normalize('NFC').trim() as LocationId | undefined;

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
      const hasLocationSegment = Boolean(location) && !url.pathname.startsWith(listingPath);
      const suffix = hasLocationSegment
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
    const path = this.domainConfig.urlPatterns.searchPath(filters.location, filters.query, {
      distance: filters.distance,
    });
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

  protected async readListingPageMetadata(
    response: Response | null,
    mode: ListingMetadataMode,
    options: ListingDetailsOptions = {}
  ): Promise<ParsedListingPageMetadata> {
    if (!response) return { metadataByUrl: new Map() };
    const html = await response.text().catch(() => undefined);
    return html
      ? extractListingPageMetadata(html, this.domainConfig.domain, options.includeSellerInfo, mode)
      : { metadataByUrl: new Map() };
  }

  protected allowsListingNavigation(url: URL): boolean {
    return url.origin === this.domainConfig.baseUrl && !url.username && !url.password;
  }

  private async waitForSearchResults(page: Page): Promise<void> {
    // Racing this against an empty-state selector left the losing wait pending
    // and rejecting unobserved. Cards never appearing is not an error here —
    // extractListings is what distinguishes an empty page from a broken one.
    const cards = page
      .waitForSelector(this.domainConfig.selectors.search.listingCard, { timeout: 10000 })
      .catch(() => {});
    // No card is coming once the network is idle, so an empty page need not sit
    // out the full timeout.
    await Promise.race([cards, waitForNetworkIdle(page).catch(() => {})]);
  }

  private async extractListings(
    page: Page,
    response: Response | null,
    limit?: number,
    matches?: (listing: Listing) => boolean
  ): Promise<{
    listings: Listing[];
    cardCount: number;
    hasSearchListingState?: boolean | undefined;
  }> {
    const { listingCard, title, price, location, image, link } = this.domainConfig.selectors.search;

    // One round-trip for the whole page. Reading each field per card over
    // separate $eval calls cost ~5 calls x ~50 cards of browser IPC per search.
    // Avoid named inner helper functions inside this callback: tsx/esbuild
    // wraps named inner functions in __name(), which throws in Chromium.
    const cardResult = page.$$eval(
      listingCard,
      (elements, selectors) => {
        const maxNodes = 10_000;
        const skipTags = /^(?:STYLE|SCRIPT|NOSCRIPT|TEMPLATE|SVG)$/i;
        const noThumbPattern = /\/no_thumbnail(?:\.[^/?#]+)?\.svg$/i;

        return elements.map(card => {
          const textFields: string[] = [];
          for (const sel of [selectors.title, selectors.location]) {
            const el = card.querySelector(sel);
            if (!el) {
              textFields.push('');
              continue;
            }
            if (!el.childNodes || el.childNodes.length === 0) {
              textFields.push(el.textContent?.trim() || '');
              continue;
            }
            const parts: string[] = [];
            const stack: Array<Element['childNodes'][number]> = [el];
            let visited = 0;
            while (stack.length > 0 && visited < maxNodes) {
              const node = stack.pop()!;
              visited++;
              if (node.nodeType === 3) {
                if (node.textContent) parts.push(node.textContent);
                continue;
              }
              if (node.nodeType !== 1) continue;
              const elem = node as Element;
              if ((elem as HTMLElement).hidden) continue;
              if (skipTags.test(elem.tagName || '')) continue;
              const kids = elem.childNodes;
              if (kids && kids.length > 0) {
                for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
              } else if (!kids && elem.textContent) {
                parts.push(elem.textContent);
              }
            }
            textFields.push(parts.join('').trim());
          }

          let priceText = '';
          const priceElement = card.querySelector(selectors.price);
          if (priceElement) {
            // The amount is the element's own text; its children are injected
            // <style> tags and <span> labels for the negotiable flag ("do
            // negocjacji", "Negociavel", ...) that textContent would append to
            // the amount. Reading direct text nodes keeps this language-independent.
            priceText = Array.from(priceElement.childNodes || [])
              .filter(node => node.nodeType === 3)
              .map(node => node.textContent || '')
              .join('')
              .trim();

            if (!priceText) {
              const parts: string[] = [];
              const stack: Array<Element['childNodes'][number]> = [priceElement];
              let visited = 0;
              while (stack.length > 0 && visited < maxNodes) {
                const node = stack.pop()!;
                visited++;
                if (node.nodeType === 3) {
                  if (node.textContent) parts.push(node.textContent);
                  continue;
                }
                if (node.nodeType !== 1) continue;
                const elem = node as Element;
                if ((elem as HTMLElement).hidden) continue;
                if (skipTags.test(elem.tagName || '')) continue;
                const kids = elem.childNodes;
                if (kids && kids.length > 0) {
                  for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
                } else if (!kids && elem.textContent) {
                  parts.push(elem.textContent);
                }
              }
              priceText = parts.join('').trim();
            }
          }

          // Inspect src then data-src so a lazy-load placeholder src does not shadow a real data-src.
          let imageUrl = '';
          const imageElement = card.querySelector(selectors.image);
          if (imageElement) {
            for (const raw of [
              imageElement.getAttribute('src'),
              imageElement.getAttribute('data-src'),
            ]) {
              const trimmed = raw?.trim() || '';
              if (!trimmed) continue;
              let parsed: URL;
              try {
                parsed = new URL(trimmed);
              } catch {
                continue;
              }
              if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
              if (parsed.username || parsed.password) continue;
              if (noThumbPattern.test(parsed.pathname)) continue;
              imageUrl = parsed.href;
              break;
            }
          }

          return {
            title: textFields[0] || '',
            price: priceText,
            location: textFields[1] || '',
            imageUrl,
            relativeUrl: card.querySelector(selectors.link)?.getAttribute('href') || '',
          };
        });
      },
      { title, price, location, image, link }
    );
    const [cards, { metadataByUrl, hasSearchListingState }] = await Promise.all([
      cardResult,
      this.readListingPageMetadata(response, 'search'),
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
      // Tracking only, and already reported as isPromoted. The lookup above needs it to
      // tell the promoted and organic cards of one listing apart. Deleting rewrites the
      // whole query, so links without it are left exactly as they are.
      if (url.searchParams.has('search_reason')) url.searchParams.delete('search_reason');
      const imageUrl =
        normalizeListingImageUrl(card.imageUrl) ?? normalizeListingImageUrl(match?.imageUrl);
      const listing: Listing = {
        id,
        title: card.title,
        price: card.price || undefined,
        location: stripLocationDateSuffix(card.location) || match?.location || undefined,
        ...(imageUrl ? { imageUrl } : {}),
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

    return { listings, cardCount: cards.length, hasSearchListingState };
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
      // First check if we have the URL cached from a previous search or lookup
      let target = this.getCachedUrl(listingId);
      let response: Response | null = null;
      if (!target) {
        const found = await this.findListing(listingId, page);
        target = { url: found.url };
        response = found.response ?? null;
        this.rememberUrl(listingId, target);
      }

      // Navigate to the listing page, unless the lookup already ended on it
      response ??= await page.goto(target.url, { waitUntil: 'domcontentloaded' });

      if (signal?.aborted) {
        throw new Error('Operation cancelled');
      }
      this.assertListingResponse(listingId, response);

      // Absent flags mean "include", matching the MCP tool schema defaults;
      // normalization happens once here so the branches below stay uniform.
      const includeImages = options.includeImages ?? true;
      const includeSellerInfo = options.includeSellerInfo ?? true;
      const [fields, { metadataByUrl }] = await Promise.all([
        this.readSettledDetailFields(page, includeImages, includeSellerInfo),
        this.readListingPageMetadata(response, 'detail', options),
      ]);
      const { title, price, description, location, images = [], seller } = fields;

      const detailUrl = new URL(fields.url);
      const resolvedId = BaseOlxScraper.parseListingId(detailUrl.pathname);
      const { expectedId } = target;
      if (
        detailUrl.origin !== this.domainConfig.baseUrl ||
        detailUrl.username !== '' ||
        detailUrl.password !== '' ||
        (expectedId !== undefined && resolvedId !== expectedId)
      ) {
        throw new NonRetryableError(`Could not verify the OLX listing for ID ${listingId}`);
      }

      // Cards without an embedded ID use a cached link to reach the actual ad.
      const followsCachedLink =
        BaseOlxScraper.parseListingId(target.url) === undefined &&
        detailUrl.origin === this.domainConfig.baseUrl;
      // The response is the first document loaded, which a script may have moved on from,
      // so its state counts only if OLX itself served it.
      const servedByOlx = this.allowsListingNavigation(
        new URL(response?.url?.() ?? detailUrl.href)
      );
      const metadataMatch =
        servedByOlx && (resolvedId === (expectedId ?? listingId) || followsCachedLink)
          ? metadataByUrl.get(`${detailUrl.origin}${detailUrl.pathname}`)
          : undefined;

      const resolvedLocation = location || metadataMatch?.location || undefined;
      return {
        id: listingId,
        title,
        ...(price ? { price } : {}),
        ...(resolvedLocation ? { location: resolvedLocation } : {}),
        ...(description ? { description } : {}),
        // The first gallery image doubles as the listing's thumbnail, matching
        // the shape search results return. Skipped parts stay absent rather
        // than empty so callers can tell "opted out" from "none found".
        ...(includeImages && images[0] ? { imageUrl: images[0] } : {}),
        ...(includeImages && images.length > 0 ? { images } : {}),
        url: target.url,
        ...(seller ? { seller } : {}),
        ...metadataMatch?.metadata,
      };
    }, signal);
  }

  /**
   * The server-rendered page holds every field except the address, which scripts
   * add about a second later, so this reads until each requested field has a value.
   * A listing that lacks one settles when the network goes idle, after which
   * nothing more arrives.
   *
   * The caller vouches for the fields by checking `url`, so they are returned only
   * with the URL of the page they were read from.
   */
  private async readSettledDetailFields(
    page: Page,
    includeImages: boolean,
    includeSellerInfo: boolean
  ): Promise<DetailFields & { readonly url: string }> {
    let idle = false;
    const whenIdle = waitForNetworkIdle(page).then(() => {
      idle = true;
    });
    // Observed by the race below; this covers a page closed after the fields were read.
    whenIdle.catch(() => {});

    for (;;) {
      // Sampled before the read, so the values returned for an idle page are
      // ones read after it became idle.
      const settled = idle;
      const url = page.url();
      const fields = await this.readDetailFields(page, includeImages, includeSellerInfo);
      const moved = page.url() !== url;
      if (settled && moved) throw new Error('The listing page changed while it was being read');
      const complete = this.allowsListingNavigation(new URL(url)) && hasEveryDetailField(fields);
      if (!moved && (settled || complete)) return { ...fields, url };
      await Promise.race([whenIdle, sleep(BaseOlxScraper.DETAIL_POLL_MS)]);
    }
  }

  private async readDetailFields(
    page: Page,
    includeImages: boolean,
    includeSellerInfo: boolean
  ): Promise<DetailFields> {
    const detail = this.domainConfig.selectors.detail;
    const [title, price, description, location, images, seller] = await Promise.all([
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
        : undefined,
      includeSellerInfo ? this.extractSellerInfo(page) : undefined,
    ]);
    return {
      title,
      price,
      description,
      location,
      ...(images ? { images } : {}),
      ...(includeSellerInfo ? { seller } : {}),
    };
  }

  /** Finds an id that was never seen by a search. */
  private async findListing(
    listingId: ListingId,
    page: Page
  ): Promise<ListingLookup & { readonly url: string }> {
    const direct = await this.resolveDetailPage(listingId, page);
    const found = direct.url ? direct : await this.searchForListing(listingId, page);
    if (found.url) return { ...found, url: found.url };

    const message = `Listing with ID ${listingId} not found. Try searching first to cache the URL.`;
    throw direct.conclusive && found.conclusive
      ? new NonRetryableError(message)
      : new Error(message);
  }

  /**
   * OLX routes detail pages by the id alone and redirects any other slug to the
   * canonical URL. The placeholder slug is required: without one OLX answers 200
   * for every id, existing or not. With it, an HTTP error is authoritative, so it
   * is reported as is rather than followed by a search.
   */
  private async resolveDetailPage(listingId: ListingId, page: Page): Promise<ListingLookup> {
    if (!BaseOlxScraper.EMBEDDED_ID.test(listingId)) return { conclusive: true };
    const { baseUrl, urlPatterns } = this.domainConfig;

    const response = await page
      .goto(`${baseUrl}${urlPatterns.detailPathPrefix}x-ID${listingId}.html`, {
        waitUntil: 'domcontentloaded',
      })
      .catch(() => null);
    if (!response) return { conclusive: false };
    this.assertListingResponse(listingId, response);

    const url = new URL(page.url());
    return this.allowsListingNavigation(url) &&
      BaseOlxScraper.parseListingId(url.pathname) === listingId
      ? { url: url.href, response, conclusive: true }
      : { conclusive: true };
  }

  /** Throws on an HTTP error, whose page would otherwise parse as an empty listing. */
  private assertListingResponse(listingId: ListingId, response: Response | null): void {
    const status = response?.status?.();
    if (status === undefined || status < 400) return;

    const { domain } = this.domainConfig;
    // OLX answers 404 for an id it does not know and 410 for an expired ad.
    if (status === 404 || status === 410) {
      throw new NonRetryableError(
        `Listing with ID ${listingId} not found on ${domain} (HTTP ${status}). ` +
          `It may have expired or been removed.`
      );
    }
    this.assertNoHttpError(response, `listing ${listingId}`);
  }

  private assertNoHttpError(response: Response | null, subject: string): void {
    const status = response?.status?.();
    if (status === undefined || status < 400) return;

    const { domain } = this.domainConfig;
    // Retrying while blocked only prolongs the block.
    if (status === 403 || status === 429) {
      throw new NonRetryableError(
        `${domain} refused the request for ${subject} (HTTP ${status}), ` +
          `likely because of rate limiting. Try again later.`
      );
    }
    throw new Error(`${domain} returned HTTP ${status} for ${subject}`);
  }

  /**
   * Looks the id up through the domain's own listing search. The id is encoded
   * rather than slugified, since it is case-sensitive.
   */
  private async searchForListing(listingId: ListingId, page: Page): Promise<ListingLookup> {
    const listingPath = this.domainConfig.urlPatterns.searchPath();
    // The id reaches us from the client, so it is encoded for the path and
    // matched as a literal in the selector rather than spliced into either.
    const safeId = encodeURIComponent(listingId);

    const response = await page
      .goto(`${this.domainConfig.baseUrl}${listingPath}q-${safeId}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      })
      .catch(() => null);
    // OLX answers 404 for a search path it cannot serve, which means no match.
    if (response?.status?.() !== 404) this.assertNoHttpError(response, `listing ${listingId}`);

    const href = await page
      .$$eval(
        `${this.domainConfig.selectors.search.listingCard} a[href]`,
        (anchors, needle) =>
          anchors.map(a => a.getAttribute('href') || '').find(h => h.includes(`${needle}.html`)) ||
          '',
        `ID${listingId}`
      )
      .catch(() => '');

    const conclusive = response !== null;
    if (!href) return { conclusive };
    try {
      const url = new URL(href, this.domainConfig.baseUrl);
      return this.allowsListingNavigation(url) &&
        BaseOlxScraper.parseListingId(url.pathname) === listingId
        ? { url: url.href, conclusive }
        : { conclusive };
    } catch {
      return { conclusive };
    }
  }

  private async extractSellerInfo(page: Page) {
    const name = await readOptionalText(page, this.domainConfig.selectors.detail.seller.name);
    return name ? { name } : undefined;
  }
}

const isAsciiAlphaNum = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Settles once the page has had no network traffic for half a second, or when
 * waiting for that times out, as callers then work with whatever the page holds.
 * Rejects if the page closes or crashes: every field of a dead page reads as
 * empty, which must not pass for a listing that has none.
 */
const waitForNetworkIdle = async (page: Page): Promise<void> => {
  try {
    await page.waitForLoadState('networkidle');
  } catch (error) {
    if (!(error instanceof Error && error.name === 'TimeoutError')) throw error;
  }
};

const hasEveryDetailField = (fields: DetailFields): boolean =>
  Boolean(fields.title && fields.price && fields.description && fields.location) &&
  (!('images' in fields) || Boolean(fields.images?.length)) &&
  (!('seller' in fields) || Boolean(fields.seller?.name));

/** Text of the first match excluding injected Emotion <style>/<script> tags, or '' when absent. */
const readText = (page: Page, selector: string): Promise<string> =>
  page.$eval(selector, extractCleanText).catch(() => '');

/** As readText, but absent fields collapse to undefined rather than ''. */
const readOptionalText = async (page: Page, selector: string): Promise<string | undefined> =>
  (await readText(page, selector)) || undefined;

const LOCATION_SEPARATOR = /[\s\u00A0]+[-–—][\s\u00A0]+/gu;
const LOCATION_DATE_TOKEN =
  /(?<!\d)(?:\d{4}|\d{1,2}:\d{2})(?!\d)|(?<![\p{L}\p{N}])(?:Hoje|Ontem|Dzisiaj|Wczoraj|Azi|Ieri|Днес|Вчера|Сьогодні|Вчора|Today|Yesterday)(?![\p{L}\p{N}])/iu;

/**
 * Search-card location elements glue the publish/bump date onto the place name
 * ("Alhadas - Para o topo a 29 de dezembro de 2026", "Paranhos - Hoje às 00:13",
 * "Świątniki Górne - Odświeżono dnia 27 grudnia 2026"). Strip the trailing date/bump
 * segment in strictly linear time while leaving hyphenated or multi-part place names
 * ("Targu-Mures", "Caldas da Rainha - Santo Onofre", "Kraków - Kazimierz") intact.
 */
function stripLocationDateSuffix(raw: string | undefined): string {
  const trimmed = raw?.trim() || '';
  if (!trimmed || /^[-–—][\s\u00A0]+/.test(trimmed)) return '';
  if (trimmed.length > 1000 || /[\r\n]/.test(trimmed)) {
    return trimmed.slice(0, 200).trim();
  }

  LOCATION_SEPARATOR.lastIndex = 0;
  let lastSepStart = -1;
  let lastSepEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = LOCATION_SEPARATOR.exec(trimmed)) !== null) {
    lastSepStart = match.index;
    lastSepEnd = match.index + match[0].length;
  }
  if (lastSepStart <= 0) return trimmed;

  const tail = trimmed.slice(lastSepEnd);
  return LOCATION_DATE_TOKEN.test(tail) ? trimmed.slice(0, lastSepStart).trim() : trimmed;
}

const NO_THUMBNAIL_PATH = /\/no_thumbnail(?:\.[^/?#]+)?\.svg$/i;

/**
 * Drop relative/internal static placeholder assets such as
 * `/app/static/media/no_thumbnail.<hash>.svg`, inline data URIs, malformed URLs,
 * and URLs with embedded credentials so listings without real photos omit `imageUrl`.
 */
function normalizeListingImageUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim() || '';
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (NO_THUMBNAIL_PATH.test(parsed.pathname)) return undefined;
  return parsed.href;
}
