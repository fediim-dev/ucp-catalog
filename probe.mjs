// Probe candidates/*.txt for /.well-known/ucp and build catalog.json and catalog.csv.
// Run: node probe.mjs        (rebuild outputs only: --build; self-check: --selftest)
import assert from 'node:assert';
import { appendFileSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';

const DIR = new URL('.', import.meta.url);
const CONCURRENCY = 30; // ponytail: global limit; hosted platforms throttle by IP, lower it if many 429s

/** Returns the catalog fields of a UCP profile body, or null if it is not a UCP profile. */
export function parseProfile(text) {
  let u;
  try { u = JSON.parse(text)?.ucp; } catch { return null; }
  if (!u || typeof u !== 'object' || !(u.services || u.capabilities)) return null;
  const entries = (o) => Object.entries(o ?? {}).flatMap(([name, v]) => [v].flat().map((e) => ({ name, ...e })));
  const uniq = (a) => [...new Set(a.filter((x) => typeof x === 'string' && x))].sort();
  const services = entries(u.services);
  return {
    version: String(u.version ?? ''),
    services: uniq(services.map((s) => s.name)),
    transports: uniq(services.flatMap((s) => s.transport ?? ['rest', 'mcp', 'a2a', 'embedded'].filter((t) => s[t]))),
    endpoints: uniq(services.map((s) => s.endpoint)),
    capabilities: uniq(entries(u.capabilities).map((c) => c.name)),
    paymentHandlers: uniq(Object.keys(u.payment_handlers ?? {})),
  };
}

/** First ~1 MB of a response body; the rest is never downloaded. */
async function readCapped(r) {
  const chunks = [];
  let size = 0;
  for await (const c of r.body ?? []) {
    chunks.push(c);
    if ((size += c.length) > 1_000_000) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** "shop" if the profile declares any shopping service or capability, "empty profile" if it declares nothing, else "other service". */
export function typeOf({ services, capabilities }) {
  const declared = [...services, ...capabilities];
  if (!declared.length) return 'empty profile';
  return declared.some((n) => /^(dev\.ucp|google\.commerce)\.shopping(\.|$)/.test(n)) ? 'shop' : 'other service';
}

async function probe(domain) {
  let status = 'unreachable';
  for (const host of domain.startsWith('www.') ? [domain] : [domain, `www.${domain}`]) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await fetch(`https://${host}/.well-known/ucp`, {
          headers: { 'user-agent': 'ucp-catalog-probe/1.0', accept: 'application/json' },
          signal: AbortSignal.timeout(15000),
        });
        if (r.status === 429) {
          status = 'throttled';
          await r.body?.cancel();
          await new Promise((ok) => setTimeout(ok, 5000 * (attempt + 1)));
          continue;
        }
        let profile = null;
        if (r.ok) profile = parseProfile(await readCapped(r));
        else await r.body?.cancel();
        const platform = /shopify/i.test(r.headers.get('powered-by') ?? '') ? 'Shopify'
          : r.headers.has('x-wix-request-id') ? 'Wix' : '';
        if (profile) return { domain, status: 'ucp', platform, language: r.headers.get('content-language') ?? '', profileUrl: r.url, ...profile };
        status = r.status === 403 || r.status === 401 ? 'blocked' : 'no-profile';
      } catch { /* DNS, TLS or timeout: try the next host */ }
      break;
    }
  }
  return { domain, status };
}

const csvCell = (v) => {
  const s = [v].flat().join(' ');
  return `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
};

async function main() {
  const regions = new Map();
  for (const f of readdirSync(new URL('candidates/', DIR)).filter((f) => f.endsWith('.txt'))) {
    for (const line of readFileSync(new URL(`candidates/${f}`, DIR), 'utf8').split('\n')) {
      const d = line.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
      if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) && !regions.has(d)) regions.set(d, f.replace('.txt', ''));
    }
  }
  // results.jsonl is the checkpoint: a rerun skips what it holds, except throttled domains.
  const log = new URL('results.jsonl', DIR);
  const done = new Map();
  for (const line of existsSync(log) ? readFileSync(log, 'utf8').split('\n') : []) {
    try { const r = JSON.parse(line); done.set(r.domain, r); } catch { /* blank or cut-off line */ }
  }
  const queue = (process.argv.includes('--build') ? [] : [...regions.keys()]).filter((d) => !done.has(d) || done.get(d).status === 'throttled').reverse();
  const total = queue.length;
  let n = 0;
  if (existsSync(log)) appendFileSync(log, '\n');
  console.log(`probing ${total} domains, ${done.size} already done`);
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (let d; (d = queue.pop()); ) {
      const r = { region: regions.get(d), ...(await probe(d)) };
      done.set(d, r);
      appendFileSync(log, `${JSON.stringify(r)}\n`);
      if (++n % 1000 === 0) console.log(`${n}/${total}`);
    }
  }));

  const results = [...done.values()];
  const counts = {};
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  // enrich.jsonl (written by enrich.mjs) adds the descriptive columns; shops without a row leave them empty.
  const extra = new Map();
  const more = new URL('enrich.jsonl', DIR);
  for (const line of existsSync(more) ? readFileSync(more, 'utf8').split('\n') : []) {
    try { const r = JSON.parse(line); extra.set(r.domain, r); } catch { /* blank or cut-off line */ }
  }
  const shops = results.filter((r) => r.status === 'ucp').sort((a, b) => a.domain.localeCompare(b.domain))
    .map(({ region, ...r }) => ({ ...r, type: typeOf(r), list: region, ...extra.get(r.domain) }));
  const meta = { generated: new Date().toISOString(), probed: results.length, counts };
  writeFileSync(new URL('catalog.json', DIR), JSON.stringify({ ...meta, shops }, null, 1));
  const cols = ['domain', 'type', 'description', 'category', 'offeredProducts', 'country', 'region', 'delivery', 'list', 'platform', 'language', 'version', 'services', 'transports', 'capabilities', 'paymentHandlers', 'endpoints', 'profileUrl'];
  writeFileSync(new URL('catalog.csv', DIR), [cols.join(','), ...shops.map((s) => cols.map((c) => csvCell(s[c])).join(','))].join('\n'));
  writeFileSync(new URL('misses.txt', DIR), results.filter((r) => r.status !== 'ucp').map((r) => `${r.status}\t${r.domain}`).sort().join('\n'));
  const types = {};
  for (const s of shops) types[s.type] = (types[s.type] ?? 0) + 1;
  console.log(meta, types);
}

if (process.argv.includes('--selftest')) {
  const p = parseProfile(JSON.stringify({ ucp: { version: 'v', services: { 'dev.ucp.shopping': [{ transport: 'mcp', endpoint: 'https://x/mcp' }] }, capabilities: { 'dev.ucp.shopping.checkout': [{}] }, payment_handlers: { 'a.pay': [] } } }));
  assert.deepStrictEqual([p.services, p.transports, p.capabilities, p.paymentHandlers], [['dev.ucp.shopping'], ['mcp'], ['dev.ucp.shopping.checkout'], ['a.pay']]);
  // 2026-01 shape: capabilities as an array of { name }, service transports as keys
  const old = parseProfile(JSON.stringify({ ucp: { services: { 'dev.ucp.shopping': { rest: {} } }, capabilities: [{ name: 'dev.ucp.shopping.order' }] } }));
  assert.deepStrictEqual([old.transports, old.capabilities], [['rest'], ['dev.ucp.shopping.order']]);
  assert.deepStrictEqual([
    typeOf(p),
    typeOf({ services: ['google.commerce.shopping'], capabilities: [] }),
    typeOf({ services: [], capabilities: [] }),
    typeOf({ services: ['net.example.quote'], capabilities: [] }),
  ], ['shop', 'shop', 'empty profile', 'other service']);
  assert.strictEqual(parseProfile('<html>'), null);
  assert.strictEqual(parseProfile('{"ok":1}'), null);
  assert.strictEqual(csvCell('=1'), '"\'=1"');
  console.log('selftest ok');
} else {
  await main();
}
