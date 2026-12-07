// Serves the catalog from SQLite: the page at /, a paged JSON API at /api, and an MCP server at /mcp.
// Run: node server.mjs   (PORT, default 3000; only build catalog.db: --build-db; self-check: --selftest)
// catalog.db is built from catalog.json on start whenever catalog.json is newer.
import assert from 'node:assert';
import { existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const file = (name) => fileURLToPath(new URL(name, import.meta.url));
const COLUMNS = ['type', 'region', 'country', 'category', 'platform', 'delivery', 'version', 'list'];
const TAGS = { capability: 'capabilities', transport: 'transports', paymentHandler: 'paymentHandlers' };
const LISTS = ['services', 'transports', 'endpoints', 'capabilities', 'paymentHandlers'];

/** Writes the catalog into a new SQLite database at path and returns it open. */
export function buildDb(path, catalog) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE meta (json TEXT);
    CREATE TABLE shops (domain TEXT UNIQUE NOT NULL, ${COLUMNS.join(', ')}, description, offeredProducts, language, profileUrl, ${LISTS.join(', ')});
    ${COLUMNS.map((c) => `CREATE INDEX shops_${c} ON shops (${c});`).join('\n')}
    CREATE TABLE tags (kind TEXT, value TEXT, shop INTEGER, PRIMARY KEY (kind, value, shop)) WITHOUT ROWID;
    CREATE VIRTUAL TABLE fts USING fts5 (domain, description, offeredProducts, category, content='shops', tokenize="unicode61 remove_diacritics 2");`);
  const { shops, ...meta } = catalog;
  db.prepare('INSERT INTO meta VALUES (?)').run(JSON.stringify({ ...meta, domains: shops.length }));
  const cols = ['domain', ...COLUMNS, 'description', 'offeredProducts', 'language', 'profileUrl', ...LISTS];
  const shop = db.prepare(`INSERT INTO shops (${cols}) VALUES (${cols.map(() => '?')})`);
  const tag = db.prepare('INSERT OR IGNORE INTO tags VALUES (?, ?, ?)');
  db.exec('BEGIN');
  // Inserted in domain order, so rowid order is domain order: every filter can page by rowid without sorting.
  for (const s of shops.toSorted((a, b) => (a.domain < b.domain ? -1 : 1))) {
    const { lastInsertRowid } = shop.run(...cols.map((c) => (LISTS.includes(c) ? JSON.stringify(s[c] ?? []) : String(s[c] ?? ''))));
    for (const [kind, key] of Object.entries(TAGS)) for (const v of s[key] ?? []) tag.run(kind, v, lastInsertRowid);
  }
  db.exec("INSERT INTO fts (fts) VALUES ('rebuild'); COMMIT; ANALYZE;");
  return db;
}

/** Opens catalog.db read-only, rebuilding it first if catalog.json is newer. */
function openDb() {
  const [db, json, tmp] = [file('catalog.db'), file('catalog.json'), file('catalog.db.tmp')];
  if (!existsSync(db) || statSync(db).mtimeMs < statSync(json).mtimeMs) {
    rmSync(tmp, { force: true });
    buildDb(tmp, JSON.parse(readFileSync(json, 'utf8'))).close();
    renameSync(tmp, db);
  }
  return new DatabaseSync(db, { readOnly: true });
}

const statements = new WeakMap();
/** Prepared statements, reused per SQL text (the filter combinations are a small, fixed set). */
function prep(db, sql) {
  if (!statements.has(db)) statements.set(db, new Map());
  const cache = statements.get(db);
  if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
  return cache.get(sql);
}

const totals = new Map();
const row = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, LISTS.includes(k) ? JSON.parse(v) : v]));

/** One page of domains matching the filters: best match first when q has words, otherwise by domain. Pass nextCursor back as cursor for the next page; cursors expire when the database is rebuilt. */
export function search(db, p = {}) {
  const where = [];
  const args = [];
  for (const c of COLUMNS) if (p[c]) { where.push(`${c} = ?`); args.push(String(p[c])); }
  for (const kind of Object.keys(TAGS)) if (p[kind]) { where.push('EXISTS (SELECT 1 FROM tags WHERE kind = ? AND value = ? AND shop = shops.rowid)'); args.push(kind, String(p[kind])); }
  const words = (String(p.q ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 8);
  // Each word matches as a prefix, except single letters, which would match nearly everything.
  if (words.length) { where.push('rowid IN (SELECT rowid FROM fts WHERE fts MATCH ?)'); args.push(words.map((w) => (w.length > 1 ? `"${w}"*` : `"${w}"`)).join(' ')); }
  const filter = where.join(' AND ') || '1';
  const limit = Math.min(Math.max(Math.trunc(Number(p.limit)) || 20, 1), 100);
  // The data never changes while the server runs, so a count is computed once per filter combination.
  const key = JSON.stringify([filter, args]);
  let total = totals.get(key);
  if (total === undefined) {
    if (totals.size >= 10_000) totals.clear(); // ponytail: crude bound; an LRU if many distinct searches evict hot ones
    totals.set(key, (total = prep(db, `SELECT count(*) AS n FROM shops WHERE ${filter}`).get(...args).n));
  }
  const cursor = Math.max(Math.trunc(Number(p.cursor)) || 0, 0);
  // With words, rank by bm25 and page by offset (rank order has no stable key); otherwise page by rowid.
  const items = (words.length
    ? prep(db, `SELECT shops.rowid AS cursor, shops.* FROM shops JOIN (SELECT rowid AS r, bm25(fts) AS rank FROM fts WHERE fts MATCH ?) m ON m.r = shops.rowid WHERE ${filter} ORDER BY m.rank, shops.rowid LIMIT ? OFFSET ?`)
      .all(args.at(-1), ...args, limit + 1, cursor)
    : prep(db, `SELECT rowid AS cursor, * FROM shops WHERE ${filter} AND rowid > ? ORDER BY rowid LIMIT ?`)
      .all(...args, cursor, limit + 1)).map(row);
  const more = items.length > limit;
  if (more) items.pop();
  const nextCursor = more ? String(words.length ? cursor + limit : items.at(-1).cursor) : null;
  for (const i of items) delete i.cursor;
  return { total, items, nextCursor };
}

export const getShop = (db, domain) => {
  const r = prep(db, 'SELECT * FROM shops WHERE domain = ?').get(String(domain ?? '').toLowerCase().replace(/^www\./, ''));
  return r && row(r);
};

/** Catalog metadata, and the values each filter accepts with how many domains have each. */
export function facets(db) {
  const filters = {};
  for (const c of COLUMNS) filters[c] = prep(db, `SELECT ${c} AS value, count(*) AS count FROM shops WHERE ${c} <> '' GROUP BY 1 ORDER BY 2 DESC, 1`).all();
  for (const kind of Object.keys(TAGS)) filters[kind] = prep(db, 'SELECT value, count(*) AS count FROM tags WHERE kind = ? GROUP BY 1 ORDER BY 2 DESC, 1').all(kind);
  return { ...JSON.parse(prep(db, 'SELECT json FROM meta').get().json), filters };
}

const filterProps = {
  q: { type: 'string', description: 'Words to find in the domain, description, offered products or category; each word matches as a prefix' },
  type: { type: 'string', description: '"shop", "empty profile" or "other service"' },
  region: { type: 'string', description: 'e.g. "North America", "Central & Eastern Europe"' },
  country: { type: 'string', description: 'ISO 3166-1 alpha-2 code, e.g. "US", "CZ"' },
  category: { type: 'string', description: 'e.g. "Apparel & footwear"' },
  platform: { type: 'string', description: 'e.g. "Shopify"' },
  delivery: { type: 'string', description: 'e.g. "shipping", "pickup; shipping"' },
  version: { type: 'string', description: 'UCP version the profile declares, e.g. "2026-08-25"' },
  list: { type: 'string', description: 'Candidate list the domain came from' },
  capability: { type: 'string', description: 'Full capability name, e.g. "dev.ucp.shopping.checkout"' },
  transport: { type: 'string', description: '"mcp", "rest", "embedded" or "a2a"' },
  paymentHandler: { type: 'string', description: 'e.g. "com.google.pay"' },
  cursor: { type: 'string', description: 'nextCursor from the previous page; omit for the first page' },
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
};
const TOOLS = [
  {
    name: 'search_shops',
    description: 'Search domains (mostly online shops) that publish a Universal Commerce Protocol (UCP) profile at /.well-known/ucp. Filters combine with AND; exact values are listed by list_filter_values. Returns total, one page of items (best match first when q is given, otherwise by domain) (each with its UCP endpoints, transports and capabilities), and nextCursor while there are more pages. Category, country and region are guesses and empty for many domains.',
    inputSchema: { type: 'object', properties: filterProps },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_shop',
    description: 'Everything the catalog holds about one domain, including its UCP profile URL and endpoints.',
    inputSchema: { type: 'object', properties: { domain: { type: 'string', description: 'e.g. "example.com"' } }, required: ['domain'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_filter_values',
    description: 'When the catalog was built and how many domains it holds, and the values each search_shops filter accepts, with how many domains have each.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** Answers one MCP JSON-RPC message; null for notifications. */
export function mcp(db, msg) {
  const { id, method, params } = msg ?? {};
  if (id === undefined || id === null) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const text = (value, isError = false) => ok({ content: [{ type: 'text', text: JSON.stringify(value) }], isError });
  if (method === 'initialize') {
    return ok({
      protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'ucp-catalog', version: '1.0.0' },
      instructions: 'Finds domains that support the Universal Commerce Protocol. Call list_filter_values for valid filter values, then search_shops.',
    });
  }
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: TOOLS });
  if (method === 'tools/call') {
    const a = params?.arguments ?? {};
    if (params?.name === 'search_shops') return text(search(db, a));
    if (params?.name === 'list_filter_values') return text(facets(db));
    if (params?.name === 'get_shop') {
      const s = getShop(db, a.domain);
      return s ? text(s) : text({ error: `${a.domain} is not in the catalog` }, true);
    }
    return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${params?.name}` } };
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

function send(req, res, status, body, type = 'application/json; charset=utf-8', cache = 'no-store') {
  // ponytail: synchronous gzip, fine for pages of at most 100 domains; stream it if responses grow
  const gzip = body.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
  res.writeHead(status, { 'content-type': type, 'cache-control': cache, vary: 'accept-encoding', ...(gzip && { 'content-encoding': 'gzip' }) });
  res.end(gzip ? gzipSync(body) : body);
}

function serve() {
  const db = openDb();
  const page = readFileSync(file('index.html'));
  // Visitor statistics (analytics.js), served from this origin so the page loads no other company's script.
  const scripts = { '/analytics.js': readFileSync(file('analytics.js')), '/vendor/posthog/posthog.js': readFileSync(file('vendor/posthog/posthog.js')) };
  const facetsJson = JSON.stringify(facets(db));
  // The UCP platform profile that Aboard's hub sends as its UCP-Agent (https://<host>/profiles/aboard.json).
  // Not at /.well-known/ucp: that path is where shops publish business profiles, and this one is not a shop's.
  const profile = readFileSync(file('platform-profile.json'));
  const CACHE = 'public, max-age=300';
  createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // One line per request, path only (no query string, so searches stay private).
    res.on('finish', () => console.log(req.method, url.pathname, res.statusCode, (req.headers['user-agent'] || '-').slice(0, 80), 'ae=' + (req.headers['accept-encoding'] || '-')));
    const json = (v, cache) => send(req, res, 200, JSON.stringify(v), undefined, cache);
    try {
      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
        let body = '';
        for await (const chunk of req) if ((body += chunk).length > 100_000) return send(req, res, 413, '{}');
        let msg;
        try { msg = JSON.parse(body); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
        const out = Array.isArray(msg) ? msg.map((m) => mcp(db, m)).filter(Boolean) : mcp(db, msg);
        if (!out || out.length === 0) { res.writeHead(202).end(); return; }
        return json(out);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET' }).end(); return; }
      if (url.pathname === '/') return send(req, res, 200, page, 'text/html; charset=utf-8', 'no-cache');
      if (scripts[url.pathname]) return send(req, res, 200, scripts[url.pathname], 'text/javascript; charset=utf-8', CACHE);
      if (url.pathname === '/api/shops') return json(search(db, Object.fromEntries(url.searchParams)), CACHE);
      if (url.pathname === '/profiles/aboard.json') {
        // Never compressed: some agents' HTTP clients cannot decode gzip/br/zstd.
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': CACHE, 'content-length': profile.length });
        return res.end(req.method === 'HEAD' ? undefined : profile);
      }
      if (url.pathname === '/api/facets') return send(req, res, 200, facetsJson, undefined, CACHE);
      if (url.pathname.startsWith('/api/shops/')) {
        const s = getShop(db, decodeURIComponent(url.pathname.slice(11)));
        return s ? json(s, CACHE) : send(req, res, 404, '{"error":"not found"}');
      }
      send(req, res, 404, '{"error":"not found"}');
    } catch (e) {
      console.error(e);
      if (!res.headersSent) send(req, res, 500, '{"error":"internal error"}');
    }
  }).listen(Number(process.env.PORT) || 3000, () => console.log(`listening on ${Number(process.env.PORT) || 3000}`));
  process.on('SIGTERM', () => process.exit(0));
}

if (process.argv.includes('--selftest')) {
  const shop = (domain, extra) => ({ domain, type: 'shop', transports: ['mcp'], capabilities: ['dev.ucp.shopping.checkout'], ...extra });
  const db = buildDb(':memory:', {
    generated: '2026-12-03', probed: 9,
    shops: [shop('c.com', { country: 'US' }), shop('a.cz', { country: 'CZ', description: 'Kola a koloběžky' }), shop('b.com', { country: 'US', transports: ['rest'] })],
  });
  assert.deepStrictEqual(search(db, { country: 'US' }).items.map((s) => s.domain), ['b.com', 'c.com']);
  assert.deepStrictEqual(search(db, { transport: 'mcp', capability: 'dev.ucp.shopping.checkout' }).total, 2);
  assert.deepStrictEqual(search(db, { q: 'kolobez' }).items.map((s) => s.domain), ['a.cz']); // prefix and diacritics
  assert.deepStrictEqual(search(db, { q: '"); DROP' }).total, 0);
  const ranked = buildDb(':memory:', { generated: '2026-12-03', probed: 3, shops: [
    shop('a-once.com', { description: 'Shoes and socks' }), shop('b-twice.com', { description: 'Running shoes, trail shoes', offeredProducts: 'Shoes' }), shop('c-none.com', { description: 'Hats' }),
  ] });
  assert.deepStrictEqual(search(ranked, { q: 'shoes' }).items.map((s) => s.domain), ['b-twice.com', 'a-once.com']); // best match first
  const p1 = search(ranked, { q: 'shoes', limit: 1 });
  assert.deepStrictEqual([p1.total, p1.items[0].domain, p1.nextCursor], [2, 'b-twice.com', '1']);
  const p2 = search(ranked, { q: 'shoes', limit: 1, cursor: p1.nextCursor });
  assert.deepStrictEqual([p2.items.map((s) => s.domain), p2.nextCursor], [['a-once.com'], null]); // each match once across pages
  const first = search(db, { limit: 2 });
  assert.deepStrictEqual([first.total, first.nextCursor, search(db, { limit: 2, cursor: first.nextCursor }).items.map((s) => s.domain)], [3, '2', ['c.com']]);
  assert.deepStrictEqual(getShop(db, 'www.a.cz').transports, ['mcp']);
  assert.deepEqual(facets(db).filters.country, [{ value: 'US', count: 2 }, { value: 'CZ', count: 1 }]);
  assert.strictEqual(mcp(db, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.strictEqual(mcp(db, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }).result.protocolVersion, '2025-06-18');
  const call = mcp(db, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_shops', arguments: { country: 'CZ' } } });
  assert.strictEqual(JSON.parse(call.result.content[0].text).items[0].domain, 'a.cz');
  assert.strictEqual(mcp(db, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_shop', arguments: { domain: 'x.io' } } }).result.isError, true);
  console.log('selftest ok');
} else if (process.argv.includes('--build-db')) {
  openDb().close();
} else if (import.meta.main) {
  serve();
}
