#!/usr/bin/env node
/**
 * Repeatable live 5-domain + HTTP MCP + tsx serialization verification script.
 *
 * Usage:
 *   npm run build && npm run verify:live
 *   node scripts/verify-live.mjs --live-fetch   # force Node fetch() bridge inside sandboxed Chromium
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright';
import { OlxScraperFactory } from '../dist/scrapers/olx/scraper.factory.js';
import { GetCategoryFiltersTool } from '../dist/tools/category/get-category-filters.tool.js';
import { SearchListingsTool } from '../dist/tools/search/search-listings.tool.js';
import { GetListingDetailsTool } from '../dist/tools/listing/get-listing-details.tool.js';
import { DEFAULT_USER_AGENT } from '../dist/scrapers/olx/domain-config.js';
import { OLXMCPServer } from '../dist/core/server.js';
import { startHttpServer } from '../dist/transports/http.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORCE_LIVE_FETCH = process.argv.includes('--live-fetch');

const CSS_LEAK = /\.css-|var\(--|@media\b|display:\s*flex/i;
const NEGOTIABLE_GLUE =
  /(?:Negoci[aá]vel|do negocjacji|Negociabil|Договаряне|Договірна|Подлежи на договаряне)/i;
const DESC_HEADING = /^(?:Descrição|Opis|Descriere|Описание|Опис|Автоматичний переклад)(?:\s|$)/i;
const LOC_HEADING =
  /^(?:Localização|Localizacao|Lokalizacja|Локация|Localitate|Locație|Locatie|Locaţie|Місцезнаходження|Местоположение|Location)(?:\s|$)/i;
const SEARCH_DATE_ARTIFACT =
  /Para o topo|Hoje [aà]s|Ontem [aà]s|Odświeżono|Dzisiaj o|Wczoraj o|Reactualizat|Azi la|Ieri la|Обновена|Днес|Вчера|Піднято|Сьогодні|Вчора/i;
const PLACEHOLDER_IMG = /no_thumbnail|^\/app\/|^data:/i;

const failures = [];

function check(label, condition, detail = '') {
  if (!condition) {
    failures.push(`${label}${detail ? `: ${detail}` : ''}`);
    console.error(`FAIL  ${label}${detail ? ` -> ${detail}` : ''}`);
  } else {
    console.log(`PASS  ${label}${detail ? ` (${detail})` : ''}`);
  }
}

function assertCleanListing(prefix, l, isDetail = false) {
  for (const [name, val] of [
    ['title', l.title],
    ['price', l.price],
    ['location', l.location],
    ['description', l.description],
    ['seller.name', l.seller?.name],
  ]) {
    if (typeof val === 'string' && CSS_LEAK.test(val)) {
      failures.push(`${prefix}.${name} CSS leak: ${JSON.stringify(val.slice(0, 120))}`);
      console.error(`FAIL  ${prefix}.${name} CSS leak -> ${JSON.stringify(val.slice(0, 120))}`);
    }
  }
  if (l.price && NEGOTIABLE_GLUE.test(l.price)) {
    failures.push(`${prefix}.price glued negotiable: ${JSON.stringify(l.price)}`);
    console.error(`FAIL  ${prefix}.price glued negotiable -> ${JSON.stringify(l.price)}`);
  }
  if (l.imageUrl !== undefined) {
    if (
      typeof l.imageUrl !== 'string' ||
      !/^https?:\/\//.test(l.imageUrl) ||
      PLACEHOLDER_IMG.test(l.imageUrl)
    ) {
      failures.push(`${prefix}.imageUrl invalid: ${JSON.stringify(l.imageUrl)}`);
      console.error(`FAIL  ${prefix}.imageUrl invalid -> ${JSON.stringify(l.imageUrl)}`);
    }
  }
  if (Array.isArray(l.images)) {
    for (const img of l.images) {
      if (!/^https?:\/\//.test(img) || PLACEHOLDER_IMG.test(img)) {
        failures.push(`${prefix}.images invalid entry: ${JSON.stringify(img)}`);
        console.error(`FAIL  ${prefix}.images invalid entry -> ${JSON.stringify(img)}`);
      }
    }
  }
  if (!isDetail) {
    if (l.location && SEARCH_DATE_ARTIFACT.test(l.location)) {
      failures.push(`${prefix}.location date/bump leak: ${JSON.stringify(l.location)}`);
      console.error(`FAIL  ${prefix}.location date/bump leak -> ${JSON.stringify(l.location)}`);
    }
  } else {
    if (l.description && DESC_HEADING.test(l.description)) {
      failures.push(
        `${prefix}.description heading leak: ${JSON.stringify(l.description.slice(0, 80))}`
      );
      console.error(
        `FAIL  ${prefix}.description heading leak -> ${JSON.stringify(l.description.slice(0, 80))}`
      );
    }
    if (l.location && LOC_HEADING.test(l.location)) {
      failures.push(`${prefix}.location heading leak: ${JSON.stringify(l.location)}`);
      console.error(`FAIL  ${prefix}.location heading leak -> ${JSON.stringify(l.location)}`);
    }
  }
}

const ALLOWED_OLX_HOSTS = new Set([
  'www.olx.pt',
  'www.olx.pl',
  'www.olx.bg',
  'www.olx.ro',
  'www.olx.ua',
]);

function isAllowedOlxUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && ALLOWED_OLX_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * In sandboxed environments where Chromium cannot open outbound TCP sockets directly,
 * bridge main-frame `document` navigations via Node `fetch()` restricted strictly to
 * the 5 OLX hosts while keeping 100% of DOM parsing, selectors, extractors, and
 * metadata evaluation inside real Chromium.
 */
function wrapBrowserWithLiveFetch(realBrowser) {
  const origNewPage = realBrowser.newPage.bind(realBrowser);
  const trackedRawNoThumbnails = { count: 0 };

  const wrapped = new Proxy(realBrowser, {
    get(target, prop, receiver) {
      if (prop === 'newPage') {
        return async (...args) => {
          const page = await origNewPage(...args);
          await page.route('**/*', async route => {
            const req = route.request();
            if (req.resourceType() !== 'document' || req.frame() !== page.mainFrame()) {
              await route.abort();
              return;
            }
            if (!isAllowedOlxUrl(req.url())) {
              await route.abort('blockedbyclient');
              return;
            }
            try {
              const res = await fetch(req.url(), {
                headers: {
                  'User-Agent': DEFAULT_USER_AGENT,
                  'Accept-Language': 'en-US,en;q=0.9',
                },
                redirect: 'manual',
              });
              if (res.status >= 300 && res.status < 400) {
                const loc = res.headers.get('location');
                if (!loc) {
                  await route.abort('failed');
                  return;
                }
                const targetUrl = new URL(loc, req.url()).href;
                if (!isAllowedOlxUrl(targetUrl)) {
                  await route.abort('blockedbyclient');
                  return;
                }
                await route.fulfill({
                  status: res.status,
                  headers: { location: targetUrl },
                  body: '',
                });
                return;
              }
              const body = await res.text();
              if (body.includes('no_thumbnail')) {
                trackedRawNoThumbnails.count++;
              }
              const headers = {};
              res.headers.forEach((v, k) => {
                if (
                  !['content-encoding', 'content-length', 'transfer-encoding'].includes(
                    k.toLowerCase()
                  )
                ) {
                  headers[k] = v;
                }
              });
              await route.fulfill({ status: res.status, headers, body });
            } catch {
              await route.abort('failed');
            }
          });
          return page;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  return { wrapped, trackedRawNoThumbnails };
}

async function detectChromiumCanReachInternet(realBrowser) {
  if (FORCE_LIVE_FETCH) return false;
  const page = await realBrowser.newPage();
  try {
    const res = await page.goto('https://www.olx.pt/robots.txt', {
      waitUntil: 'domcontentloaded',
      timeout: 5000,
    });
    return Boolean(res && res.status() < 500);
  } catch {
    return false;
  } finally {
    await page.close();
  }
}

console.log('=== 0. TSX + CHROMIUM PLAYWRIGHT SERIALIZATION CHECK ===');
try {
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const script = `
    import { chromium } from 'playwright';
    import {
      extractCleanText,
      extractDescriptionText,
      extractDetailPriceText,
      extractGalleryImages,
      extractLocationText,
    } from './src/scrapers/olx/dom-extractors.ts';
    import { OLXPTScraper } from './src/scrapers/olx/olx-pt.scraper.ts';
    (async () => {
      const b = await chromium.launch({ headless: true });
      try {
        const p = await b.newPage();
        await p.setContent(\`
          <div id="t"><style>.css-1{color:red}</style><svg><style>.st0{fill:none}</style></svg>Bike Title</div>
          <div id="d"><div><h3>Descrição</h3></div><div data-testid="description-box-content"><p>Line 1<br>Line 2</p><h4>Specs</h4><p>16GB</p></div></div>
          <div id="p"><h3>30 €</h3><p>Negociável</p></div>
          <div id="l"><div><p>Localização</p></div><div>Lisboa, Lumiar</div></div>
          <div id="g"><img src="/app/static/media/no_thumbnail.abc.svg" data-src="https://cdn.olx.pt/1.jpg"></div>
        \`);
        const out = {
          clean: await p.$eval('#t', extractCleanText),
          desc: await p.$eval('#d', extractDescriptionText),
          price: await p.$eval('#p', extractDetailPriceText),
          loc: await p.$eval('#l', extractLocationText),
          imgs: await p.$$eval('#g img', extractGalleryImages),
        };
        await p.close();
        // Also run full BaseOlxScraper.extractListings ($$eval) under tsx against routed local HTML!
        const origNewPage = b.newPage.bind(b);
        const routedBrowser = new Proxy(b, {
          get(target, prop, receiver) {
            if (prop === 'newPage') {
              return async (...args) => {
                const page = await origNewPage(...args);
                await page.route('**/*', async route => {
                  await route.fulfill({
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                    body: \`<html><body>
                      <span data-testid="total-count">1 anúncio</span>
                      <div data-cy="l-card">
                        <a href="/d/anuncio/bike-IDabc123.html">
                          <div data-testid="ad-card-title"><h4><style>.css-x{}</style>Bike TSX</h4></div>
                        </a>
                        <p data-testid="ad-price">120 €<span>Negociável</span></p>
                        <p data-testid="location-date">Alhadas - Para o topo a 29 de dezembro de 2026</p>
                        <img src="/app/static/media/no_thumbnail.abc.svg" data-src="https://cdn.olx.pt/card.jpg" />
                      </div>
                    </body></html>\`,
                  });
                });
                return page;
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
        const scraper = new OLXPTScraper(routedBrowser);
        const search = await scraper.scrape({ domain: 'olx.pt', query: 'bike' });
        out.card = search.success ? search.data.listings[0] : { error: search.error.message };
        console.log(JSON.stringify(out));
      } finally {
        await b.close();
      }
    })().catch(err => {
      console.error(err);
      process.exit(1);
    });
  `;
  const stdout = execFileSync(process.execPath, [tsxCli, '-e', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  }).trim();
  const parsed = JSON.parse(stdout);
  check(
    'tsx + Chromium serialization (all 5 dom-extractors + BaseOlxScraper $$eval without __name error)',
    parsed.clean === 'Bike Title' &&
      parsed.desc === 'Line 1\nLine 2\nSpecs\n16GB' &&
      parsed.price === '30 €' &&
      parsed.loc === 'Lisboa, Lumiar' &&
      Array.isArray(parsed.imgs) &&
      parsed.imgs[0] === 'https://cdn.olx.pt/1.jpg' &&
      parsed.card?.title === 'Bike TSX' &&
      parsed.card?.price === '120 €' &&
      parsed.card?.location === 'Alhadas' &&
      parsed.card?.imageUrl === 'https://cdn.olx.pt/card.jpg',
    stdout
  );
} catch (err) {
  check('tsx + Chromium serialization', false, err instanceof Error ? err.message : String(err));
}

const realBrowser = await chromium.launch({ headless: true });

try {
  const directNet = await detectChromiumCanReachInternet(realBrowser);
  const { wrapped: bridgedBrowser, trackedRawNoThumbnails } = wrapBrowserWithLiveFetch(realBrowser);
  const browser = directNet ? realBrowser : bridgedBrowser;
  console.log(
    `\nNetwork mode: ${directNet ? 'direct Chromium' : 'Node fetch() bridge inside real Chromium'}`
  );

  const factory = new OlxScraperFactory(browser);
  const pt = factory.createScraper('olx.pt');

  console.log('\n=== 1. OLX.pt DISTANCE & LOCATION FIXES ===');
  const ptDistanceCases = [
    {
      name: 'PT Guarda + 50km robô',
      filters: { query: 'robô', location: 'Guarda', distance: 50, limit: 5 },
    },
    {
      name: 'PT Guarda + 50km bicicleta',
      filters: { query: 'bicicleta', location: 'Guarda', distance: 50, limit: 5 },
    },
    {
      name: 'PT Lisboa + 30km bicicleta',
      filters: { query: 'bicicleta', location: 'Lisboa', distance: 30, limit: 5 },
    },
    {
      name: 'PT Lisboa + 200km bicicleta',
      filters: { query: 'bicicleta', location: 'Lisboa', distance: 200, limit: 5 },
    },
    {
      name: 'PT Évora + 30km bicicleta (diacritics)',
      filters: { query: 'bicicleta', location: 'Évora', distance: 30, limit: 5 },
    },
    {
      name: 'PT Castelo Branco + 30km bicicleta',
      filters: { query: 'bicicleta', location: 'Castelo Branco', distance: 30, limit: 5 },
    },
    {
      name: 'PT Barreiro (municipality alias)',
      filters: { location: 'Barreiro', limit: 5 },
    },
    {
      name: 'PT vila-franca-de-xira (kebab-case)',
      filters: { location: 'vila-franca-de-xira', limit: 5 },
    },
    {
      name: 'PT Porto + 30km bicicleta',
      filters: { query: 'bicicleta', location: 'Porto', distance: 30, limit: 5 },
    },
    {
      name: 'PT Sintra + 30km bicicleta',
      filters: { query: 'bicicleta', location: 'Sintra', distance: 30, limit: 5 },
    },
    {
      name: 'PT Bragança + 30km',
      filters: { location: 'Bragança', distance: 30, limit: 5 },
    },
    {
      name: 'PT Faro + 30km + category tecnologia-e-informatica',
      filters: { category: 'tecnologia-e-informatica', location: 'Faro', distance: 30, limit: 5 },
    },
    {
      name: 'PT Guarda plain (district-wide)',
      filters: { query: 'bicicleta', location: 'Guarda', limit: 5 },
    },
  ];

  for (const tc of ptDistanceCases) {
    const r = await pt.scrape(tc.filters);
    check(
      tc.name,
      r.success && r.data.totalCount > 0 && r.data.listings.length > 0,
      r.success
        ? `total=${r.data.totalCount}, got=${r.data.listings.length}, sampleLoc=${JSON.stringify(r.data.listings[0]?.location)}`
        : `ERR: ${r.error.message}`
    );
    if (r.success) {
      r.data.listings.forEach((l, i) => assertCleanListing(`${tc.name}[${i}]`, l, false));
    }
  }

  console.log('\n=== 2. OLX.pt ALL FILTERS & NO-THUMBNAIL CHECK ===');
  {
    const r = await pt.scrape({
      query: 'bicicleta',
      sellerType: 'private',
      excludePromoted: true,
      limit: 8,
    });
    check(
      'PT sellerType=private + excludePromoted=true',
      r.success &&
        r.data.listings.length > 0 &&
        r.data.listings.every(l => l.isBusiness === false && l.isPromoted === false),
      r.success ? `got=${r.data.listings.length}` : r.error.message
    );
    if (r.success) r.data.listings.forEach((l, i) => assertCleanListing(`PT private[${i}]`, l));
  }
  {
    const now = Date.now();
    const r = await pt.scrape({ query: 'bicicleta', postedWithin: 48, limit: 8 });
    const allWithin =
      r.success &&
      r.data.listings.length > 0 &&
      r.data.listings.every(l => {
        const ts = l.createdAt ? Date.parse(String(l.createdAt)) : NaN;
        return Number.isFinite(ts) && ts >= now - 48 * 3600 * 1000 - 5 * 60 * 1000;
      });
    check('PT postedWithin=48', allWithin, r.success ? `got=${r.data.listings.length}` : r.error.message);
    if (r.success) r.data.listings.forEach((l, i) => assertCleanListing(`PT posted[${i}]`, l));
  }
  {
    const r = await pt.scrape({ query: 'bicicleta', negotiableOnly: true, limit: 8 });
    check(
      'PT negotiableOnly=true',
      r.success && r.data.listings.length > 0 && r.data.listings.every(l => l.negotiable === true),
      r.success ? `got=${r.data.listings.length}` : r.error.message
    );
    if (r.success) r.data.listings.forEach((l, i) => assertCleanListing(`PT neg[${i}]`, l));
  }
  {
    const r = await pt.scrape({ query: 'bicicleta', shippingOnly: true, limit: 8 });
    check(
      'PT shippingOnly=true',
      r.success && r.data.listings.length > 0 && r.data.listings.every(l => l.hasShipping === true),
      r.success ? `got=${r.data.listings.length}` : r.error.message
    );
    if (r.success) r.data.listings.forEach((l, i) => assertCleanListing(`PT ship[${i}]`, l));
  }
  {
    const r = await pt.scrape({ query: 'bicicleta', photosOnly: true, limit: 8 });
    check(
      'PT photosOnly=true',
      r.success && r.data.listings.length > 0 && r.data.listings.every(l => (l.photoCount ?? 0) >= 1),
      r.success ? `got=${r.data.listings.length}` : r.error.message
    );
    if (r.success) r.data.listings.forEach((l, i) => assertCleanListing(`PT photos[${i}]`, l));
  }
  {
    const r = await pt.scrape({
      query: 'bicicleta',
      sortBy: 'price-asc',
      excludePromoted: true,
      limit: 8,
    });
    const prices = r.success
      ? r.data.listings.map(l => l.priceValue).filter(v => typeof v === 'number')
      : [];
    const sorted = prices.length >= 2 && prices.every((v, idx) => idx === 0 || v >= prices[idx - 1]);
    check(
      'PT sortBy=price-asc + excludePromoted=true',
      r.success && sorted,
      r.success ? `prices=${JSON.stringify(prices.slice(0, 6))}` : r.error.message
    );
    if (r.success) r.data.listings.forEach((l, i) => assertCleanListing(`PT asc[${i}]`, l));
  }
  {
    const r = await pt.scrape({
      category: 'tecnologia-e-informatica',
      attributes: { filter_float_price: ['100', '500'] },
      limit: 8,
    });
    const inRange =
      r.success &&
      r.data.listings.length > 0 &&
      r.data.listings.every(
        l => l.priceValue === undefined || (l.priceValue >= 100 && l.priceValue <= 500)
      );
    check(
      'PT attributes range [100, 500]',
      inRange,
      r.success ? `got=${r.data.listings.length}` : r.error.message
    );
    if (r.success) r.data.listings.forEach((l, i) => assertCleanListing(`PT attr[${i}]`, l));
  }
  {
    const before = trackedRawNoThumbnails.count;
    const r = await pt.scrape({ query: 'explicações', limit: 20 });
    const omittedCount = r.success ? r.data.listings.filter(l => !('imageUrl' in l)).length : 0;
    check(
      'PT no-thumbnail cards cleanly omit imageUrl',
      r.success && r.data.listings.length > 0,
      r.success
        ? `got=${r.data.listings.length}, omittedImageUrl=${omittedCount}, rawNoThumbPages=${trackedRawNoThumbnails.count - before}`
        : r.error.message
    );
    if (r.success) r.data.listings.forEach((l, i) => assertCleanListing(`PT noThumb[${i}]`, l));
  }

  console.log('\n=== 3. ALL 5 DOMAINS: CATEGORY FILTERS, DISTANCE, ALIASES, SHIPPING, NEGOTIABLE DETAILS ===');
  const catTool = new GetCategoryFiltersTool();
  const domains = [
    {
      domain: 'olx.pt',
      category: 'tecnologia-e-informatica',
      searches: [{ name: 'PT negotiable detail source', filters: { query: 'bicicleta', negotiableOnly: true, limit: 5 } }],
    },
    {
      domain: 'olx.pl',
      category: 'elektronika',
      searches: [
        { name: 'PL Warszawa + 30km rower', filters: { query: 'rower', location: 'Warszawa', distance: 30, limit: 5 } },
        { name: 'PL Gorzów Wielkopolski (alias)', filters: { location: 'Gorzów Wielkopolski', limit: 5 } },
        { name: 'PL shippingOnly=true', filters: { query: 'rower', shippingOnly: true, limit: 5 } },
        { name: 'PL negotiableOnly=true', filters: { query: 'rower', negotiableOnly: true, limit: 5 } },
      ],
    },
    {
      domain: 'olx.bg',
      category: 'elektronika',
      searches: [
        { name: 'BG София + 30km велосипед', filters: { query: 'велосипед', location: 'София', distance: 30, limit: 5 } },
        { name: 'BG Русе (Cyrillic transliteration)', filters: { location: 'Русе', limit: 5 } },
        { name: 'BG shippingOnly=true', filters: { query: 'велосипед', shippingOnly: true, limit: 5 } },
      ],
    },
    {
      domain: 'olx.ro',
      category: 'electronice-si-electrocasnice',
      searches: [
        { name: 'RO București + 30km bicicleta', filters: { query: 'bicicleta', location: 'București', distance: 30, limit: 5 } },
        { name: 'RO Braşov (cedilla diacritics)', filters: { location: 'Braşov', limit: 5 } },
        { name: 'RO shippingOnly=true', filters: { query: 'bicicleta', shippingOnly: true, limit: 5 } },
        { name: 'RO negotiableOnly=true', filters: { query: 'bicicleta', negotiableOnly: true, limit: 5 } },
      ],
    },
    {
      domain: 'olx.ua',
      category: 'elektronika',
      searches: [
        { name: 'UA Київ + 30km велосипед', filters: { query: 'велосипед', location: 'Київ', distance: 30, limit: 5 } },
        { name: 'UA Вінниця (oblast alias)', filters: { location: 'Вінниця', limit: 5 } },
        { name: 'UA Полтава (Cyrillic transliteration)', filters: { location: 'Полтава', limit: 5 } },
        { name: 'UA shippingOnly=true', filters: { query: 'велосипед', shippingOnly: true, limit: 5 } },
      ],
    },
  ];

  for (const dm of domains) {
    const catRes = await catTool.execute({ domain: dm.domain, category: dm.category });
    const catData = catRes.success ? catRes.data : null;
    check(
      `${dm.domain} getCategoryFilters(${dm.category})`,
      catRes.success && Boolean(catData?.category?.id) && (catData?.filters?.length ?? 0) > 0,
      catRes.success ? `id=${catData.category.id}, filters=${catData.filters.length}` : catRes.error.message
    );

    const scraper = factory.createScraper(dm.domain);
    let detailCandidate = null;
    for (const s of dm.searches) {
      const r = await scraper.scrape(s.filters);
      const shippingOk =
        !s.filters.shippingOnly || (r.success && r.data.listings.every(l => l.hasShipping === true));
      check(
        s.name,
        r.success && r.data.totalCount > 0 && r.data.listings.length > 0 && shippingOk,
        r.success
          ? `total=${r.data.totalCount}, got=${r.data.listings.length}, sampleLoc=${JSON.stringify(r.data.listings[0]?.location)}`
          : `ERR: ${r.error.message}`
      );
      if (r.success) {
        r.data.listings.forEach((l, i) => assertCleanListing(`${s.name}[${i}]`, l, false));
        const neg = r.data.listings.find(
          l => l.negotiable && Boolean(l.price) && l.url.includes(dm.domain)
        );
        if (neg) detailCandidate = neg;
        else if (!detailCandidate) {
          detailCandidate = r.data.listings.find(
            l => Boolean(l.price) && l.url.includes(dm.domain)
          );
        }
      }
    }

    if (detailCandidate) {
      const det = await scraper.getListingDetails(detailCandidate.id);
      check(
        `${dm.domain} getListingDetails (${detailCandidate.id}, neg=${Boolean(detailCandidate.negotiable)})`,
        det.success && Boolean(det.data.title) && Boolean(det.data.price),
        det.success
          ? `price=${JSON.stringify(det.data.price)}, loc=${JSON.stringify(det.data.location)}`
          : `ERR: ${det.error.message}`
      );
      if (det.success) assertCleanListing(`${dm.domain} detail`, det.data, true);

      // A fresh factory has an empty URL cache, as after a server restart.
      const cold = new OlxScraperFactory(browser).createScraper(dm.domain);
      const coldDet = await cold.getListingDetails(detailCandidate.id);
      check(
        `${dm.domain} cold getListingDetails (${detailCandidate.id}) resolves the canonical URL`,
        coldDet.success &&
          coldDet.data.title === (det.success ? det.data.title : undefined) &&
          new URL(coldDet.data.url).pathname === new URL(detailCandidate.url).pathname,
        coldDet.success ? coldDet.data.url : `ERR: ${coldDet.error.message}`
      );

      if (dm.domain === 'olx.pt') {
        const trimmed = await scraper.getListingDetails(detailCandidate.id, undefined, {
          includeImages: false,
          includeSellerInfo: false,
        });
        check(
          'PT getListingDetails includeImages=false & includeSellerInfo=false omit own properties',
          trimmed.success &&
            !('images' in trimmed.data) &&
            !('imageUrl' in trimmed.data) &&
            !('seller' in trimmed.data),
          trimmed.success ? 'own properties omitted' : trimmed.error.message
        );

        // One domain only: the other sites start answering 403 to this many requests.
        const unknown = await cold.getListingDetails('zzzzzzzz9');
        check(
          'PT cold getListingDetails rejects an unknown ID',
          !unknown.success && /HTTP 404/.test(unknown.error.message),
          unknown.success ? `UNEXPECTED ${unknown.data.url}` : unknown.error.message
        );
      }
    }
  }

  console.log('\n=== 4. NEGATIVE CHECKS (REGION+DISTANCE, 404 SLUG, SLASH LOCATION) ===');
  {
    const pl = factory.createScraper('olx.pl');
    const reg = await pl.scrape({ location: 'mazowieckie', distance: 30, limit: 5 });
    check(
      'PL region (mazowieckie) + distance=30 returns actionable error',
      !reg.success && /city-level location slug/i.test(reg.error.message),
      reg.success ? `UNEXPECTED total=${reg.data.totalCount}` : reg.error.message
    );

    const bad = await pt.scrape({ location: 'definitely-not-a-real-city-xyz123', limit: 5 });
    check(
      'PT invalid location slug fails fast on HTTP 404',
      !bad.success && /HTTP 404/i.test(bad.error.message),
      bad.success ? `UNEXPECTED total=${bad.data.totalCount}` : bad.error.message
    );

    const slash = await pt.scrape({ location: 'lisboa/cascais', limit: 5 });
    check(
      'PT slash-qualified location rejected cleanly',
      !slash.success && /without "\/"/i.test(slash.error.message),
      slash.success ? 'UNEXPECTED SUCCESS' : slash.error.message
    );
  }

  console.log('\n=== 5. END-TO-END HTTP MCP TRANSPORT CHECK ===');
  {
    const mcpServer = new OLXMCPServer({ name: 'olx-mcp', version: '1.2.0' });
    mcpServer.browser = browser;
    mcpServer.scraperFactory = factory;
    mcpServer.registry.clear();
    mcpServer.registry
      .register(new SearchListingsTool(factory))
      .register(new GetListingDetailsTool(factory))
      .register(new GetCategoryFiltersTool());
    mcpServer.cachedTools = mcpServer.buildToolListings();

    const httpHandle = await startHttpServer(
      signal => mcpServer.createProtocolServer(signal),
      { host: '127.0.0.1', port: 0, isHealthy: () => mcpServer.isHealthy() }
    );
    try {
      const base = `http://127.0.0.1:${httpHandle.address.port}`;
      const rpc = async (method, params = {}, id = 1) => {
        const res = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2025-06-18',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
        return { status: res.status, body: await res.json() };
      };

      const health = await fetch(`${base}/health`);
      check('HTTP MCP /health', health.status === 200, `status=${health.status}`);

      const init = await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'verify-live', version: '1.0.0' },
      });
      check('HTTP MCP initialize', init.status === 200 && Boolean(init.body?.result?.serverInfo));

      const listed = await rpc('tools/list', {}, 2);
      const tools = listed.body?.result?.tools ?? [];
      const searchTool = tools.find(t => t.name === 'searchListings');
      check(
        'HTTP MCP tools/list documents sortBy promoted note, distance, and location',
        /excludePromoted/i.test(searchTool?.description || '') &&
          /excludePromoted/i.test(searchTool?.inputSchema?.properties?.sortBy?.description || '') &&
          /city/i.test(searchTool?.inputSchema?.properties?.distance?.description || '') &&
          /city/i.test(searchTool?.inputSchema?.properties?.location?.description || '')
      );

      const searchRpc = await rpc(
        'tools/call',
        {
          name: 'searchListings',
          arguments: { domain: 'olx.pt', query: 'robô', location: 'Guarda', distance: 50, limit: 3 },
        },
        3
      );
      const searchPayload = JSON.parse(searchRpc.body?.result?.content?.[0]?.text || 'null');
      check(
        'HTTP MCP searchListings(olx.pt Guarda+50km robô)',
        searchRpc.status === 200 &&
          !searchRpc.body?.result?.isError &&
          searchPayload?.totalCount > 0 &&
          searchPayload?.listings?.length > 0,
        searchPayload ? `total=${searchPayload.totalCount}` : 'empty'
      );
      if (searchPayload?.listings) {
        searchPayload.listings.forEach((l, i) => assertCleanListing(`MCP search[${i}]`, l, false));
      }

      const catRpc = await rpc(
        'tools/call',
        {
          name: 'getCategoryFilters',
          arguments: { domain: 'olx.pt', category: 'tecnologia-e-informatica' },
        },
        4
      );
      const catPayload = JSON.parse(catRpc.body?.result?.content?.[0]?.text || 'null');
      check(
        'HTTP MCP getCategoryFilters(olx.pt tecnologia-e-informatica)',
        catRpc.status === 200 &&
          !catRpc.body?.result?.isError &&
          String(catPayload?.category?.id) === '11'
      );
    } finally {
      await httpHandle.close();
    }
  }
} finally {
  await realBrowser.close();
}

console.log('\n========================================');
if (failures.length === 0) {
  console.log('ALL LIVE 5-DOMAIN, TSX & HTTP MCP CHECKS PASSED WITH 0 FAILURES!');
  process.exit(0);
} else {
  console.error(`TOTAL FAILURES: ${failures.length}`);
  for (const f of failures) console.error('  -', f);
  process.exit(1);
}
