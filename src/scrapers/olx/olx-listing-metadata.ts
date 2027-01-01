import type {
  DomainConfig,
  ListingAttribute,
  ListingMetadata,
  OlxDomain,
} from '../../core/types.js';
import type { ListingMetadataMatch } from './base-olx.scraper.js';
import { getDomainConfig } from './domain-config.js';
import { parseOlxState } from './olx-state.js';

interface OlxAdParam {
  key?: unknown;
  name?: unknown;
  value?: unknown;
  normalizedValue?: unknown;
}

interface OlxAd {
  url?: unknown;
  externalUrl?: unknown;
  location?: { pathName?: unknown; cityName?: unknown; regionName?: unknown };
  price?: {
    free?: unknown;
    regularPrice?: { value?: unknown; currencyCode?: unknown; negotiable?: unknown };
  };
  itemCondition?: unknown;
  createdTime?: unknown;
  lastRefreshTime?: unknown;
  validToTime?: unknown;
  isBusiness?: unknown;
  isPromoted?: unknown;
  searchReason?: unknown;
  user?: { memberSince?: unknown; created?: unknown; lastSeen?: unknown };
  contact?: { courier?: unknown };
  delivery?: { rock?: { active?: unknown } };
  payAndShip?: {
    sellerPaidDeliveryEnabled?: unknown;
    deliveryPrice?: { baseAmount?: { cents?: unknown; currency?: unknown } };
  };
  photos?: unknown;
  params?: OlxAdParam[];
}

interface OlxListingState {
  ad?: { ad?: OlxAd };
  listing?: { listing?: { ads?: OlxAd[] } };
}

const MAX_LISTING_ATTRIBUTES = 50;
const MAX_ATTRIBUTE_TEXT_LENGTH = 500;

const readString = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value : undefined;

const readBoundedString = (value: unknown, maxLength = MAX_ATTRIBUTE_TEXT_LENGTH) => {
  const str = readString(value);
  return str !== undefined ? str.trim().slice(0, maxLength) : undefined;
};

const readBoolean = (value: unknown) => (typeof value === 'boolean' ? value : undefined);

function readDate(value: unknown): Date | undefined {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  ) {
    return undefined;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function readAttributes(params: OlxAdParam[] | undefined): ListingAttribute[] | undefined {
  if (!Array.isArray(params)) return undefined;
  const attributes: ListingAttribute[] = [];

  for (const param of params) {
    if (attributes.length >= MAX_LISTING_ATTRIBUTES) break;
    const key = readBoundedString(param?.key, 100);
    if (!key) continue;

    const normalized = param.normalizedValue;
    const value =
      Array.isArray(normalized) &&
      normalized.length > 0 &&
      normalized.every(item => readString(item))
        ? normalized
            .slice(0, MAX_LISTING_ATTRIBUTES)
            .map(item => String(item).slice(0, MAX_ATTRIBUTE_TEXT_LENGTH))
        : readBoundedString(normalized);
    if (value === undefined) continue;

    const label = readBoundedString(param.name);
    const valueLabel = readBoundedString(param.value);
    attributes.push({
      key,
      value,
      ...(label === undefined ? {} : { label }),
      ...(valueLabel === undefined ? {} : { valueLabel }),
    });
  }

  return attributes.length ? attributes : undefined;
}

function readConditionFromLabel(
  label: string | undefined,
  conditionLabels: DomainConfig['conditionLabels']
): string | undefined {
  if (!label) return undefined;
  if (Object.hasOwn(conditionLabels, label)) return conditionLabels[label];
  const lower = label.toLowerCase();
  return Object.hasOwn(conditionLabels, lower) ? conditionLabels[lower] : undefined;
}

/** Drops the attribute that `condition` was read from, as it would repeat the same value. */
function withoutConditionAttribute(
  attributes: ListingAttribute[] | undefined,
  condition: string | undefined
): ListingAttribute[] | undefined {
  const rest = attributes?.filter(
    ({ key, value }) => !((key === 'state' || key === 'condition') && value === condition)
  );
  return rest?.length ? rest : undefined;
}

// The size OLX itself requests for the image on a search card.
const CARD_IMAGE_SIZE = ';s=216x152;q=50';

/** Thumbnail URL of the ad's first photo. */
function readThumbnail(photos: unknown): string | undefined {
  const photo = Array.isArray(photos) ? readString(photos[0]) : undefined;
  return photo?.replace(/;s=\d+x\d+$/, CARD_IMAGE_SIZE);
}

function readMetadata(
  ad: OlxAd,
  config: DomainConfig,
  includeSellerInfo: boolean
): ListingMetadata {
  const price = ad.price?.regularPrice;
  const amount = price?.value;
  const priceValue =
    typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? amount : undefined;
  const attributes = readAttributes(ad.params);
  const itemState = readString(attributes?.find(attribute => attribute.key === 'state')?.value);
  const vehicleCondition = readString(
    attributes?.find(attribute => attribute.key === 'condition')?.value
  );
  const condition =
    itemState ??
    vehicleCondition ??
    readConditionFromLabel(readString(ad.itemCondition), config.conditionLabels);
  const baseAmount = ad.payAndShip?.deliveryPrice?.baseAmount;
  const cents = baseAmount?.cents;
  const baseCurrency = readString(baseAmount?.currency);
  const shippingBasePrice =
    baseCurrency && typeof cents === 'number' && Number.isSafeInteger(cents) && cents >= 0
      ? cents / 100
      : undefined;
  // Detail responses use "created" for the same seller registration date.
  const seller = includeSellerInfo ? ad.user : undefined;
  // olx.pl reports OLX shipping in delivery.rock.active, while olx.pt/bg/ro/ua report it in contact.courier.
  const hasShipping =
    config.shippingField === 'deliveryRock'
      ? readBoolean(ad.delivery?.rock?.active)
      : readBoolean(ad.contact?.courier);

  const metadata: ListingMetadata = {
    hasShipping,
    priceValue: priceValue ?? (ad.price?.free === true ? 0 : undefined),
    currency: readString(price?.currencyCode),
    negotiable: readBoolean(price?.negotiable),
    condition,
    createdAt: readDate(ad.createdTime),
    refreshedAt: readDate(ad.lastRefreshTime),
    expiresAt: readDate(ad.validToTime),
    isBusiness: readBoolean(ad.isBusiness),
    isPromoted: readBoolean(ad.isPromoted),
    sellerMemberSince: readDate(seller?.memberSince) ?? readDate(seller?.created),
    sellerLastSeen: readDate(seller?.lastSeen),
    sellerPaidDelivery: readBoolean(ad.payAndShip?.sellerPaidDeliveryEnabled),
    shippingBasePrice,
    shippingCurrency: shippingBasePrice !== undefined ? baseCurrency : undefined,
    photoCount:
      Array.isArray(ad.photos) && ad.photos.every(photo => readString(photo))
        ? ad.photos.length
        : undefined,
    attributes: withoutConditionAttribute(attributes, condition),
  };
  return Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined));
}

export type ListingMetadataMode = 'search' | 'detail';

interface SlotPromotion {
  readonly exactKey: string;
  readonly searchReason?: string | undefined;
  readonly isPromoted: boolean;
}

/** What a match carries besides metadata. Holds only the keys that have a value. */
type MatchExtras = Omit<ListingMetadataMatch, 'metadata'>;

interface AccumulatedMatch {
  metadata: ListingMetadata;
  extras: MatchExtras;
  promotedValues: Set<boolean>;
  slots: SlotPromotion[];
}

function accumulateMatch(
  entries: Map<string, AccumulatedMatch>,
  pathKey: string,
  entryUrl: URL,
  metadata: ListingMetadata,
  searchReason: string | undefined,
  extras: MatchExtras
): void {
  const existing = entries.get(pathKey);
  const acc: AccumulatedMatch = existing ?? {
    metadata: {},
    extras: {},
    promotedValues: new Set<boolean>(),
    slots: [],
  };
  acc.metadata = { ...acc.metadata, ...metadata };
  acc.extras = { ...acc.extras, ...extras };
  if (metadata.isPromoted !== undefined) {
    acc.promotedValues.add(metadata.isPromoted);
    acc.slots.push({
      exactKey: `${pathKey}${entryUrl.search || '?'}`,
      searchReason,
      isPromoted: metadata.isPromoted,
    });
  }
  entries.set(pathKey, acc);
}

function recordUnambiguousSlots(
  metadataByUrl: Map<string, ListingMetadataMatch>,
  baseMetadata: ListingMetadata,
  extras: MatchExtras,
  slots: readonly SlotPromotion[],
  keyOf: (slot: SlotPromotion) => string | undefined
): void {
  const valuesByKey = new Map<string, Set<boolean>>();
  for (const slot of slots) {
    const key = keyOf(slot);
    if (!key) continue;
    const seen = valuesByKey.get(key) ?? new Set<boolean>();
    seen.add(slot.isPromoted);
    valuesByKey.set(key, seen);
  }
  for (const [key, values] of valuesByKey) {
    if (values.size !== 1) continue;
    const [isPromoted] = values;
    const metadata: ListingMetadata = { ...baseMetadata, isPromoted };
    metadataByUrl.set(key, { metadata, ...extras });
  }
}

export function lookupListingMetadata(
  metadataByUrl: ReadonlyMap<string, ListingMetadataMatch>,
  url: URL
): ListingMetadataMatch | undefined {
  const pathKey = `${url.origin}${url.pathname}`;
  const exact = metadataByUrl.get(`${pathKey}${url.search || '?'}`);
  if (exact) return exact;

  const searchReason = url.searchParams.get('search_reason')?.split('|').at(-1);
  if (searchReason) {
    const byReason = metadataByUrl.get(`${pathKey}#${searchReason}`);
    if (byReason) return byReason;
  }

  return metadataByUrl.get(pathKey);
}

export interface ParsedListingPageMetadata {
  readonly metadataByUrl: ReadonlyMap<string, ListingMetadataMatch>;
  /**
   * Present on search pages when `window.__PRERENDERED_STATE__` was parsed:
   * `true` when OLX returned a valid `listing.listing` slice (even with 0 matches),
   * `false` when OLX rejected the location/filter combination (e.g. region + distance).
   */
  readonly hasSearchListingState?: boolean | undefined;
}

export function extractListingPageMetadata(
  html: string,
  domain: OlxDomain,
  includeSellerInfo = true,
  mode?: ListingMetadataMode
): ParsedListingPageMetadata {
  const config = getDomainConfig(domain);
  const state = parseOlxState(html) as OlxListingState | null | undefined;
  const searchAds = state?.listing?.listing?.ads;
  const isSearch = mode !== undefined ? mode === 'search' : Array.isArray(searchAds);
  const hasSearchListingState =
    isSearch && state !== null && typeof state === 'object' && !Array.isArray(state)
      ? Array.isArray(searchAds)
      : undefined;
  const ads = isSearch ? (Array.isArray(searchAds) ? searchAds : []) : [state?.ad?.ad];
  const accumulated = new Map<string, AccumulatedMatch>();

  for (const ad of ads) {
    if (typeof ad?.url !== 'string') continue;

    let url: URL;
    try {
      url = new URL(ad.url);
    } catch {
      continue;
    }

    const key = `${url.origin}${url.pathname}`;
    const metadata = readMetadata(ad, config, includeSellerInfo);
    const searchReason = readString(ad.searchReason);
    const location =
      readBoundedString(ad.location?.pathName, 200) ??
      readBoundedString(ad.location?.cityName, 200) ??
      readBoundedString(ad.location?.regionName, 200);
    const imageUrl = readThumbnail(ad.photos);
    const extras: MatchExtras = {
      ...(location ? { location } : {}),
      ...(imageUrl ? { imageUrl } : {}),
    };
    accumulateMatch(accumulated, key, url, metadata, searchReason, extras);

    // Partner search cards can link directly to the external ad.
    if (!isSearch || typeof ad.externalUrl !== 'string') continue;
    try {
      const external = new URL(ad.externalUrl);
      if (
        (external.protocol !== 'https:' && external.protocol !== 'http:') ||
        external.origin === config.baseUrl ||
        external.username ||
        external.password
      ) {
        continue;
      }
      const externalKey = `${external.origin}${external.pathname}`;
      const expectedId = url.pathname.match(config.urlPatterns.detailPathPattern)?.[1];
      const canonical =
        expectedId && url.origin === config.baseUrl && !url.username && !url.password
          ? { url: key, expectedId }
          : undefined;
      accumulateMatch(
        accumulated,
        externalKey,
        external,
        metadata,
        searchReason,
        canonical ? { ...extras, canonical } : extras
      );
    } catch {
      // The associated OLX URL is still usable.
    }
  }

  const metadataByUrl = new Map<string, ListingMetadataMatch>();
  for (const [pathKey, acc] of accumulated) {
    const baseMetadata: ListingMetadata =
      acc.promotedValues.size > 1 ? { ...acc.metadata, isPromoted: true } : acc.metadata;
    metadataByUrl.set(pathKey, { metadata: baseMetadata, ...acc.extras });

    if (acc.promotedValues.size > 1) {
      recordUnambiguousSlots(metadataByUrl, baseMetadata, acc.extras, acc.slots, s => s.exactKey);
      recordUnambiguousSlots(metadataByUrl, baseMetadata, acc.extras, acc.slots, s =>
        s.searchReason ? `${pathKey}#${s.searchReason}` : undefined
      );
    }
  }

  return { metadataByUrl, hasSearchListingState };
}

export function extractListingMetadataByUrl(
  html: string,
  domain: OlxDomain,
  includeSellerInfo = true,
  mode?: ListingMetadataMode
): ReadonlyMap<string, ListingMetadataMatch> {
  return extractListingPageMetadata(html, domain, includeSellerInfo, mode).metadataByUrl;
}
