import { z } from 'zod';
import { OLX_DOMAINS, OLX_SEARCH_CONDITIONS } from '../../core/types.js';

const attributeValueSchema = z.string().min(1).max(100);

const olxFilterFields = {
  shippingOnly: z.boolean().optional().describe('Only show listings with OLX shipping/delivery'),
  photosOnly: z.boolean().optional().describe('Only show listings with photos'),
  condition: z.enum(OLX_SEARCH_CONDITIONS).optional().describe('Item condition where available'),
  sellerType: z.enum(['private', 'business']).optional().describe('Seller type'),
  distance: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Radius in km around a city-level location (Portuguese district capitals like Lisboa, Porto, Guarda are resolved automatically to their city slugs on olx.pt)'
    ),
  postedWithin: z
    .number()
    .finite()
    .positive()
    .optional()
    .describe('Maximum hours since creation. Filters the fetched page before limit.'),
  negotiableOnly: z
    .boolean()
    .optional()
    .describe('Only negotiable prices. Filters the fetched page before limit.'),
  excludePromoted: z
    .boolean()
    .optional()
    .describe('Exclude promoted listings. Filters the fetched page before limit.'),
  attributes: z
    .record(
      z.string().min(1).max(100),
      z.union([attributeValueSchema, z.array(attributeValueSchema).min(1).max(50)])
    )
    .refine(record => Object.keys(record).length <= 50, {
      message: 'At most 50 attribute filters are allowed',
    })
    .optional()
    .describe(
      'Category-specific OLX filters using exact keys and values from getCategoryFilters. Pass an array for multiple enum choices; for filter_float_* ranges pass ["min", "max"] or append :from / :to to the key.'
    ),
};

export const SearchListingsArgsSchema = z
  .object({
    domain: z.enum(OLX_DOMAINS),
    query: z.string().min(1).max(100).optional(),
    category: z.string().max(250).optional().describe('OLX category ID or path'),
    location: z
      .string()
      .max(200)
      .optional()
      .describe(
        'City or region name/slug (e.g. "warszawa", "Lisboa", "София", "Київ"). Use a single city-level location when setting distance.'
      ),
    minPrice: z.number().min(0).optional(),
    maxPrice: z.number().min(0).optional(),
    page: z.number().min(1).default(1),
    limit: z.number().min(1).max(50).default(20),
    sortBy: z
      .enum(['relevance', 'date', 'price-asc', 'price-desc'])
      .default('relevance')
      .describe(
        'Sort order. Note: OLX pins promoted listings at the top regardless of sortBy; combine with excludePromoted: true when strict ordering matters.'
      ),
    ...olxFilterFields,
  })
  .refine(data => !data.maxPrice || !data.minPrice || data.maxPrice >= data.minPrice, {
    message: 'Max price must be greater than or equal to min price',
    path: ['maxPrice'],
  })
  .refine(data => data.query || data.category || data.location, {
    message: 'At least one of query, category, or location must be provided',
    path: ['query'],
  })
  .superRefine((data, ctx) => {
    if (data.distance !== undefined && !data.location?.trim()) {
      ctx.addIssue({ code: 'custom', path: ['distance'], message: 'Requires a location' });
    }
    if (data.attributes && Object.keys(data.attributes).length > 0 && !data.category?.trim()) {
      ctx.addIssue({ code: 'custom', path: ['attributes'], message: 'Requires a category' });
    }
  });

export type SearchListingsArgs = z.infer<typeof SearchListingsArgsSchema>;

export const GetListingDetailsArgsSchema = z.object({
  domain: z.enum(OLX_DOMAINS),
  // Rejects path and selector metacharacters (quotes, slashes, whitespace, ?, #)
  // that have no place in an OLX id. The id is also encoded before it reaches a
  // URL and passed as data to DOM queries; this is the outer guard.
  listingId: z
    .string()
    .min(1)
    .regex(
      /^[A-Za-z0-9._-]+$/,
      'listingId may contain only letters, digits, dot, underscore, dash'
    ),
  includeImages: z.boolean().default(true),
  includeSellerInfo: z.boolean().default(true),
});

export type GetListingDetailsArgs = z.infer<typeof GetListingDetailsArgsSchema>;

export const GetCategoriesArgsSchema = z.object({
  parentId: z.string().optional(),
  includeSubcategories: z.boolean().default(true),
  maxDepth: z.number().min(1).max(3).default(2),
});

export type GetCategoriesArgs = z.infer<typeof GetCategoriesArgsSchema>;

export const GetLocationsArgsSchema = z.object({
  searchTerm: z.string().optional(),
  parentId: z.string().optional(),
  type: z.enum(['district', 'municipality', 'parish']).optional(),
  limit: z.number().min(1).max(100).default(20),
});

export type GetLocationsArgs = z.infer<typeof GetLocationsArgsSchema>;

export const ListingSchema = z.object({
  id: z.string(),
  title: z.string(),
  price: z.string().optional(),
  location: z.string().optional(),
  category: z.string().optional(),
  imageUrl: z.string().url().optional(),
  images: z.array(z.string().url()).optional(),
  url: z.string().url(),
  publishedAt: z.date().optional(),
  description: z.string().optional(),
  hasShipping: z.boolean().optional(),
  priceValue: z.number().finite().nonnegative().optional(),
  currency: z.string().optional(),
  negotiable: z.boolean().optional(),
  condition: z.string().optional(),
  createdAt: z.date().optional(),
  refreshedAt: z.date().optional(),
  expiresAt: z.date().optional(),
  isBusiness: z.boolean().optional(),
  isPromoted: z.boolean().optional(),
  sellerMemberSince: z.date().optional(),
  sellerLastSeen: z.date().optional(),
  sellerPaidDelivery: z.boolean().optional(),
  shippingBasePrice: z.number().finite().nonnegative().optional(),
  shippingCurrency: z.string().optional(),
  photoCount: z.number().int().nonnegative().optional(),
  attributes: z
    .array(
      z.object({
        key: z.string(),
        value: z.union([z.string(), z.array(z.string())]),
        label: z.string().optional(),
        valueLabel: z.string().optional(),
      })
    )
    .optional(),
  seller: z
    .object({
      name: z.string().optional(),
      phone: z.string().optional(),
      verified: z.boolean().optional(),
      memberSince: z.date().optional(),
    })
    .optional(),
});

export const SearchResultSchema = z.object({
  listings: z.array(ListingSchema),
  totalCount: z.number().min(0),
  currentPage: z.number().min(1),
  totalPages: z.number().min(1),
  hasNextPage: z.boolean(),
});

export const CategorySchema: z.ZodType<{
  id: string;
  name: string;
  slug: string;
  parentId?: string | undefined;
  subcategories?:
    | {
        id: string;
        name: string;
        slug: string;
        parentId?: string | undefined;
        subcategories?: any;
      }[]
    | undefined;
}> = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  parentId: z.string().optional(),
  subcategories: z.array(z.lazy(() => CategorySchema)).optional(),
});

export const LocationSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  parentId: z.string().optional(),
  type: z.enum(['district', 'municipality', 'parish']),
});
