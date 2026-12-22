# ADR 0014: External-feed ingestion — external offers with sold-at-source semantics

- **Status:** Accepted (2026-12-18: implementation spec THI-4574 rev 2 — Security review THI-4575 APPROVE WITH CONSTRAINTS, CEO sign-off recorded on the spec; protected paths `db/schema.sql` + `src/routes.ts` gated per THI-36)
- **Date:** 2026-12-18
- **Research baseline:** THI-4573 (source registry, GREEN/YELLOW/RED classification, pipeline analysis)
- **Reference doc:** [`docs/external-feeds.md`](../external-feeds.md)
- **Landing:** schema + guards PR (external_listings, external_sync_runs, tracking_events.external_click_out), guarded internal read endpoint PR (`src/routes.ts`), engine lane (registry/adapters/sync/redirector), platform web + deploy lanes

## Context

Thingery's searchable catalog holds only first-party inventory (sellers' `items`).
Buyers see a thin catalog while large, legal, open feeds (Reverb, eBay, Discogs,
Allegro, Marktplaats — all GREEN in the THI-4573 classification) carry millions
of used-goods offers. Phase 1 adds those sources as **external offers**: Thingery
never holds the item, never checks out — listings are provenance-tracked pointers
that deep-link back to the source selling channel.

Constraints verified against the repos:

- The first-party state machine (`items.status`, ADR 0010) and the availability
  side-table (ADR 0011) answer "is the seller's item buyable". External offers are
  a different trust anchor (a remote feed, not our seller) on a different write
  path — they must not enter either machine.
- The MCP tool surface must not change in Phase 1 (CEO decision on the research
  open questions). The website integration therefore reads a guarded internal
  HTTP endpoint on the core — the same non-MCP pattern as `/healthz` and
  `/api/track`.
- Repo split (THI-565): the ingestion engine, schema, and redirector are
  open-core (any self-hoster can run them); per-source enablement, credentials,
  scheduling, and the website surface are company-side.
- RED sources (Grailed, Vinted, Kleinanzeigen, Craigslist, FB Marketplace) are
  never ingested and nothing is scraped — API-only, per-source ToS.

## Decision

**Ingest GREEN sources as a separate, machine-owned `external_listings` entity
with explicit sold-at-source semantics, exposed through a deep-link redirector
(pipeline option A) and a guarded internal read endpoint — no checkout path, no
MCP surface change, attribution mandatory from day 1.**

1. **Separate entity, never first-party.** `external_listings` carries
   provenance (`source_id`, `external_id`, unique pair), observed price/currency
   verbatim (no FX conversion), raw payload for audit/re-mapping, and its own
   lifecycle. First-party `items`, their status machine, and the MCP payload are
   untouched. Search over external listings stays structurally separate from
   first-party search (no shared ranking, no cart/checkout).
2. **Named lifecycle state machine.** `active → stale →
   removed` mirrors the availability engine's `live → verify → delisted`
  (ADR 0011): revalidation refreshes `observed_at`; a missed window marks
   `stale`; a confirmed-gone source removes the listing. `blocked` is a
   guard-tripped state with a recorded reason (F3 reason matrix in the spec).
   CHECK constraints pin legal states and the blocked/reason pairing (illegal
   states are rejected, never undefined); the sync engine owns transitions.
3. **Redirector extends `/go` (option A).** The existing first-party referral
   redirector (THI-3117) gains an external branch: item id first, then external
   listing id — one namespace, 302 to the canonical `source_url`, click logged
   as `tracking_events.type='external_click_out'`. No Caddy change (unmapped
   paths already fall through to the core app).
4. **Source registry is data/config, not code.** Per-source domains, cadence,
   retention, launch caps, and category/condition mappings live in
   `src/external/registry.json`, validated fail-closed by a typed loader (T5) —
   tunable without code changes, pinned by tests that encode the spec's cadence
   and filtering tables.
5. **Web read path is fail-closed.** `GET /internal/external-listings` (+`/:id`)
   requires the internal bearer token (`INTERNAL_API_TOKEN`); unset or short
   token ⇒ the endpoints do not exist (404), never an open read. Fixed
   projection: `raw`, `blocked_reason`, and affiliate fields are structurally
   excluded from responses; validation is allow-listed (sort keys, categories,
   source slugs), parameterized, rate-limited, no-store.
6. **ToS duties are day-1 features.** Per-source attribution and a
   "verify at source" disclaimer render on every external listing surface;
   revalidation cadence and `raw` retention follow the strictest applicable ToS
   per source (eBay: 6 h revalidation / 24 h stale / 48 h remove / 7-day raw
   purge; registry-tunable).

   *Amendment, 2026-12-21.* "Every external listing surface" no longer means the
   listing card. A card shows the source chip over the photo and the observation
   date on its meta line ("Good · Seen Dec 21, 2026"), so the source is still named
   and the data is still dated. The full attribution, the "verify availability at
   source" disclaimer and the per-source note render on the listing's detail page,
   one tap away. Chat and MCP surfaces keep naming the source on each result.

## Alternatives considered (from THI-4573 §4) and rejected for Phase 1

- **B. Affiliate-wrapped redirector** — same redirector, outbound hop wrapped in
  EPN/Awin/Impact/Skimlinks links for revenue share. Rejected for Phase 1 (not
  forever): adds per-network publisher accounts, disclosure duties, and payout
  entity questions that belong to a Phase 2 with its own review; Phase 1 must
  stay monetization-neutral. The schema keeps an `affiliate_url` column
  unpopulated (structurally excluded from all projections) so option B is a
  config change later, not a migration.
- **C. Server-side checkout handoff** — proxying the purchase on the source.
  Rejected: prohibited by every external channel's ToS; payment/auth complexity;
  destroys the sold-at-source trust model. Reserved for Thingery-native
  inventory only.
- **D. Embedded browsing (iframe/webview)** — Rejected: blocked by X-Frame-Options
  on all major sources; hostile UX; ToS-hostile.
- **E. Partner push/API feed-out** — the inverted model (sources push inventory
  to Thingery, like the public MCP ingestion model). Rejected for Phase 1:
  requires per-partner agreements that do not exist yet; recorded as the
  long-term end-state for serious partners (Phase 3 candidate).
- **Ingesting YELLOW sources now** (Back Market, Refurbed, rebuy, CeX, …) —
  deferred: affiliate arrangements route through a Phase 2 with sign-off; Phase 1
  stops at GREEN and reports if scope grows.

## Consequences

- Additive schema only (expand-contract): new tables + one
  `tracking_events.type` enum extension with guards; no mutation of existing
  columns; idempotent guarded migration block in `db/schema.sql`.
- Blast radius: self-hosters get new tables and an off-by-default engine (dark
  until a source is enabled in the registry); registry-listed installs and npm
  package users see no MCP/API change; live sessions unaffected.
- Links decay: external offers go stale and disappear on revalidation — the UI
  must always show "sold at source" semantics, never imply availability.
- Revenue: none in Phase 1 (option A); option B is the planned Phase 2 monetize
  step, gated separately.
- The ingestion engine is the only writer of `external_listings`; the website is
  read-only over the guarded endpoint; clicks flow through `tracking_events`.

## Verification

- Schema/guards PR: DB-backed regression tests fail against the pre-change
  schema and pass after (10/14 for the storage PR).
- Endpoint PR: 11/11 regression tests fail on pre-change code and pass after;
  dark-gate, projection, injection, and rate-limit cases included.
- Registry loader: fail-closed tests pin cadence/retention and filtering data to
  the spec tables (§6, §7).
