import { DomainConfig, DomainSelectors, OlxDomain } from '../../core/types.js';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';

/**
 * Every OLX country site is the same application with a different locale, so
 * the markup — and therefore every selector — is identical across domains.
 * Keeping one copy means a selector change is one edit, not five.
 */
const COMMON_SELECTORS: DomainSelectors = {
  search: {
    listingCard: '[data-cy="l-card"]',
    title: '[data-testid="ad-card-title"] h4, [data-testid="ad-card-title"] h6',
    price: '[data-testid="ad-price"]',
    location: '[data-testid="location-date"]',
    image: 'img',
    link: 'a[href]',
    publishDate: '[data-testid="location-date"] span:last-child',
    nextPage: '[data-testid="pagination-forward"]',
    totalCount: '[data-testid="total-count"]',
  },
  detail: {
    title: '[data-testid="offer_title"]',
    price: '[data-testid="ad-price-container"]',
    description: '[data-testid="ad_description"]',
    // Scoped to the ad's own gallery: a bare '.swiper-slide' also matches the
    // related-ads carousels further down the page.
    images: '[data-cy="adPhotos-swiperSlide"] img',
    location: '[data-testid="map-aside-section"]',
    publishDate: '[data-testid="ad-posted-at"]',
    seller: {
      name: '[data-testid="user-profile-user-name"]',
      phone: '[data-testid="phones-container"]',
      verified: '[data-testid="trader-title"]',
      memberSince: '[data-testid="member-since"]',
    },
    category: '.breadcrumb-item:last-child',
    attributes: '[data-cy="ad-params"] li',
  },
};

/** Ordered replacements folding a language's diacritics or script down to ASCII. */
type DiacriticFolding = ReadonlyArray<readonly [RegExp, string]>;

const PORTUGUESE_FOLDING: DiacriticFolding = [
  [/[áàâã]/g, 'a'],
  [/[éèê]/g, 'e'],
  [/[íìî]/g, 'i'],
  [/[óòôõ]/g, 'o'],
  [/[úùû]/g, 'u'],
  [/ç/g, 'c'],
];

const POLISH_FOLDING: DiacriticFolding = [
  [/ą/g, 'a'],
  [/ć/g, 'c'],
  [/ę/g, 'e'],
  [/ł/g, 'l'],
  [/ń/g, 'n'],
  [/ó/g, 'o'],
  [/ś/g, 's'],
  [/ź/g, 'z'],
  [/ż/g, 'z'],
];

const ROMANIAN_FOLDING: DiacriticFolding = [
  [/[ăâ]/g, 'a'],
  [/î/g, 'i'],
  [/[șş]/g, 's'],
  [/[țţ]/g, 't'],
];

/**
 * Bulgarian Cyrillic -> ASCII Latin transliteration for OLX.bg location slugs
 * (applied to locations only; `q-<query>` stays Cyrillic).
 */
const BG_CYRILLIC_LOCATION_FOLDING: DiacriticFolding = [
  [/щ/g, 'sht'],
  [/ж/g, 'zh'],
  [/ч/g, 'ch'],
  [/ш/g, 'sh'],
  [/ц/g, 'ts'],
  [/ю/g, 'yu'],
  [/я/g, 'ya'],
  [/а/g, 'a'],
  [/б/g, 'b'],
  [/в/g, 'v'],
  [/г/g, 'g'],
  [/д/g, 'd'],
  [/е/g, 'e'],
  [/з/g, 'z'],
  [/и/g, 'i'],
  [/й/g, 'y'],
  [/к/g, 'k'],
  [/л/g, 'l'],
  [/м/g, 'm'],
  [/н/g, 'n'],
  [/о/g, 'o'],
  [/п/g, 'p'],
  [/р/g, 'r'],
  [/с/g, 's'],
  [/т/g, 't'],
  [/у/g, 'u'],
  [/ф/g, 'f'],
  [/х/g, 'h'],
  [/ъ/g, 'a'],
  [/ь/g, 'y'],
];

/**
 * Ukrainian Cyrillic -> ASCII Latin transliteration fallback for OLX.ua location
 * slugs not covered by `UA_LOCATION_ALIASES` (applied to locations only).
 */
const UA_CYRILLIC_LOCATION_FOLDING: DiacriticFolding = [
  [/щ/g, 'shch'],
  [/ж/g, 'zh'],
  [/х/g, 'kh'],
  [/ц/g, 'ts'],
  [/ч/g, 'ch'],
  [/ш/g, 'sh'],
  [/є/g, 'ye'],
  [/ї/g, 'yi'],
  [/ю/g, 'yu'],
  [/я/g, 'ya'],
  [/а/g, 'a'],
  [/б/g, 'b'],
  [/в/g, 'v'],
  [/[гґ]/g, 'h'],
  [/д/g, 'd'],
  [/е/g, 'e'],
  [/з/g, 'z'],
  [/и/g, 'y'],
  [/і/g, 'i'],
  [/й/g, 'y'],
  [/к/g, 'k'],
  [/л/g, 'l'],
  [/м/g, 'm'],
  [/н/g, 'n'],
  [/о/g, 'o'],
  [/п/g, 'p'],
  [/р/g, 'r'],
  [/с/g, 's'],
  [/т/g, 't'],
  [/у/g, 'u'],
  [/ф/g, 'f'],
  [/ь/g, ''],
];

/**
 * OLX.pt concatenates multi-word place names without hyphens (e.g. "Castelo Branco" ->
 * "castelobranco") and qualifies several major municipalities with their district suffix.
 */
const PT_LOCATION_ALIASES: Readonly<Record<string, string>> = {
  'castelo-branco': 'castelobranco',
  'viana-do-castelo': 'vianadocastelo',
  'vila-real': 'vilareal',
  'vila-nova-de-gaia': 'vilanovadegaia',
  'torres-vedras': 'torresvedras',
  'figueira-da-foz': 'figueiradafoz',
  'caldas-da-rainha': 'caldasdarainha',
  braganza: 'braganca',
  sintra: 'sintra-lisboa',
  odivelas: 'odivelas-lisboa',
  barreiro: 'barreiro-setubal',
  seixal: 'seixal-setubal',
  matosinhos: 'matosinhos-porto',
  gondomar: 'gondomar-porto',
  maia: 'maia-porto',
  guimaraes: 'guimaraes-braga',
  barcelos: 'barcelos-braga',
  covilha: 'covilha-castelobranco',
  pontadelgada: 'pontadelgadasaosebastiao',
  'ponta-delgada': 'pontadelgadasaosebastiao',
  acores: 'acores-saomiguel',
  azores: 'acores-saomiguel',
  madeira: 'madeira-madeira',
  ilhadamadeira: 'madeira-madeira',
  'ilha-da-madeira': 'madeira-madeira',
};

/**
 * On OLX.pt, bare district slugs (e.g. /lisboa/, /guarda/, /porto/) resolve to a region_id
 * without a city_id, and OLX rejects search[dist] on region-only URLs (returning 0 results).
 * When `distance` is specified, map each district slug to its verified OLX.pt city_id slug.
 */
const PT_DISTANCE_CITY_ALIASES: Readonly<Record<string, string>> = {
  'acores-saomiguel': 'pontadelgadasaosebastiao',
  aveiro: 'aveiro-aveiro',
  beja: 'bejacity',
  braga: 'bragacity',
  braganca: 'braganzacity',
  castelobranco: 'castelobranco-castelobranco',
  coimbra: 'coimbracity',
  evora: 'evora-evora',
  faro: 'faro-faro',
  guarda: 'guarda-guarda',
  leiria: 'leiria-leiria',
  lisboa: 'lisboacity',
  'madeira-madeira': 'funchal',
  portalegre: 'portalegrecity',
  porto: 'portocity',
  santarem: 'santarem-santarem',
  setubal: 'setubalcity',
  vianadocastelo: 'vianadocastelocity',
  vilareal: 'vilarealcity',
  viseu: 'viseucity',
};

const PL_LOCATION_ALIASES: Readonly<Record<string, string>> = {
  'gorzow-wielkopolski': 'gorzow',
};

const BG_LOCATION_ALIASES: Readonly<Record<string, string>> = {
  sofia: 'sofiya',
  софия: 'sofiya',
  пловдив: 'plovdiv',
  варна: 'varna',
  бургас: 'burgas',
};

/**
 * OLX.ua uses historical Russian-transliterated ASCII location slugs even on `/uk/`.
 * Map Ukrainian Cyrillic and modern Ukrainian English spellings to verified live slugs.
 */
const UA_LOCATION_ALIASES: Readonly<Record<string, string>> = {
  kyiv: 'kiev',
  київ: 'kiev',
  lviv: 'lvov',
  львів: 'lvov',
  odesa: 'odessa',
  одеса: 'odessa',
  kharkiv: 'kharkov',
  харків: 'kharkov',
  dnipro: 'dnepr',
  дніпро: 'dnepr',
  vinnytsia: 'vinnitsa',
  вінниця: 'vinnitsa',
  zaporizhzhia: 'zaporozhe',
  запоріжжя: 'zaporozhe',
  mykolaiv: 'nikolaev',
  миколаїв: 'nikolaev',
  rivne: 'rovno',
  рівне: 'rovno',
  'ivano-frankivsk': 'ivano-frankovsk',
  'івано-франківськ': 'ivano-frankovsk',
  ternopil: 'ternopol',
  тернопіль: 'ternopol',
  khmelnytskyi: 'khmelnitskiy',
  хмельницький: 'khmelnitskiy',
  chernivtsi: 'chernovtsy',
  чернівці: 'chernovtsy',
  chernihiv: 'chernigov',
  чернігів: 'chernigov',
  cherkasy: 'cherkassy',
  черкаси: 'cherkassy',
  zhytomyr: 'zhitomir',
  житомир: 'zhitomir',
  uzhhorod: 'uzhgorod',
  ужгород: 'uzhgorod',
  'kryvyi-rih': 'krivoyrog',
  'кривий-ріг': 'krivoyrog',
};

interface SearchPathBuilderOptions {
  readonly folding?: DiacriticFolding;
  readonly locationFolding?: DiacriticFolding;
  readonly pathPrefix?: string;
  readonly locationSpaceReplacement?: string;
  readonly locationAliases?: Readonly<Record<string, string>>;
  readonly distanceCityAliases?: Readonly<Record<string, string>>;
}

const fold = (value: string, folding: DiacriticFolding): string =>
  folding.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), value);

/**
 * Folding runs before punctuation is dropped, otherwise the strip would delete
 * the accented characters outright and the folding would never apply.
 *
 * Letters outside the ASCII range that no folding table covers — Cyrillic on
 * olx.ua and olx.bg — are percent-encoded rather than removed. Deleting them
 * produced an empty "q-" slug, and OLX answers that with its unfiltered
 * all-ads page, so every Cyrillic search silently returned arbitrary listings.
 */
const slugifyQuery = (query: string, folding: DiacriticFolding): string => {
  const slug = fold(query.normalize('NFC').toLowerCase(), folding)
    // Keep letters and digits of any script; drop punctuation only.
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  return /^[a-z0-9-]*$/.test(slug) ? slug : encodeURIComponent(slug);
};

const slugifyLocation = (
  location: string,
  options: SearchPathBuilderOptions,
  distance?: number | undefined
): string => {
  const rawTrimmed = location.normalize('NFC').trim();
  let start = 0;
  let end = rawTrimmed.length;
  while (start < end && rawTrimmed.charCodeAt(start) === 47) start++;
  while (end > start && rawTrimmed.charCodeAt(end - 1) === 47) end--;
  const cleaned = rawTrimmed.slice(start, end);
  if (!cleaned || cleaned.length > 200 || /[?#\\]/.test(cleaned)) return '';

  const spaceReplacement = options.locationSpaceReplacement ?? '-';
  const normalized = fold(cleaned.toLowerCase(), options.folding ?? [])
    .replace(/['’ʼ]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, ' ')
    .replace(/ ?- ?/g, '-')
    .replace(/ /g, spaceReplacement)
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!normalized) return '';

  const aliases = options.locationAliases;
  let resolved = aliases && Object.hasOwn(aliases, normalized) ? aliases[normalized]! : normalized;

  if (options.locationFolding && !/^[a-z0-9-]+$/.test(resolved)) {
    const transliterated = fold(resolved, options.locationFolding)
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    resolved =
      aliases && Object.hasOwn(aliases, transliterated) ? aliases[transliterated]! : transliterated;
  }

  // On OLX.pt, valid hyphenated slugs only ever have a single `<city>-<district>` hyphen.
  // Multi-hyphen kebab-case names (e.g. "vila-franca-de-xira") collapse without hyphens.
  if (
    spaceReplacement === '' &&
    resolved.includes('-') &&
    resolved.indexOf('-') !== resolved.lastIndexOf('-')
  ) {
    const spaceless = resolved.replace(/-/g, '');
    resolved = aliases && Object.hasOwn(aliases, spaceless) ? aliases[spaceless]! : spaceless;
  }

  if (
    distance !== undefined &&
    options.distanceCityAliases &&
    Object.hasOwn(options.distanceCityAliases, resolved)
  ) {
    resolved = options.distanceCityAliases[resolved]!;
  }

  if (!resolved) return '';
  return /^[a-z0-9-]+$/.test(resolved) ? resolved : encodeURIComponent(resolved);
};

/**
 * OLX addresses searches either as <pathPrefix>/<location>/q-<query>/ or, with
 * no location, as <listingPath>q-<query>/ — where listingPath is the domain's
 * "all ads" path.
 */
const buildSearchPath =
  (listingPath: string, options: SearchPathBuilderOptions = {}) =>
  (
    location?: string,
    query?: string,
    searchOptions?: { readonly distance?: number | undefined }
  ): string => {
    const folding = options.folding ?? [];
    const pathPrefix = options.pathPrefix ?? '';
    const slug = location ? slugifyLocation(location, options, searchOptions?.distance) : '';
    if (slug) {
      const base = `${pathPrefix}/${slug}`;
      return query ? `${base}/q-${slugifyQuery(query, folding)}/` : `${base}/`;
    }
    return query ? `${listingPath}q-${slugifyQuery(query, folding)}/` : listingPath;
  };

/** Identical on every domain observed so far. */
const COMMON_URL_PARAMS = {
  priceParams: {
    min: 'search[filter_float_price:from]',
    max: 'search[filter_float_price:to]',
  },
  sortParams: {
    date: 'created_at:desc',
    'price-asc': 'filter_float_price:asc',
    'price-desc': 'filter_float_price:desc',
  },
  categoryParam: 'c',
  pageParam: 'page',
} as const;

export const OLX_DOMAIN_CONFIGS: Record<OlxDomain, DomainConfig> = {
  'olx.pt': {
    domain: 'olx.pt',
    baseUrl: 'https://www.olx.pt',
    currency: 'EUR',
    language: 'pt',
    shippingField: 'contactCourier',
    conditionLabels: {
      Novo: 'new',
      Usado: 'used',
      Renovado: 'refurbished',
      'Para recuperar': 'damaged',
    },
    selectors: COMMON_SELECTORS,
    urlPatterns: {
      pathPrefix: '',
      searchPath: buildSearchPath('/ads/', {
        folding: PORTUGUESE_FOLDING,
        locationSpaceReplacement: '',
        locationAliases: PT_LOCATION_ALIASES,
        distanceCityAliases: PT_DISTANCE_CITY_ALIASES,
      }),
      detailPathPrefix: '/d/anuncio/',
      detailPathPattern: /^\/(?:d\/)?anuncio\/[^/]+-ID([A-Za-z0-9]+)\.html$/,
      ...COMMON_URL_PARAMS,
    },
  },

  'olx.pl': {
    domain: 'olx.pl',
    baseUrl: 'https://www.olx.pl',
    currency: 'PLN',
    language: 'pl',
    shippingField: 'deliveryRock',
    conditionLabels: {
      Nowe: 'new',
      Używane: 'used',
      Uszkodzone: 'damaged',
      Odnowione: 'refurbished',
    },
    selectors: COMMON_SELECTORS,
    urlPatterns: {
      pathPrefix: '',
      searchPath: buildSearchPath('/oferty/', {
        folding: POLISH_FOLDING,
        locationAliases: PL_LOCATION_ALIASES,
      }),
      detailPathPrefix: '/d/oferta/',
      detailPathPattern: /^\/(?:d\/)?oferta\/[^/]+-ID([A-Za-z0-9]+)\.html$/,
      ...COMMON_URL_PARAMS,
    },
  },

  'olx.bg': {
    domain: 'olx.bg',
    baseUrl: 'https://www.olx.bg',
    currency: 'EUR',
    language: 'bg',
    shippingField: 'contactCourier',
    conditionLabels: {
      ново: 'new',
      използвано: 'used',
      реновирано: 'refurbished',
      повредено: 'damaged',
    },
    selectors: COMMON_SELECTORS,
    urlPatterns: {
      pathPrefix: '',
      searchPath: buildSearchPath('/ads/', {
        locationFolding: BG_CYRILLIC_LOCATION_FOLDING,
        locationAliases: BG_LOCATION_ALIASES,
      }),
      detailPathPrefix: '/d/ad/',
      detailPathPattern: /^\/(?:d\/)?ad\/[^/]+-ID([A-Za-z0-9]+)\.html$/,
      ...COMMON_URL_PARAMS,
    },
  },

  'olx.ro': {
    domain: 'olx.ro',
    baseUrl: 'https://www.olx.ro',
    currency: 'RON',
    language: 'ro',
    shippingField: 'contactCourier',
    conditionLabels: {
      Nou: 'new',
      Utilizat: 'used',
      Recondiționat: 'refurbished',
      Deteriorat: 'damaged',
    },
    selectors: COMMON_SELECTORS,
    urlPatterns: {
      pathPrefix: '',
      searchPath: buildSearchPath('/oferte/', { folding: ROMANIAN_FOLDING }),
      detailPathPrefix: '/d/oferta/',
      detailPathPattern: /^\/(?:d\/)?oferta\/[^/]+-ID([A-Za-z0-9]+)\.html$/,
      ...COMMON_URL_PARAMS,
    },
  },

  'olx.ua': {
    domain: 'olx.ua',
    baseUrl: 'https://www.olx.ua',
    currency: 'UAH',
    language: 'uk',
    shippingField: 'contactCourier',
    conditionLabels: {
      Нове: 'new',
      Вживане: 'used',
      'Б/в': 'used',
      Відновлене: 'refurbished',
      Пошкоджене: 'damaged',
    },
    selectors: COMMON_SELECTORS,
    urlPatterns: {
      pathPrefix: '/uk',
      searchPath: buildSearchPath('/uk/list/', {
        pathPrefix: '/uk',
        locationFolding: UA_CYRILLIC_LOCATION_FOLDING,
        locationAliases: UA_LOCATION_ALIASES,
      }),
      detailPathPrefix: '/d/uk/obyavlenie/',
      detailPathPattern: /^\/(?:d\/)?(?:(?:uk|ru)\/)?obyavlenie\/[^/]+-ID([A-Za-z0-9]+)\.html$/,
      ...COMMON_URL_PARAMS,
    },
  },
};

export const getDomainConfig = (domain: OlxDomain): DomainConfig => {
  if (!Object.hasOwn(OLX_DOMAIN_CONFIGS, domain)) {
    throw new Error(`Unsupported OLX domain: ${domain}`);
  }
  return OLX_DOMAIN_CONFIGS[domain];
};

export const getSupportedDomains = (): OlxDomain[] => {
  return Object.keys(OLX_DOMAIN_CONFIGS) as OlxDomain[];
};

export const isDomainSupported = (domain: string): domain is OlxDomain => {
  return Object.hasOwn(OLX_DOMAIN_CONFIGS, domain);
};
