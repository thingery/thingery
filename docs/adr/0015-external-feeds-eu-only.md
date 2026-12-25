# ADR 0015: External feeds are EU-only — no US ingest, Reverb suspended, US rows retired via `blocked`

- **Status:** Accepted (2026-12-21: product-scope decision recorded on THI-4886 under parent THI-4882 — "Thingery is EU-only. No US listings from external platforms, no US scope anywhere.")
- **Date:** 2026-12-21
- **Amends:** [ADR 0014](0014-external-feed-ingestion.md) (scope restriction, not a reversal)
- **Reference doc:** [`docs/external-feeds.md`](../external-feeds.md)

## Context

Phase 1 (ADR 0014) ingested eBay across 5 marketplaces including EBAY_US
(8 product queries) and Reverb without origin scoping. Within days, ~62% of
`external_listings` rows were US (`www.ebay.com`/USD): 7,520 active eBay US
rows at decision time, plus 2,095 Reverb rows whose origin is **unverifiable**
— the Reverb public `/listings/all` response carries no `location` on any row
(verified live 2026-12-21 and in the stored `raw` of every prod row), so an
EU-origin row cannot be distinguished from a US-origin one.

Thingery's product scope was set to EU-only (2026-12-21, THI-4886). US-facing
ingest must stop, and
existing US rows must leave every surface without ad-hoc deletes — the
`external_listings` status machine (schema CHECK: `active`/`stale`/`removed`/
`blocked`, `blocked_reason` paired) is the only sanctioned mechanism.

## Decision

1. **eBay ingest is EU-only.** All 8 EBAY_US backfill queries are removed from
   `src/external/registry.json`; the 18 EU queries stay (DE/IT/FR/ES ×4, PT ×2
   via EBAY_ES + `itemLocationCountry:PT`). `www.ebay.com` is removed from
   `redirect_domains` (verified: zero EU rows deep-link there) — the write gate
   then structurally refuses any `www.ebay.com` URL at upsert time, a second
   guard independent of the query set. Run headroom drops 10,000 → 6,900
   (loader invariant max ≤ cap_per_query × queries).
2. **Reverb ingest is suspended (cron unscheduled) until EU scoping is
   possible.** Live probe: `country=`/`location=`/`region=` params are silently
   ignored; `ships_to` filters delivery destination, not item origin; rows
   carry no location to filter client-side. The registry entry stays (click-out
   allow-list, provenance for existing rows, and a one-line resume path).
3. **Retirement uses `blocked`, not `removed`.** The schema documents
   `removed → active on re-observation` as intended upsert behavior; blocking
   keeps that machine intact with zero code change. `blocked` rows are never
   revived by upserts, never probed, never swept — and after (1) they cannot be
   re-created either. Legacy rows already `removed` are blocked too, closing
   the last theoretical revival path.

## Alternatives considered and rejected

- **Fix upsert semantics so `removed` is terminal** (the task's other offered
  branch): contradicts the documented state machine in `db/schema.sql`
  (protected path — would need spec + Security + CEO), and couples a permanent
  semantic change to a one-time cleanup. Rejected: `blocked` already is the
  terminal, admin-only state.
- **Reverb `ships_to=<EU country>` as an EU scope**: filters where the item
  *ships to*, not where it *is*; a US shop shipping worldwide passes. Also
  silently-ignored unknown params (same failure mode THI-4858 documented for
  eBay filters) make unverified params dangerous. Rejected: not origin scoping.
- **Client-side EU filtering of Reverb rows**: impossible — no location field
  exists in the response to filter on.
- **Delete US rows outright**: no ad-hoc deletes; the status machine exists so
  retirement is reversible and auditable. Rejected.

## Consequences

- Scheduled runs ingest no US rows (acceptance: zero `active`/`stale` rows from
  `www.ebay.com` or a non-EU Reverb origin).
- US eBay rows (7,520 active + 1,207 legacy removed) and all 2,095 active
  Reverb rows retire via `blocked` with reasons, vanishing from the web feed,
  `/go/{id}`, chat reads, and MCP `search_items` (all read
  `status IN ('active','stale')`). Execution is gated: no documented
  bulk-change step exists in the ops runbook, so the exact SQL + counts +
  rollback plan go through the confirmation gate on THI-4886.
- Reverb stays dark until its API can express origin scoping; resuming is a
  one-line cron restore plus an EU-scoped registry change.
- Residual: a manual `sync:external --source reverb` (or `--all`) while
  suspended would still ingest unscoped rows — accepted at ops level (cron is
  the sanctioned driver; the retirement card notes it).
- eBay marketplace IDs on EU-marketplace searches can still return US-located
  items (e.g. a US seller listing on ebay.de); those deep-link to the EU host
  and are in-scope per the accepted acceptance criterion ("rows **from**
  www.ebay.com"), but a location-level guard is noted for THI-4876 provenance
  work as a possible follow-up.

## Verification

- Registry loader tests pin 18 EU queries, no EBAY_US, no `www.ebay.com`
  redirect host, max_listings 6,900.
- Post-deploy + post-retirement: SQL counts (zero visible US-scope rows), web
  feed / `/go` / MCP spot checks, next scheduled runs' `external_sync_runs`
  details show no US upserts.
