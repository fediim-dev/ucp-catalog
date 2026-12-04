// Add description, category, products, country, region and delivery to each shop in catalog.json.
// Writes enrich.jsonl (resumable); merge it with: node probe.mjs --build
// Run: node enrich.mjs        (self-check: node enrich.mjs --selftest)
import assert from 'node:assert';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const DIR = new URL('.', import.meta.url);
const CONCURRENCY = 6; // low on purpose: hosted platforms throttle by IP

const REGIONS = {
  'Central & Eastern Europe': 'AL BA BG BY CZ EE HR HU LT LV MD ME MK PL RO RS RU SI SK UA XK',
  'Western & Northern Europe': 'AT BE CH DE DK FI FR GB IE IS LI LU MC NL NO SE',
  'Southern Europe': 'CY ES GR IT MT PT',
  'North America': 'CA US',
  'Latin America': 'AR BO BR CL CO CR DO EC GT HN MX NI PA PE PR PY SV UY VE',
  'Asia-Pacific': 'AU BD CN HK ID IN JP KH KR LK MY NP NZ PH PK SG TH TW VN',
  'Middle East & Africa': 'AE BH DZ EG GH IL JO KE KW LB MA NG OM QA SA TN TR ZA',
};
// Country-code domains used as generic names say nothing about the shop's country.
const GENERIC_TLDS = new Set(['ai', 'cc', 'co', 'fm', 'gg', 'io', 'la', 'me', 'sh', 'to', 'tv', 'ws']);
// Most keyword hits wins. Matched against product types, then title and description.
const CATEGORIES = [
  ['Pets', /\b(pets?|dog|cat food|zv[ií]řat|chovatel|zoolog)/i],
  ['Beauty & personal care', /\b(beauty|cosmetic|skin ?care|make-?up|hair|fragrance|perfume|kosmeti|kozmeti|parf)/i],
  ['Health & supplements', /\b(supplement|vitamin|protein|nutrition|pharma|wellness|doplňky stravy|lékárn|apteka)/i],
  ['Food & drink', /\b(food|coffee|tea\b|wine|beer|spirits|chocolate|snack|grocery|potravin|káv|vín[oa])/i],
  ['Baby, kids & toys', /\b(baby|kids|children|toys?\b|dětsk|detsk|hračk|zabawk)/i],
  ['Jewellery & accessories', /\b(jewell?ery|rings?\b|necklace|earring|watches|bags?\b|šperk|biżuteria)/i],
  ['Apparel & footwear', /\b(apparel|clothing|fashion|shirt|dress|shoes?\b|sneaker|footwear|oblečení|obuv|odzież|móda)/i],
  ['Sports & outdoors', /\b(sport|fitness|outdoor|cycling|bike|fishing|hunting|camping|ski\b|kola\b|rybář)/i],
  ['Home, furniture & garden', /\b(furniture|home|decor|vases?|porcelain|kitchen|bedding|garden|nábytek|zahrad|domácnost|meble)/i],
  ['Electronics', /\b(electronic|computer|phone|audio|camera|gaming|elektro)/i],
  ['Books, art & hobby', /\b(book|art\b|craft|hobby|music|stationery|knih|książk)/i],
  ['Automotive', /\b(automotive|car parts|motorcycle|vehicle|autodíl)/i],
];

const clean = (s) => String(s ?? '')
  .replace(/&(amp|quot|apos|lt|gt|nbsp|#\d+|#x[\da-f]+);/gi, (m, e) => {
    if (e[0] !== '#') return { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' }[e.toLowerCase()];
    const n = Number(e[1].toLowerCase() === 'x' ? `0${e.slice(1)}` : e.slice(1));
    return n <= 0x10ffff ? String.fromCodePoint(n) : m;
  })
  .replace(/\s+/g, ' ').trim().slice(0, 300);
const regionOf = (cc) => Object.keys(REGIONS).find((k) => REGIONS[k].split(' ').includes(cc)) ?? '';
const categoryOf = (...texts) => {
  for (const t of texts) {
    const [name, hits] = CATEGORIES.map(([n, re]) => [n, t.match(new RegExp(re, 'gi'))?.length ?? 0]).sort((a, b) => b[1] - a[1])[0];
    if (hits) return name;
  }
  return '';
};

/** Description and country read from a home page; empty strings where the page does not say. */
export function parseHome(html) {
  const meta = (name) => {
    for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
      if (new RegExp(`(name|property)=["']${name}["']`, 'i').test(tag)) return tag.match(/content=(["'])(.*?)\1/is)?.[2] ?? '';
    }
    return '';
  };
  return {
    title: clean(html.match(/<title[^>]*>(.*?)<\/title>/is)?.[1]),
    description: clean(meta('description') || meta('og:description')),
    country: html.match(/"addressCountry"\s*:\s*"([A-Z]{2})"/)?.[1] ?? '',
  };
}

/** Delivery methods a UCP profile declares for its fulfillment capability, e.g. "pickup; shipping". */
export function deliveryOf(profile) {
  const found = new Set();
  const walk = (v) => {
    if (typeof v === 'string') { if (/^(shipping|pickup|digital)$/.test(v)) found.add(v); }
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  for (const c of [profile?.ucp?.capabilities?.['dev.ucp.shopping.fulfillment']].flat()) walk(c?.config);
  return [...found].sort().join('; ');
}

async function get(url) {
  try {
    const r = await fetch(url, { headers: { 'user-agent': 'ucp-catalog-probe/1.0' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) { await r.body?.cancel(); return ''; }
    const chunks = [];
    let size = 0;
    for await (const c of r.body) { chunks.push(c); if ((size += c.length) > 2_000_000) break; }
    return Buffer.concat(chunks).toString('utf8');
  } catch { return ''; }
}
const json = (text) => { try { return JSON.parse(text); } catch { return null; } };

async function enrich(shop) {
  const origin = new URL(shop.profileUrl).origin;
  const [html, profile] = await Promise.all([get(`https://${shop.domain}/`), get(shop.profileUrl)]);
  if (!html && !profile) return null;
  const home = parseHome(html);
  const shopify = shop.platform === 'Shopify';
  const meta = shopify ? json(await get(`${origin}/meta.json`)) : null;
  const products = shopify ? json(await get(`${origin}/products.json?limit=100`))?.products ?? [] : [];
  const types = new Map();
  for (const p of products) if (p?.product_type) types.set(p.product_type, (types.get(p.product_type) ?? 0) + 1);
  const offered = types.size
    ? [...types].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t]) => t)
    : products.slice(0, 5).map((p) => p?.title);
  const tld = shop.domain.split('.').pop();
  const fromTld = tld === 'uk' ? 'GB' : tld.length === 2 && !GENERIC_TLDS.has(tld) ? tld.toUpperCase() : '';
  const country = /^[A-Z]{2}$/.test(meta?.country) ? meta.country : home.country || fromTld;
  const description = clean(meta?.description) || home.description;
  const offeredProducts = clean(offered.filter(Boolean).join('; '));
  return {
    domain: shop.domain,
    ...(!shop.platform && html.includes('cdn.myshoptet.com') ? { platform: 'Shoptet' } : {}),
    description,
    category: categoryOf(offeredProducts, `${home.title} ${description}`),
    offeredProducts,
    country,
    region: regionOf(country),
    delivery: deliveryOf(json(profile)),
  };
}

if (process.argv.includes('--selftest')) {
  const home = parseHome('<title>Káva</title><meta content="Fresh coffee &amp; tea" name="description"><script>{"addressCountry": "CZ"}</script>');
  assert.deepStrictEqual(home, { title: 'Káva', description: 'Fresh coffee & tea', country: 'CZ' });
  assert.strictEqual(deliveryOf({ ucp: { capabilities: { 'dev.ucp.shopping.fulfillment': [{ config: { method_combinations: [['shipping', 'pickup']] } }] } } }), 'pickup; shipping');
  assert.strictEqual(deliveryOf({}), '');
  assert.strictEqual(regionOf('CZ'), 'Central & Eastern Europe');
  assert.strictEqual(categoryOf('', 'Fresh coffee'), 'Food & drink');
  assert.strictEqual(categoryOf('Perfumes; Dress; Shirt'), 'Apparel & footwear');
  assert.strictEqual(clean('&#99999999; &#x41;'), '&#99999999; A');
  console.log('selftest ok');
} else {
  const out = new URL('enrich.jsonl', DIR);
  const done = new Set();
  for (const line of existsSync(out) ? readFileSync(out, 'utf8').split('\n') : []) {
    const r = json(line);
    if (r) done.add(r.domain);
  }
  const queue = JSON.parse(readFileSync(new URL('catalog.json', DIR), 'utf8')).shops.filter((s) => !done.has(s.domain));
  const total = queue.length;
  let n = 0;
  if (existsSync(out)) appendFileSync(out, '\n');
  console.log(`enriching ${total} shops`);
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (let shop; (shop = queue.pop()); ) {
      try {
        const r = await enrich(shop);
        if (r) appendFileSync(out, `${JSON.stringify(r)}\n`);
      } catch (e) { console.log(shop.domain, e.message); }
      if (++n % 500 === 0) console.log(`${n}/${total}`);
    }
  }));
  console.log('done');
}
