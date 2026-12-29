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

const readString = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value : undefined;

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
    const key = readString(param?.key);
    if (!key) continue;

    const normalized = param.normalizedValue;
    const value =
      Array.isArray(normalized) && normalized.every(item => readString(item))
        ? normalized
        : readString(normalized);
    if (value === undefined) continue;

    const label = readString(param.name);
    const valueLabel = readString(param.value);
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

export function extractListingMetadataByUrl(
  html: string,
  includeSellerInfo = true
): ReadonlyMap<string, ListingMetadataMatch> {
  const state = parseOlxState(html) as OlxListingState | undefined;
  const ads = state?.listing?.listing?.ads;
  const isSearch = Array.isArray(ads);
  const metadataByUrl = new Map<string, ListingMetadataMatch>();

  for (const ad of isSearch ? ads : [state?.ad?.ad]) {
    if (typeof ad?.url !== 'string') continue;

    let url: URL;
    try {
      url = new URL(ad.url);
    } catch {
      continue;
    }

    const key = `${url.origin}${url.pathname}`;
    const metadata = readMetadata(ad, includeSellerInfo);
    metadataByUrl.set(key, { metadata: { ...metadataByUrl.get(key)?.metadata, ...metadata } });

    // Partner search cards can link directly to the external ad.
    if (!isSearch || typeof ad.externalUrl !== 'string') continue;
    try {
      const external = new URL(ad.externalUrl);
      if (
        (external.protocol !== 'https:' && external.protocol !== 'http:') ||
        external.username ||
        external.password
      ) {
        continue;
      }
      const externalKey = `${external.origin}${external.pathname}`;
      const previous = metadataByUrl.get(externalKey);
      const expectedId = url.pathname.match(OLX_LISTING_PATH)?.[1];
      const canonical =
        expectedId && url.origin === OLX_PL_ORIGIN && !url.username && !url.password
          ? { url: key, expectedId }
          : previous?.canonical;
      metadataByUrl.set(externalKey, {
        metadata: { ...previous?.metadata, ...metadata },
        canonical,
      });
    } catch {
      // The associated OLX URL is still usable.
    }
  }
  return metadataByUrl;
}
