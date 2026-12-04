# UCP catalog

Domains (mostly online shops) that publish a [Universal Commerce Protocol](https://ucp.dev) profile at `/.well-known/ucp`,
found by checking candidate domains.

Live at https://ucpcatalog.anysdui.dev/

Run `node server.mjs` and open http://localhost:3000 to search;
the same data is in `catalog.csv` and `catalog.json`.

Written with Node 25. No dependencies.

## Server

`server.mjs` loads `catalog.json` into SQLite (`catalog.db`, rebuilt on start when `catalog.json` is newer) and serves:

| Path | Does |
|---|---|
| `/` | The search page (`index.html`) |
| `GET /api/shops?q=&country=&capability=…&limit=&cursor=` | One page of matching domains: `{ total, items, nextCursor }`. Filters: `type region country category platform delivery version list capability transport paymentHandler`; `limit` 1–100, default 20; pass `nextCursor` back as `cursor` |
| `GET /api/shops/<domain>` | One domain |
| `GET /api/facets` | Metadata and the values of every filter, with counts |
| `GET /profiles/aboard.json` | The UCP platform profile (`platform-profile.json`) that the Aboard hub names in its `UCP-Agent` header when it searches shops. It is a platform profile, not a shop's, so it is not served at `/.well-known/ucp` |
| `POST /mcp` | MCP server (streamable HTTP, stateless) with tools `search_shops`, `get_shop`, `list_filter_values` |

Add it to Claude Code: `claude mcp add --transport http ucp-catalog https://<host>/mcp`.

On Coolify, create an application from this repository with the Dockerfile build pack and port 3000.
It needs no volume or database service: the image holds the data, so redeploy after updating `catalog.json`.

## Commands

| Command | Does |
|---|---|
| `node probe.mjs` | Checks domains in `candidates/*.txt` not checked yet (and rate-limited ones), then rebuilds the outputs |
| `node enrich.mjs` | Collects description, category, products, country, region and delivery for shops without them |
| `node probe.mjs --build` | Rebuilds the outputs without checking anything |
| `node server.mjs` | Serves the page, API and MCP server on `PORT` (default 3000) |
| `node probe.mjs --selftest`, `node enrich.mjs --selftest`, `node server.mjs --selftest` | Self-checks |

For long runs on macOS: `UV_THREADPOOL_SIZE=64 caffeinate -i node probe.mjs`. Do not run two `probe.mjs` at once.

To add shops, put one domain per line in a new `candidates/<name>.txt`, then run `probe.mjs`,
`enrich.mjs` and `probe.mjs --build`.

## Scheduled search

The `ucp-shop-discovery` scheduled task searches two European countries a day, in the order
`node next-countries.mjs` prints, and writes finds to `candidates/eu-<cc>.txt`.
`ucp-shop-discovery-world` does the same for the Americas, Asia, Oceania, the Middle East and Africa
(`node next-countries.mjs 2 world`, `candidates/world-<cc>.txt`).

## Files

- `results.jsonl`: one line per checked domain. It is what makes runs resumable; not committed.
- `enrich.jsonl`: the collected details. Delete it to collect them again.
- `misses.txt`: domains without a profile, and why; not committed.
- `catalog.db`: SQLite copy of `catalog.json` that the server builds; not committed.

## Reading the data

- `type` is `shop` (declares a shopping service or capability), `empty profile` (declares nothing) or
  `other service`. Count shops by this column, not by rows.
- Category is a keyword guess. Empty fields mean the information was not available.
- Delivery is only what the profile declares (such as shipping or pickup), not carriers, prices or times.
- `list` is the candidate file a domain came from; `country` and `region` are detected separately.
- A profile is recorded as declared. The shops' UCP endpoints are not called.
- This is not every UCP shop, and domains that refused or rate-limited the check may support UCP.

## Candidate sources

Domain lists compiled by research agents, plus domains taken from the top-site lists below, downloaded December 2026.

| Source | License |
|---|---|
| [Chrome UX Report](https://developer.chrome.com/docs/crux/) by Google, through [CrUX top lists](https://github.com/zakird/crux-top-lists) and Tranco | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/): credit, share alike |
| [Cloudflare Radar](https://radar.cloudflare.com), through Tranco | [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/): credit, non-commercial use only |
| [Majestic](https://majestic.com), through Tranco | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/): credit |
| Cisco Umbrella and Farsight, through Tranco | No named license |

The licenses of the Tranco providers are as [Tranco](https://tranco-list.eu) states them. Tranco is described in
Le Pochat et al., [Tranco: A Research-Oriented Top Sites Ranking Hardened Against Manipulation](https://tranco-list.eu/assets/tranco-ndss19.pdf).
None of these providers endorses this catalog.

Changes made to the source lists: they were merged, only domains with a UCP profile are in the catalog, and details
collected from each site were added. The downloaded lists are not part of this repository. A `list` value ending in
`-top` means the domain came from one of them.

## License

The code is under the [MIT license](LICENSE).

The MIT license does not cover the data (`candidates/`, `catalog.json`, `catalog.csv`, `enrich.jsonl`), and no other
license is granted for it here. If you reuse the data:

- Domains taken from the top-site lists stay under the terms above: credit the sources, share adaptations under the
  same terms where CC BY-SA applies, and do not use them commercially where CC BY-NC applies. The catalog does not
  record which provider a domain came from, so treat every `-top` entry as subject to all of them.
- Descriptions and product names belong to the sites they were collected from.
