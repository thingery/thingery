# ADR 0015: Retire the Discogs external source

- **Status:** Accepted (2026-12-21; delegated execution ticket THI-4885 under THI-4883, decision rule set by the CEO: "fix if documented API + ToS can deliver EU-only offers with a maintainable seller list and sane sync cost/rate-limit profile; retire if it is fragile, non-compliant, or would need scraping/undocumented endpoints")
- **Date:** 2026-12-21
- **Supersedes:** the Discogs part of [ADR 0014](0014-external-feed-ingestion.md) (Discogs listed as a GREEN launch source)
- **Verification evidence:** live API probes + docs verification recorded on THI-4885 (2026-12-21)

## Context

The Discogs adapter never ingested a single row: every scheduled run returned
`search_http_404` for all 4 backfill queries. The adapter calls
`GET /marketplace/search?q=…`, which **does not exist** on the Discogs API
(live probe: HTTP 404 "The requested resource was not found"; the endpoint is
absent from the documented surface). `DISCOGS_TOKEN` was correctly set on the
VPS — this is not a credential problem.

Verified documented surface (docs snapshot 2026-12-11 — the live docs site is
Cloudflare-gated from our infrastructure; the snapshot matches live probe
behavior):

- Database `/database/search` — catalogue metadata only (releases, artists,
  labels). No prices, no sellers, no offers.
- Marketplace `GET /users/{username}/inventory{?status,sort,sort_order}` — one
  seller's listings; response carries a documented `ships_from` free-text
  country per listing. No marketplace-wide offer search exists anywhere.
- Single-listing CRUD `/marketplace/listings/{id}`, own-orders, fee/price
  suggestions/stats, own-account inventory export/upload.
- Rate limit 60 req/min (documented).

The company rule for this decision (board, 2026-12-21): EU-located offers only,
no non-EU rows.

## Decision

**Retire the Discogs source.** Remove it from `src/external/registry.json`,
delete the adapter/fixture/tests, and unschedule it from the VPS external-sync
cron (platform repo `deploy/thingery-external-sync.cron`).

Two independent grounds, either of which alone would force retirement under the
board rule:

1. **API Terms of Use non-compliance (decisive).** The ToU (support article
   360009334593 — the article the current docs link) grants only "a limited,
   personal, non-sublicensable, non-transferable, non-exclusive, revocable
   license", and for Restricted Data: "You may not **Transfer Restricted Data
   to any third party. Use Restricted Data for any commercial purposes.**"
   Thingery's ingest→republish model (public database + MCP server + web
   browse) transfers marketplace content to third parties. The ToU further
   forbids displaying Content "more than six (6) hours older" than the source
   and caching/storage "longer than is necessary to provide a service" —
   structurally incompatible with our pipeline's 24 h revalidate cadence and
   30-day raw retention. Prohibited commercial use includes "using Our API or the
   Content with the intent to drive traffic to other non-Discogs websites",
   which is the ingest's purpose. Required notices ("Data provided by
   Discogs" hyperlink, trademark disclaimer) are absent from our attribution
   strings. (Caveat recorded honestly: ToU text verified from the archived
   article because the live page is Cloudflare-gated; the article id matches
   the link in the 2026-12-11 docs snapshot.)

2. **Fragility.** Even ignoring the ToU, EU-only ingest is only reachable via a
   hand-curated list of EU sellers' inventories: the API has **no seller
   discovery** (no marketplace or seller search), so the list decays silently
   (stores rename, suspend, relocate; ships_from is free text, not ISO
   codes), and EU-only filtering rests on free-text matching. Nothing in the
   documented API delivers a maintainable seller list.

## Alternatives considered (rejected)

- **Fix A — curated EU seller inventories.** Paginate EU stores'
  `/users/{username}/inventory` (per_page 100, `ships_from` per row), drop
  non-EU rows. Rejected: ToU non-compliance (ground 1) plus ground 2. Also
  music-only coverage of a general-goods marketplace for a hand-maintained
  list — poor value for the maintenance burden.
- **Fix B — catalogue-only ingestion from `/database/search`.** Rejected: it
  carries no offers (no price, no seller, no availability) — it cannot
  produce `external_listings` rows at all.
- **Fix C — scraping the marketplace website.** Rejected outright: violates
  the board rule (no scraping/undocumented surfaces) and the ToU.
- **Keep scheduled but tolerate 404 noise.** Rejected: a permanently failing
  scheduled source is alarm noise and a misleading registry entry for
  self-hosters ("GREEN source" that never worked).

## Consequences

- The registry drops to 4 sources (allegro, ebay, marktplaats, reverb); the
  loader, adapter factory, tests and docs pin this (`tests/external-registry.test.ts`
  carries the retirement pin so the source cannot silently return).
- The prod cron no longer schedules discogs; `npm run sync:external --
  --source discogs` fails closed at the provenance gate (registry refusal).
- Zero rows were ever ingested (`external_listings WHERE source_id =
  'discogs'` = 0 — verified on prod before unscheduling), so no data cleanup
  or user-facing removal is needed; no browse/chat/MCP surface ever showed a
  Discogs row.
- `DISCOGS_TOKEN` can be removed from the VPS web env once this lands; nothing
  reads it after retirement.
- If Discogs ever offers a compliant partner/affiliate data route, re-adoption
  is a new spec + ADR; this ADR must be superseded, not silently reverted.
