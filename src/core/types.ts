import { z } from 'zod';

export type Result<T, E = Error> = { success: true; data: T } | { success: false; error: E };

export type Brand<T, K> = T & { readonly __brand: K };

export type ListingId = Brand<string, 'ListingId'>;
export type CategoryId = Brand<string, 'CategoryId'>;
export type LocationId = Brand<string, 'LocationId'>;
export const OLX_DOMAINS = ['olx.pt', 'olx.pl', 'olx.bg', 'olx.ro', 'olx.ua'] as const;
export type OlxDomain = (typeof OLX_DOMAINS)[number];

export interface MCPTool<TArgs = unknown, TResult = unknown> {
  readonly name: string;
  readonly title?: string | undefined;
  readonly description: string;
  readonly inputSchema: z.ZodSchema<TArgs>;
  execute(args: TArgs, signal?: AbortSignal): Promise<Result<TResult>>;
}

export interface ScraperConfig {
  readonly baseUrl: string;
  readonly timeout: number;
  readonly retries: number;
  readonly userAgent?: string | undefined;
  readonly headless?: boolean | undefined;
}

export type ShippingMetadataField = 'deliveryRock' | 'contactCourier';

export interface DomainConfig {
  readonly domain: OlxDomain;
  readonly baseUrl: string;
  readonly currency: string;
  readonly language: string;
  readonly shippingField: ShippingMetadataField;
  readonly conditionLabels: Readonly<Record<string, OlxSearchCondition>>;
  readonly selectors: DomainSelectors;
  readonly urlPatterns: DomainUrlPatterns;
}

export interface DomainSelectors {
  readonly search: {
    readonly listingCard: string;
    readonly title: string;
    readonly price: string;
    readonly location: string;
    readonly image: string;
    readonly link: string;
    readonly publishDate: string;
    readonly nextPage: string;
    readonly totalCount: string;
  };
  readonly detail: {
    readonly title: string;
    readonly price: string;
    readonly description: string;
    readonly images: string;
    readonly location: string;
    readonly publishDate: string;
    readonly seller: {
      readonly name: string;
      readonly phone: string;
      readonly verified: string;
      readonly memberSince: string;
    };
    readonly category: string;
    readonly attributes: string;
  };
}

export interface DomainUrlPatterns {
  readonly pathPrefix: string;
  readonly searchPath: (
    location?: string,
    query?: string,
    options?: { readonly distance?: number | undefined }
  ) => string;
  /** Directory holding listing pages; always yields paths matching `detailPathPattern`. */
  readonly detailPathPrefix: string;
  readonly detailPathPattern: RegExp;
  readonly priceParams: {
    readonly min: string;
    readonly max: string;
  };
  readonly sortParams: Record<'date' | 'price-asc' | 'price-desc', string>;
  readonly categoryParam: string;
  readonly pageParam: string;
}

export interface ListingAttribute {
  readonly key: string;
  readonly value: string | readonly string[];
  readonly label?: string | undefined;
  readonly valueLabel?: string | undefined;
}

export interface ListingMetadata {
  readonly hasShipping?: boolean | undefined;
  readonly priceValue?: number | undefined;
  readonly currency?: string | undefined;
  readonly negotiable?: boolean | undefined;
  readonly condition?: string | undefined;
  readonly createdAt?: Date | undefined;
  readonly refreshedAt?: Date | undefined;
  readonly expiresAt?: Date | undefined;
  readonly isBusiness?: boolean | undefined;
  readonly isPromoted?: boolean | undefined;
  readonly sellerMemberSince?: Date | undefined;
  readonly sellerLastSeen?: Date | undefined;
  readonly sellerPaidDelivery?: boolean | undefined;
  /** OLX's base shipping price in `shippingCurrency` (before discounts). */
  readonly shippingBasePrice?: number | undefined;
  readonly shippingCurrency?: string | undefined;
  readonly photoCount?: number | undefined;
  readonly attributes?: readonly ListingAttribute[] | undefined;
}

export interface Listing extends ListingMetadata {
  readonly id: ListingId;
  readonly title: string;
  readonly price?: string | undefined;
  readonly location?: string | undefined;
  readonly category?: string | undefined;
  readonly imageUrl?: string | undefined;
  readonly images?: readonly string[] | undefined;
  readonly url: string;
  readonly publishedAt?: Date | undefined;
  readonly description?: string | undefined;
  readonly seller?: SellerInfo | undefined;
}

export interface SellerInfo {
  readonly name?: string | undefined;
  readonly phone?: string | undefined;
  readonly verified?: boolean | undefined;
  readonly memberSince?: Date | undefined;
}

export const OLX_SEARCH_CONDITIONS = ['new', 'used', 'damaged', 'refurbished'] as const;
export type OlxSearchCondition = (typeof OLX_SEARCH_CONDITIONS)[number];

export interface OlxSearchFilters {
  readonly shippingOnly?: boolean | undefined;
  readonly photosOnly?: boolean;
  readonly condition?: OlxSearchCondition;
  readonly sellerType?: 'private' | 'business';
  readonly distance?: number;
  readonly postedWithin?: number;
  readonly negotiableOnly?: boolean;
  readonly excludePromoted?: boolean;
  readonly attributes?: Record<string, string | string[]>;
}

export interface SearchFilters extends OlxSearchFilters {
  readonly domain: OlxDomain;
  readonly query?: string | undefined;
  readonly category?: CategoryId | undefined;
  readonly location?: LocationId | undefined;
  readonly minPrice?: number | undefined;
  readonly maxPrice?: number | undefined;
  readonly page?: number | undefined;
  readonly limit?: number | undefined;
  readonly sortBy?: 'relevance' | 'date' | 'price-asc' | 'price-desc' | undefined;
}

/**
 * Which optional parts of a listing detail page to extract.
 * `false` skips the corresponding DOM work entirely; any other value
 * (including omitted) includes it, matching the MCP tool schema defaults.
 */
export interface ListingDetailsOptions {
  readonly includeImages?: boolean | undefined;
  readonly includeSellerInfo?: boolean | undefined;
}

export interface Category {
  readonly id: CategoryId;
  readonly name: string;
  readonly slug: string;
  readonly parentId?: CategoryId;
  readonly subcategories?: Category[];
}

export interface Location {
  readonly id: LocationId;
  readonly name: string;
  readonly slug: string;
  readonly parentId?: LocationId;
  readonly type: 'district' | 'municipality' | 'parish';
}

export interface SearchResult {
  readonly listings: Listing[];
  readonly totalCount: number;
  readonly currentPage: number;
  readonly totalPages: number;
  readonly hasNextPage: boolean;
}

export const createResult = <T>(data: T): Result<T> => ({
  success: true,
  data,
});

export const createError = <T>(error: Error | string): Result<T> => ({
  success: false,
  error: error instanceof Error ? error : new Error(error),
});

export const isSuccess = <T, E>(result: Result<T, E>): result is { success: true; data: T } =>
  result.success;

export const isError = <T, E>(result: Result<T, E>): result is { success: false; error: E } =>
  !result.success;
