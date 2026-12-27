# External feeds (external listings)

External listings are **offers for sale on other platforms** that Thingery
ingests read-only and shows alongside first-party inventory. Thingery never
holds the item, never checks out, and never implies availability: every external
listing is a provenance-tracked pointer with explicit "sold at source"
semantics, attributed to its source, with a deep link back to the source
selling channel.

This page documents how ingestion works for self-hosters: the source registry,
the listing lifecycle, the redirector, and the guarded internal read endpoint.
For the decision record see [ADR 0014](adr/0014-external-feed-ingestion.md).

## What is and is not ingested

- **API-only.** Ingestion uses each source's official API with anonymous or
  self-serve credentials. Nothing is scraped; pages are never fetched outside
  the source's API.
- **GREEN sources only.** Launch sources: Reverb, eBay, Allegro,
  Marktplaats (Discogs retired 2026-12-21 — ADR 0015: no documented offer-search
  endpoint, and the API Terms of Use prohibit third-party redistribution and
  >6h-stale display of marketplace data). Sources are classified GREEN (open/legal API feeds), YELLOW
  (partner/affiliate routes — not ingested in Phase 1), RED (never ingested:
  Grailed, Vinted, Kleinanzeigen, Craigslist, FB Marketplace).
- **Quality gates.** A listing is stored only with a non-empty title, a parseable
  price, an https `source_url` on a registry-listed domain, and a source category
  that maps to the Thingery category registry. Unmappable categories and
  stated-but-unmapped conditions are dropped and counted, never guessed.
- **Launch caps.** Per-source listing caps (registry-tunable) bound the initial
  backfill. eBay: 83 curated queries across the EU marketplaces — DE/IT/FR/ES
  and Portugal (no own eBay marketplace: PT slots ride EBAY_ES with an
  `itemLocationCountry:PT` Browse filter). THI-4886 set the original EU-only
  18-query product watchlist; the THI-4858 follow-up added Macs, PC desktops,
  mini PCs and servers (Apple laptops 111422, Apple desktops 111418, PC
  desktops 179, servers 11211 → `computers`); THI-6022 extended it to the full
  Mac line — Mac Studio / Mac mini / MacBook Air on all 5 slots, plus chip
  aliases (Studio M1/M2, mini M2/M4 on the 4 marketplaces; Air M1–M4 on
  EBAY_DE); cameras (31388 → `cameras`), wristwatches (31387 →
  `accessories`) and tablets (171485 → `computers`) on DE/IT/FR/ES complete
  the declared coverage. The run is capped at 16,000 listings so per-run
  replenishment covers observed churn (~7k demotions/run), at 200
  listings/query so every query is reached inside that cap (the runner walks
  queries in order and stops at the run cap: at 500/query only the first ~32
  queries ran).
  `category` is the §7.3 mapping/drop key only (Browse `categoryIds` proved
  inert in a 2026-12-26 live probe); Mac queries reuse `177` → computers.
  **Scope is EU-only** (ADR 0015, scope decision 2026-12-21): no EBAY_US query
  set and `www.ebay.com` is not an allowed deep-link host. Reverb ingest is
  SUSPENDED (cron unscheduled) until the source can be scoped to EU-located
  listings — its
  public API carries no location on `/listings/all` rows and no country/region
  filter (`ships_to` is delivery destination, not origin), so origin cannot be
  verified (ADR 0015).

## Source registry

Sources are configured in `src/external/registry.json` — data/config, not
hardcoded — loaded by a typed, fail-closed loader (`src/external/registry.ts`):
any schema violation, unknown domain, or unmappable category reference fails the
whole load at boot; the engine never partially enables sources.

Each source entry carries:

| Field group | Contents |
| --- | --- |
| identity | `source_id` (table slug), display name, allowed API host(s) |
| cadence | revalidation interval, stale window, remove window, raw retention |
| caps | initial backfill cap |
| mapping | category map (source tree → registry category), condition map |
| credentials | env var name for the API token (empty = anonymous API) |

Changing cadence, retention, or caps is a registry edit — no code change.
Mappings must reference the existing category registry; the registry stays
authoritative and mappings never invent categories.

## Listing lifecycle

`external_listings` is machine-owned and separate from first-party `items`
(their `status` machine and availability side-table are untouched). Legal states
and the blocked/reason pairing are enforced by CHECK constraints; the sync engine
owns transitions and never writes an illegal one:

| Status | Meaning | Set when |
| --- | --- | --- |
| `active` | listed at source, freshly observed | backfill or successful revalidation (`observed_at` refreshed) |
| `stale` | source still lists it but our view aged out | revalidation window missed (stale window per source) |
| `removed` | confirmed gone / delisted at source | remove window reached or source says gone |
| `blocked` | guard-tripped (e.g. domain/ToS guard) or admin-retired (e.g. out-of-scope retirement, THI-4886) | recorded with a reason; excluded from all reads; never revived by upserts |

Retention: `raw` (the original API payload, kept for audit and re-mapping) is
purged per source after the retention window — the row survives as an
id/URL/observed_at shell so provenance and click history stay coherent. eBay is
the strictest source: 6 h revalidation, 24 h stale, 48 h remove, 7-day raw purge.
Every sync run is recorded in `external_sync_runs` (outcome, counts, error
samples).

API quota: a source with a daily call quota declares it in the registry as
`daily_call_budget` (`calls` per calendar day in `reset_timezone`). eBay Browse
uses 3000 calls per Pacific day, below the nominal 5000 because rejections start
earlier in practice. Each run records its calls in `details.counts.api_calls`,
sums what earlier runs spent today, and spends only what is left. It holds back
the last run's search pages for the search phase, so probes use the rest
(`probe_budget_exhausted`) and searches stop at the budget
(`daily_budget_exhausted`). Rows not probed wait, oldest first, for the next
run; the first run after the quota resets starts with the full budget. A 429
from any source ends the run's API calls at once (`quota_rejected`), so a
quota spent by another caller of the same key costs one failed call, not
hundreds.

## Redirector — `/go/:ref`

The referral redirector (`/go/:itemId` for first-party items) extends to external
listings under one namespace:

- `/go/{item_id}` → first-party item referral (unchanged, tried first);
- `/go/{external_listing_id}` → `302` to the listing's canonical `source_url`
  (https, registry-domain validated at write time).

Each external redirect logs one `tracking_events` row with
`type = 'external_click_out'` (platform-side click analytics; no affiliate
wrapping in Phase 1 — outbound goes straight to the source).

## Website read path — guarded internal endpoint

The website integration reads external listings over the compose network via:

- `GET /internal/external-listings?q=&category=&source=&sort=&page=`
- `GET /internal/external-listings/:id`

Guarantees:

- **Fail-closed dark gate.** If `INTERNAL_API_TOKEN` is unset or shorter than
  the minimum length, the endpoints do not exist (404) — the surface is dark,
  never open. A wrong token is a content-free 401.
- **Fixed projection.** `raw`, `blocked_reason`, and any affiliate fields are
  structurally excluded from responses — callers get listing cards (title,
  price + currency verbatim, condition, category, source, attribution URL),
  never payloads.
- **Allow-listed validation.** Query is length-capped, page is bounded, sort is
  from a fixed set, category must exist in the registry, source must be a
  registry table slug; all SQL is parameterized.
- **Rate-limited, no-store.** Responses are not cacheable.

## Separation from first-party items

- External listings are never part of first-party search ranking, carts, or
  checkout; there is no order path for an external listing.
- Surfaces rendering external listings name the source and date the data (a
  day-1 requirement, not polish). A listing card does it with a source chip and
  the observation date; the detail page carries the full attribution and the
  "verify at source" disclaimer (ADR 0014 §6, amended 2026-12-21).
- MCP exposure is a bounded read. An unfiltered `search_items` call (a `q` or
  `category` search only) may carry an `external` array of at most 8 recent
  `active`/`stale` listings (`src/external/chat-read.ts`). Each row is a fixed
  projection: id, source, title truncated to 120 characters, price in the
  listing's own currency, last-seen date, a Thingery `/go/{id}` click-out URL
  (re-validated against the source allow-list at click time), and the fixed
  provenance line "found via Thingery", plus location/condition when present.
  It carries no `source_url`, external id, description, or images, and the
  agent cannot buy through it: those offers are bought on the source site.
  Searches filtered by condition, price, attributes, or shipping tier return
  first-party results only, and a failed external read degrades to first-party
  results with no `external` key. No other MCP tool reads external listings.

## Running it

The engine is off by default. A source ingests only when it is enabled in the
registry and its credentials (if required) are present in the environment. With
no source enabled, the tables stay empty and the endpoints return empty result
sets (still dark-gated on the token).
