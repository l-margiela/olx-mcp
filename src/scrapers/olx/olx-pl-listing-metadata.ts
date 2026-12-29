import type { ListingAttribute, ListingMetadata } from '../../core/types.js';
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
  return str !== undefined ? str.slice(0, maxLength) : undefined;
};

const readBoolean = (value: unknown) => (typeof value === 'boolean' ? value : undefined);

const OLX_LISTING_PATH = /^\/(?:d\/)?oferta\/[^/]+-ID([A-Za-z0-9]+)\.html$/;
const OLX_PL_ORIGIN = getDomainConfig('olx.pl').baseUrl;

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

const conditionByLabel = new Map([
  ['Nowe', 'new'],
  ['Używane', 'used'],
  ['Uszkodzone', 'damaged'],
  ['Odnowione', 'refurbished'],
]);

function readMetadata(ad: OlxAd, includeSellerInfo: boolean): ListingMetadata {
  const price = ad.price?.regularPrice;
  const amount = price?.value;
  const priceValue =
    typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? amount : undefined;
  const attributes = readAttributes(ad.params);
  const itemState = readString(attributes?.find(attribute => attribute.key === 'state')?.value);
  const vehicleCondition = readString(
    attributes?.find(attribute => attribute.key === 'condition')?.value
  );
  const conditionLabel = readString(ad.itemCondition);
  const baseAmount = ad.payAndShip?.deliveryPrice?.baseAmount;
  const cents = baseAmount?.cents;
  // Detail responses use "created" for the same seller registration date.
  const seller = includeSellerInfo ? ad.user : undefined;

  const metadata: ListingMetadata = {
    hasShipping: readBoolean(ad.delivery?.rock?.active),
    priceValue: priceValue ?? (ad.price?.free === true ? 0 : undefined),
    currency: readString(price?.currencyCode),
    negotiable: readBoolean(price?.negotiable),
    condition:
      itemState ?? vehicleCondition ?? (conditionLabel && conditionByLabel.get(conditionLabel)),
    createdAt: readDate(ad.createdTime),
    refreshedAt: readDate(ad.lastRefreshTime),
    expiresAt: readDate(ad.validToTime),
    isBusiness: readBoolean(ad.isBusiness),
    isPromoted: readBoolean(ad.isPromoted),
    sellerMemberSince: readDate(seller?.memberSince) ?? readDate(seller?.created),
    sellerLastSeen: readDate(seller?.lastSeen),
    sellerPaidDelivery: readBoolean(ad.payAndShip?.sellerPaidDeliveryEnabled),
    shippingBasePrice:
      baseAmount?.currency === 'PLN' &&
      typeof cents === 'number' &&
      Number.isSafeInteger(cents) &&
      cents >= 0
        ? cents / 100
        : undefined,
    photoCount:
      Array.isArray(ad.photos) && ad.photos.every(photo => readString(photo))
        ? ad.photos.length
        : undefined,
    attributes,
  };
  return Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined));
}

export type ListingMetadataMode = 'search' | 'detail';

interface SlotPromotion {
  readonly exactKey: string;
  readonly searchReason?: string | undefined;
  readonly isPromoted: boolean;
}

interface AccumulatedMatch {
  metadata: ListingMetadata;
  canonical?: ListingMetadataMatch['canonical'];
  promotedValues: Set<boolean>;
  slots: SlotPromotion[];
}

function accumulateMatch(
  entries: Map<string, AccumulatedMatch>,
  pathKey: string,
  entryUrl: URL,
  metadata: ListingMetadata,
  searchReason: string | undefined,
  canonical?: ListingMetadataMatch['canonical']
): void {
  const existing = entries.get(pathKey);
  const acc: AccumulatedMatch = existing ?? {
    metadata: {},
    promotedValues: new Set<boolean>(),
    slots: [],
  };
  acc.metadata = { ...acc.metadata, ...metadata };
  if (canonical) acc.canonical = canonical;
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
  canonical: ListingMetadataMatch['canonical'],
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
    metadataByUrl.set(key, canonical ? { metadata, canonical } : { metadata });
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

export function extractListingMetadataByUrl(
  html: string,
  includeSellerInfo = true,
  mode?: ListingMetadataMode
): ReadonlyMap<string, ListingMetadataMatch> {
  const state = parseOlxState(html) as OlxListingState | undefined;
  const searchAds = state?.listing?.listing?.ads;
  const isSearch = mode !== undefined ? mode === 'search' : Array.isArray(searchAds);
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
    const metadata = readMetadata(ad, includeSellerInfo);
    const searchReason = readString(ad.searchReason);
    accumulateMatch(accumulated, key, url, metadata, searchReason);

    // Partner search cards can link directly to the external ad.
    if (!isSearch || typeof ad.externalUrl !== 'string') continue;
    try {
      const external = new URL(ad.externalUrl);
      if (
        (external.protocol !== 'https:' && external.protocol !== 'http:') ||
        external.origin === OLX_PL_ORIGIN ||
        external.username ||
        external.password
      ) {
        continue;
      }
      const externalKey = `${external.origin}${external.pathname}`;
      const expectedId = url.pathname.match(OLX_LISTING_PATH)?.[1];
      const canonical =
        expectedId && url.origin === OLX_PL_ORIGIN && !url.username && !url.password
          ? { url: key, expectedId }
          : undefined;
      accumulateMatch(accumulated, externalKey, external, metadata, searchReason, canonical);
    } catch {
      // The associated OLX URL is still usable.
    }
  }

  const metadataByUrl = new Map<string, ListingMetadataMatch>();
  for (const [pathKey, acc] of accumulated) {
    const baseMetadata: ListingMetadata =
      acc.promotedValues.size > 1 ? { ...acc.metadata, isPromoted: true } : acc.metadata;
    metadataByUrl.set(
      pathKey,
      acc.canonical
        ? { metadata: baseMetadata, canonical: acc.canonical }
        : { metadata: baseMetadata }
    );

    if (acc.promotedValues.size > 1) {
      recordUnambiguousSlots(
        metadataByUrl,
        baseMetadata,
        acc.canonical,
        acc.slots,
        s => s.exactKey
      );
      recordUnambiguousSlots(metadataByUrl, baseMetadata, acc.canonical, acc.slots, s =>
        s.searchReason ? `${pathKey}#${s.searchReason}` : undefined
      );
    }
  }

  return metadataByUrl;
}
