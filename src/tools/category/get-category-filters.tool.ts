import { request } from 'playwright';
import { z } from 'zod';
import { OLX_DOMAINS, type OlxDomain } from '../../core/types.js';
import {
  categoryFiltersFromState,
  fetchOlxCategoryState,
  getCachedOlxCategoryState,
  isOlxCategoryReference,
  resolveOlxCategory,
  type CategoryFilter,
  type OlxCategory,
} from '../../scrapers/olx/category-filters.js';
import { DEFAULT_USER_AGENT } from '../../scrapers/olx/domain-config.js';
import { BaseTool } from '../base/base-tool.js';

const GetCategoryFiltersArgsSchema = z.object({
  domain: z.enum(OLX_DOMAINS),
  category: z
    .string()
    .trim()
    .min(1)
    .max(250)
    .refine(isOlxCategoryReference, 'Provide an OLX category ID or slug path')
    .describe(
      'OLX category ID or slug path, e.g. elektronika/komputery or tecnologia-e-informatica'
    ),
});

type GetCategoryFiltersArgs = z.infer<typeof GetCategoryFiltersArgsSchema>;

interface GetCategoryFiltersResult {
  domain: OlxDomain;
  category: OlxCategory;
  filters: CategoryFilter[];
}

export class GetCategoryFiltersTool extends BaseTool<
  GetCategoryFiltersArgs,
  GetCategoryFiltersResult
> {
  readonly name = 'getCategoryFilters';
  readonly description =
    'Discover category filter keys and allowed values for searchListings attributes on any supported OLX domain (olx.pt, olx.pl, olx.bg, olx.ro, olx.ua)';
  readonly inputSchema = GetCategoryFiltersArgsSchema;

  protected async executeImpl(
    args: GetCategoryFiltersArgs,
    signal?: AbortSignal
  ): Promise<GetCategoryFiltersResult> {
    const state = await getCachedOlxCategoryState(
      args.domain,
      async () => {
        const context = await request.newContext({ userAgent: DEFAULT_USER_AGENT });
        try {
          return await fetchOlxCategoryState(args.domain, context);
        } finally {
          await context.dispose();
        }
      },
      signal
    );

    const category = resolveOlxCategory(state, args.category);
    if (!category) throw new Error('OLX category not found. Use its ID or full slug path.');

    return {
      domain: args.domain,
      category,
      filters: categoryFiltersFromState(state, category.id),
    };
  }
}
