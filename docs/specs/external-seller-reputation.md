# External seller identity & reputation import — technical spec (rev 5)

- **Status:** Rev 5 (2026-12-25) — THI-5240 security amendment: `profile_url` https-only write-path pin + registry-sourced exact-host allowlist (§0.2 Δ13; Security review THI-5223 follow-up, blocking precondition for any S2 display/MCP emission surface PR). Rev 4 (2026-12-22) — S1 rev 2 merged with the S3 delta (eBay OAuth verified score) and the T1-containment amendment (Part III: ops revoke + identity suppression). Gate record: S1 rev 1→2 — Security round-1 REQUEST-CHANGES (R1–R6) incorporated → re-review + CEO sign-off (2026-11-16); S3 delta — Security REQUEST-CHANGES (RC1–RC7) incorporated (amendment log: Part II §12) → **Security re-review: APPROVE** + **CEO sign-off** (2026-12-14); T1 amendment — Security verdict recorded at merge of the amendment PR (S1 precedent). Implementation: the S3 implementation ticket follows Part II §8 exactly; RC1–RC4 are mandatory Security checklist items on PRs 4/6/7/8 (Part II §8 gate column).
- **ADR:** `docs/adr/0013-external-seller-reputation.md` — the decision record (drafted as "ADR 0011"; renumbered at landing — 0011/0012 taken in the interim; carries the S3 amendment section).
- **Layout (read first):** **Part I** = S1 rev 2 verbatim — common machinery + Vinted lane (schema §4.2, state machines §4.3, tier §4.4, MCP emission §4.5, decay §4.6, transfer/unlink §4.7, events §4.8, privacy §4.9, kill switch §4.10, threat model §5, migration §6, tests §7, rollout §8, PR breakdown §9). **Part II** = the approved S3 delta verbatim — eBay lane (architecture boundary §4.0, OAuth connect §4.1, token store §4.1.4, feedback pull §4.2, standing consent §4.3, allowlist amendment §4.4, deletion contract §4.5, core API surface incl. compliance purge + existence probe §4.6, event adaptations §4.7, PR table §8, tests §9, binding-inputs map §11, amendment log §12). **Part III** = the approved T1-containment amendment — ops revoke transition (O7) + identity-suppression claim gates (amends S1 §4.2 scope, §4.3, §4.8, §4.9, §5 T1, §7, §8, §9; delta map §0.1). Reference rule: bare `§x.y` resolves **within the part it appears in**; cross-part references are always prefixed `S1 §…`. The rev 3 delta map (Δ1–Δ12) is §0 below; the rev 4 map is §0.1; the rev 5 map is §0.2; S1's own rev 2 map is kept at the head of Part I.
- **Protected paths touched by downstream PRs:** `db/schema.sql` (Part II §8 PR-2; the T1 amendment adds the suppression table to the S2 schema PR's scope), `src/routes.ts` (Part II §8 PR-4), `src/tools.ts` (S2 payload — untouched in S3, Part II §4.6.7). Per the protected-path rule, each such PR states this spec, the Security verdict, and CEO sign-off in the PR description; S3 PR-4 additionally carries the §8 mandatory RC checklists.
- **Repo split rule:** schema, MCP payload, sweeps, security events, core routes → public repo (this repo). Verification UX, OAuth connect, token store, pull/refresh sweeps, badge → platform repo (private). No company-side material in this file.

## 0. Rev 3 delta map (S1 rev 2 → rev 3)

| # | Change | Kind | Where |
|---|---|---|---|
| Δ1 | OAuth connect flow (user-context): RuName handshake, redirect-URI + state/CSRF validation, token exchange, storage encrypted at rest, refresh-token handling; fail-closed on any missing env | **new** | §4.1 |
| Δ2 | Feedback API pull → `reputation_snapshots` (platform=`ebay`); `evidence_hash` (identity read) and `source_payload_hash` (snapshot read) kept distinct as separate server reads; hashes only — raw payloads never stored, never leave the platform service | **new** | §4.2 |
| Δ3 | Standing-consent auto-refresh: 7-day jittered cadence, pull budget caps, grant-death handling (no new identity states — decay per D4/T6), §4.1.1 fetch hardening adapted (fixed-allowlisted hosts by construction; size/timeout/authn verbatim) | **new** | §4.3 |
| Δ4 | Kill switch / allowlist: `ebay` becomes a recognized `REPUTATION_PLATFORMS` value (this delta **is** the D5 amendment for eBay); gates tier computation, not just display (R3 unchanged); dormant until S2's payload lands | **amend** | §4.4 |
| Δ5 | Deletion-delta incorporation (binding, its §2/§5): purge seam implementation, core enforcement route, at-least-once reconciliation sweep, retention carve-out enumeration, token-store erasure, rollback invariant — **same PR chain, ordering-normative** | **new, binding** | §4.5 |
| Δ6 | **Sequencing decision:** S3 brings the minimal schema itself (S1 §4.2 tables verbatim **+ one additive column**, Δ7) in its own PR chain; S3 does not wait for S2 (S2 blocked on the seller-block payload work, no ETA); S2 consumes the landed tables with zero migration delta | **decision** | §2 |
| Δ7 | Schema: `seller_external_identities` gains `external_ids JSONB NOT NULL DEFAULT '{}'` — additive, idempotent — carrying the deletion-payload identifier space (e.g. `eias_token`) so purge resolution can use eBay's exact keys | **amend (additive only)** | §4.5.2 |
| Δ8 | Core API routes for identity/snapshot writes (`src/routes.ts`, **protected path**): create-verified (C2/C4/C3 in one txn), refresh (C4), unlink (C5), list-own; platform-side compliance purge relay route (protected) | **new** | §4.6 |
| Δ9 | Docs landing: S1's docs PR (planned "with first S2 PR", OQ4) moves to **S3 PR-1**, renumbered ADR 0013; single spec file | **amend** | §3 |
| Δ10 | Security-event adaptation for the OAuth lane: core-observed events unchanged (shapes FINAL per R6, `ExternalPlatform` already includes `"ebay"`); OAuth-specific failure signals are platform-side bounded counters; `geo_mismatch` not emitted for ebay v1 | **amend** | §4.7 |
| Δ11 | PR breakdown with per-PR Security-review gates and protected-path flags | **new** | §8 |
| Δ12 | Amendment round (RC1–RC7, Security + CEO): sweep re-resolves **all** ebay compliance records + core-restore re-drive (RC1); `pending_verification` in the re-drive set per binding §2.6 (RC2); OAuth session↔state binding pinned (RC3); purge = single serialized transaction deleting all rows of the resolved identity across statuses, ambiguous fallback ⇒ fail (RC4); additive terminal `purge_completed` disposition (RC5); C6 erases the platform token record via a relay-token existence probe (RC6); route-5/`external_ids` hardening pins (RC7) | **amend** | §4.1, §4.1.4, §4.5, §4.6, §9, §11 |

## 0.1 Rev 4 delta map (S3 → rev 4, T1 containment)

| # | Change | Kind | Where |
|---|---|---|---|
| ΔT1 | Ops revoke transition **O7**: `verified → revoked`, actor ops, typed security event, ids-only — adjudicated claims get a first-class exit (§4.3 reaches `revoked` only via C3 today) | **new** | Part III §3.1 |
| ΔT2 | Identity-suppression table `(platform, external_user_id, reason_ref, suppress_until NULLable)` — additive DDL folding into the S2 schema PR | **new (additive only)** | Part III §3.2 |
| ΔT3 | Claim-gate enforcement at C1/C2/C3: suppressed ⇒ uniform `identity_unavailable` refusal; guarded insert closes the check-then-act race; fail-closed (lookup failure ⇒ refuse, externally indistinguishable from a hit — no suppression oracle) | **new** | Part III §3.3 |
| ΔT4 | Ops set/clear semantics: set = **one txn** {insert suppression; identity-wide `verified → revoked` sweep, per-row event} + runbook **post-set re-check** (typed re-revoke of commit-straddling stragglers); upsert-shaped (one active row); clear only on owner proof-of-control evidence; no seller-facing path | **new** | Part III §3.4, §5 |
| ΔT5 | Suppression retention: cleared/expired rows pruned 180d after `cleared_at`; `suppress_until` expiry deactivates automatically (sweep stamps the audit timestamp) | **new** | Part III §3.5 |
| ΔT6 | Four security-event types (ops_revoked / suppression_set / suppression_cleared / suppressed_refusal) — proposed shapes, ruled final at PR review per the R6 contract; ids/slugs only | **new** | Part III §4 |
| ΔT7 | Test-plan additions (public vitest): suppression refusals, uniform-refusal property, guarded insert, O7 legality/races, set/clear/expiry/sweep, event payload pins | **new** | Part III §7 |
| ΔT8 | Rollout coupling: gate rides the S2 PR set; display-on (S1 §8 step 3) permitted only with the gate merged — containment predates any displayed badge | **amend** | Part III §8 |
| ΔT9 | T1 containment analysis: why per-identity claim refusal defeats the re-claim loop while code-invalidation schemes cannot (stateless C1 minting) | **new analysis** | Part III §1–§2 |

## 0.2 Rev 5 delta map (THI-5240 — profile_url write-path pin)

| # | Change | Kind | Where |
|---|---|---|---|
| Δ13 | Write-path pin (RC7 philosophy): route-1 `profile_url` must be **https on the platform's exact-host allowlist** — zod's bare `.url()` admits `javascript:`/`data:`/`http://`/arbitrary hosts, and a stored unsafe URL goes live at the first render or MCP emission (OWASP LLM01). Allowlist is registry-sourced (`src/external/registry.json` reserved `reputation.profile_hosts` section — single source of truth, never a per-route hardcode), loaded fail-closed by `src/external/registry.ts` (`reputationProfileHostsFor` — absent/unknown platform ⇒ reject everything); exact-host equality enforced by the shared validator `src/external/reputation-url.ts` (`validateProfileUrl`: scheme → credentials/port → host; S2 emission code MUST reuse it for the §4.5 emission-time re-validation). vinted set mirrors the platform service's canonical 26-market Vinted site list; ebay set = the registry's own `ebay.redirect_domains`. Failure rides route 1's uniform typed 400 (no new error surface, no enumeration oracle). No schema change; refresh/unlink/read routes untouched; no MCP tool signature change. Regression suites: loader section validation (tests/external-registry.test.ts), validator bypass classes (tests/reputation-url.test.ts), route-level pin + no-row-on-rejection (tests/reputation-routes.test.ts). Blocked-from-merge rule for later PRs: no S2 display/MCP emission PR ships before this pin (Security THI-5223 verdicts `1eed2a3c`/`e19b21dc`) | **new** | Part II §4.6 (route 1 body validation), src/external/registry.{json,ts}, src/external/reputation-url.ts |


---

## Part I — S1 rev 2 (2026-11-16)

> S1 rev 2 (technical content verbatim; program ids and governance choreography de-identified per the repo spec-landing policy — the review trail with ids lives in [`docs/adr/0013-external-seller-reputation.md`](../adr/0013-external-seller-reputation.md)). One change at landing (Δ9): §3 (the decision record) is extracted to that ADR — a numbering-preserving stub stands in its place. §9's PR-1/PR-2 rows are superseded by Part II §2 (docs land as S3 PR-1; schema lands in the S3 chain).

## 0. Rev 2 delta map (for the delta re-review)

| Finding | Disposition | Where |
|---|---|---|
| R1 fetch hardening (SSRF/API7) | adopted in full | §4.1.1 |
| R2 parse integrity + id canonicalization | adopted in full | §4.1.2 |
| R3 kill switch gates tier; allowlist semantics | adopted in full | §4.4, §4.10 |
| R4 transfer mechanics | adopted via Security's recommended spine, taken one step further: stateless issuance + **no `pending` state at all** — claim rows exist only as `verified`; takeover = single `UPDATE`-then-`INSERT` txn. A4 (pending-squat) is thereby eliminated, not accepted | §4.2, §4.3, §4.7 |
| R5 terminal-row retention sweep (180d) | adopted | §4.9, PR-5 |
| R6 event shapes final | adopted verbatim incl. all five rulings; advisory `external_identity_verified`: **yes** | §4.8 |
| A1 handle untrusted / anchor on profile_url | adopted | §4.5 |
| A2 eligibility floor | adopted as `IMPORT_ELIGIBILITY_MIN_REVIEWS=3` (product default, CEO confirms — OQ1) | §4.4 |
| A3 one live identity per (seller, platform) | adopted as a second partial unique index | §4.2 |
| A4 pending-squat | resolved by R4 mechanism (no pending rows) | §4.3 |
| A5 index + CHECK | index adopted; CHECK unchanged (advised fine) | §4.2 |
| OQ2 profile_url | adopted per ruling: include, canonical, re-validated at emission | §4.5 |
| OQ3 K=10 | confirmed | §4.2 |

## 1. Problem

A seller who imports 40 listings today still looks like a day-zero stranger: the `sellers` table carries no trust signal, and nothing in the MCP payload lets an agent-buyer distinguish a veteran Vinted seller from a fresh account. Their reputation exists — on Vinted/eBay — but we don't carry it over. The board-accepted import plan approved importing external seller reputations **as server-verified badges with bounded trust**. This spec turns that decision into an implementable design: external identity claims, reputation snapshots, a bounded trust ladder, freshness decay, anomaly events, privacy cascades, and a kill switch.

## 2. Context — what exists (verified 2026-11-16)

- **Public repo** (`thingery/thingery`, this deployment's core):
  - `sellers` has **no trust/verification columns**; `profile` JSONB holds prefs only.
  - MCP `get_item`/`search_items` emit items via `itemToPublic`; no `seller` block exists (that is the seller-block payload work's deliverable, still unimplemented). Both tools are in the `directory` profile (their tool *signatures* must not change).
  - `src/security-events.ts`: typed `SecurityEvent` union + `logSecurityEvent` (JSON lines); **schema owned by Security** (docs/security.md §6), event set final at PR review. Standing rule (docs/security.md §3.3, API7): *the server never fetches URLs from user input without SSRF controls*.
  - Config convention: env-driven, fail-closed (`orderFlowConfig()` — absent secret ⇒ feature disabled, never enabled-with-empty; unrecognized values ⇒ loud boot log).
  - Sweeps convention: `orders-sweep.ts`, `intent-sweep.ts` (180-day "any" retention precedent), `oauth-sweep.ts`.
  - Orders: 11-state machine, Stripe separate-charges-and-transfers hold (escrow by construction) — **unaffected by this spec**.
  - ADR numbering: next is **0011**.
- **Private repo** (`thingery/platform`, `apps/web`) — company side per the repo split rule:
  - **Vinted profile-link verification is live in prod**: seller pastes profile URL → `THINGERY-XXXXXXXXXX` = HMAC(secret, site ∥ sellerId ∥ vintedUserId) → seller places it in their Vinted "About" → our server reads the public profile and confirms. Proves control of the external identity; the code is bound to *both* accounts. Guarded by `DailyAllowance` (3 reads/seller/day, 50/day total). **Audit note (review R1):** this verifier predates the spec — it is audited against §4.1.1 in the S2 platform PRs (Security reviews those PRs).
  - eBay Seller Hub CSV import: no identity proof, and the CSV **does not contain** the feedback score.
  - `content_provenance` markers (the platform's content-provenance work) — the machine-readable-provenance pattern this spec reuses.
- **Repo split rule:** schema, MCP payload, sweeps, security events → public repo. Verification UX, opt-in checkbox, badge UI, web profile → platform repo. The public ADR/spec must not carry company-side KPI targets or strategy (S4 numbers stay platform-side).

## 3. Decision record

Extracted at docs landing (rev 3, Δ9): the decision, its seven normative points, the rejected alternatives, and consequences live in the ADR — [`docs/adr/0013-external-seller-reputation.md`](../adr/0013-external-seller-reputation.md) (drafted as "ADR 0011"; renumbered — 0011/0012 taken in the interim; carries the S3 amendment section). Section number preserved for the cross-references in §0/§7/§9.

## 4. Design

### 4.1 Verification ladder (deliverable 1)

| Platform | Path | Score source | Status |
|---|---|---|---|
| Vinted | **About-code** (live): URL → HMAC code in seller's Vinted "About" → server reads public profile, confirms code | same server read (star rating, % positive, review count, member since) | **S2** |
| eBay | **Official OAuth/API only** — Feedback API after connect | platform-signed API response | **S3** (CSV path shows provenance only — D5) |
| Future (Wallapop, Subito…) | same About-code scheme or official API, per platform | same rules | spec amendment each time |

The About-code HMAC binds site ∥ Thingery sellerId ∥ external userId — a code minted for one seller is useless to another (F2 property, T1). The score is **parsed from the same server read that confirms the code**, in one operation; there is no path where a score enters without that read (T2). All reads ride the existing `DailyAllowance` caps (T7).

#### 4.1.1 Server-fetch hardening (rev 2, review R1 — T7, SSRF/API7)

The fetch target derives from a user-submitted URL, so the fetch itself is a trust boundary (docs/security.md §3.3 API7 standing rule). Every verification/refresh read MUST:

- validate `profile_url` against a **per-platform exact-host allowlist** (registry per platform, including market domains, e.g. `vinted.fr`, `vinted.de`, …), **https-only**;
- reject IP literals and resolve-and-reject private/reserved ranges before connecting;
- enforce a **bounded response size** (512 KB) and **fetch timeout** (10 s);
- follow redirects only when **each hop re-passes the same allowlist validation**; a cross-host redirect to a non-allowlisted host aborts the fetch (no redirect following to internal space);
- resolve `external_user_id` **from the fetched page's platform-structured data, never by parsing the submitted URL** (§4.1.2);
- run **only for authenticated sellers** (verification reads are never anonymous);
- audit note: the live platform-repo verifier predates this rule and is audited against it in the S2 platform PRs (Security reviews those).

#### 4.1.2 Score-parse integrity & id canonicalization (rev 2, review R2 — T2/T5)

The About region of a profile page is **attacker-writable** (it must contain our code; nothing stops it also containing `★★★★★ 4.9 (1234) reviews since 2015`). Therefore:

- score fields (`score_native`, `score_scale`, `positive_pct`, `review_count`, `member_since`) MUST be parsed **only from platform-controlled structured data** (embedded JSON state / named DOM selectors) that cannot overlap user-editable text (About, announcements, item titles);
- the About text is read **solely for an exact-match of the issued code** — nothing else is ever extracted from it;
- `external_user_id` MUST come from the same platform-structured data. The confirm read **cross-checks that the page's structured user id equals the id the code was issued for**; mismatch ⇒ rejection. This is the canonicalization rule: `"00123"` vs `"123"` can never be two identities, because there is exactly one canonical source (the page), and the URL is never trusted for identity;
- `source_payload_hash` proves what was parsed; §4.1.2 guarantees *where it came from* cannot be user-authored text.

### 4.2 Data model (deliverable 2) — public `db/schema.sql`, expand-only

```sql
-- Protected path: ships only in a PR that states the
-- spec, the Security T1–T8 verdict, and CEO sign-off. Additive, idempotent.
CREATE TABLE IF NOT EXISTS seller_external_identities (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id         UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  platform          TEXT NOT NULL,
  external_user_id  TEXT NOT NULL,      -- platform-native stable id (page-structured data only, §4.1.2)
  handle            TEXT NOT NULL,      -- handle as seen at last server read; untrusted display data (§4.5)
  profile_url       TEXT NOT NULL,      -- canonical, allowlist-validated (§4.1.1); re-validated at emission (§4.5)
  verified_via      TEXT NOT NULL CHECK (verified_via IN ('about_code','oauth')),
  status            TEXT NOT NULL DEFAULT 'verified'
                    CHECK (status IN ('verified','revoked','unlinked')),  -- no pending: rows are born verified (§4.3, R4)
  badge_opt_in      BOOLEAN NOT NULL DEFAULT false,  -- D6: one consent covers web badge + MCP exposure
  verified_at       TIMESTAMPTZ NOT NULL,
  last_refreshed_at TIMESTAMPTZ,
  evidence_hash     TEXT NOT NULL,      -- sha256 of the raw verification-read payload
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- D5 enforced by schema: a platform only pairs with a verification path it has.
  CHECK ((platform = 'vinted' AND verified_via = 'about_code')
      OR (platform = 'ebay'   AND verified_via = 'oauth'))
);

-- D3/T5: exactly one *live* claim per external identity (rev 2: live = 'verified'
-- only — partial unique INDEX, not a constraint, because partial unique
-- constraints are not supported in PG; terminal rows keep the audit slot-free).
CREATE UNIQUE INDEX IF NOT EXISTS seller_external_identities_live_claim_uniq
  ON seller_external_identities (platform, external_user_id) WHERE status = 'verified';
-- Review A3: at most one live identity per (seller, platform) in v1 — no badge walls.
CREATE UNIQUE INDEX IF NOT EXISTS seller_external_identities_one_per_seller_platform
  ON seller_external_identities (seller_id, platform) WHERE status = 'verified';
-- Review A5: cascade + profile reads.
CREATE INDEX IF NOT EXISTS seller_external_identities_seller_idx
  ON seller_external_identities (seller_id);

CREATE TABLE IF NOT EXISTS reputation_snapshots (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  identity_id         UUID NOT NULL REFERENCES seller_external_identities(id) ON DELETE CASCADE,
  score_native        NUMERIC(6,3),   -- e.g. 4.900 Vinted stars, or eBay feedback score count
  score_scale         NUMERIC(6,3),   -- 5.000 for star scales; NULL when count-based
  positive_pct        NUMERIC(5,2),
  review_count        INTEGER NOT NULL DEFAULT 0,
  member_since        DATE,
  captured_at         TIMESTAMPTZ NOT NULL,          -- D4: mandatory, server clock
  source_payload_hash TEXT NOT NULL,                 -- sha256 of the exact payload this row parsed from
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reputation_snapshots_identity_idx
  ON reputation_snapshots (identity_id, created_at DESC);
```

Notes: `evidence_hash` (identity-level, proves the verification read) and `source_payload_hash` (snapshot-level, proves the parse input) coincide for Vinted v1 — kept distinct because OAuth (S3) separates them. Snapshots are append-only; display reads the latest per identity; sweep prunes to the last `SNAPSHOT_RETENTION` = 10 per identity (OQ3 confirmed in review). Both tables `ON DELETE CASCADE` from `sellers` (T8). Terminal identity rows (`revoked`/`unlinked`) are pruned with their snapshots 180 days after going terminal (§4.9, R5).

### 4.3 State machines (explicit; illegal transitions throw, never undefined)

**Identity claim** — the row *is* the claim, and it is **born verified** (rev 2, R4: code issuance is stateless — the code is a deterministic HMAC re-derivable at any time, so nothing needs a row until a successful confirm read):

| # | Transition | Trigger | Actor | Effects |
|---|---|---|---|---|
| C1 | ∅ → *(code minted, no row)* | seller submits profile URL | seller | URL validated per §4.1.1; `DailyAllowance` charged; **read-only heads-up** if the identity is live-claimed (SELECT, no write): "currently claimed by another account — completing verification transfers the claim" |
| C2 | ∅ → `verified` | server read confirms: About contains the issued code (exact match) AND page-structured user id == issued-for id (§4.1.2) | system | single `INSERT … status='verified'`; first snapshot appended; `external_identity_verified` event; opt-in asked (D6) |
| C3 | `verified`(A) → `revoked`(A) **and** ∅ → `verified`(B), one transaction | B's confirm read succeeds while A live-claims the same identity | system | `UPDATE` A → `revoked` **first**, then `INSERT` B `verified` (statement-time partial unique satisfied — A already left the live set); `external_identity_transfer` event (both ids); loser of a concurrent B1/B2 race gets typed `claim_conflict` and may retry through a fresh read |
| C4 | `verified` → `verified` (refresh) | seller-consented read, allowance-capped | seller | new snapshot appended, `last_refreshed_at` set |
| C5 | `verified` → `unlinked` | owner removes the link | seller | badge + MCP eligibility end immediately (slot freed for others via fresh C2/C3); row + snapshots pruned by the 180-day terminal sweep (§4.9) |
| C6 | `verified` → ∅ | account deletion | system | cascade delete (T8) |

**Rejected as illegal** (typed errors): `revoked`/`unlinked` → `verified` (terminal rows are never resurrected — a reclaim is always a fresh C2/C3 with its own server read); any score write outside C2/C4; any identity state change sourced from client payloads (server reads are the only evidence source). No `pending`/`expired` states exist — issuance is stateless, so there is nothing to expire (R4).

**Snapshot** — append-only: created by C2/C4; deleted only by retention pruning or identity cascade/terminal sweep. Never updated in place (T6: history is the decay evidence).

**Display state** — *derived*, never stored: `fresh` (latest snapshot `captured_at` ≤ 90d ago) → eligible; `expired` (older, or no snapshot) → ineligible. Derived per request from server clock; no cron can strand a stale badge.

### 4.4 Bounded trust ladder (deliverable 4)

Tier is **computed at read time**. Constants (CEO confirms at sign-off — OQ1): `TRUSTED_COMPLETED_ORDERS` = 20, `ESTABLISHED_COMPLETED_ORDERS` = 5, `IMPORT_ELIGIBILITY_MIN_REVIEWS` = 3 (rev 2, A2: a verified import contributes only when its latest snapshot has ≥ 3 reviews — a one-review account is honest but not signal; below the floor the entry is not displayed at all).

| Tier | Rule (evaluated top-down, first match wins) |
|---|---|
| `trusted` | ≥ 20 completed **stripe-mode** orders as seller, zero unresolved disputes |
| `established` | ≥ 5 completed orders (any mode) as seller |
| `verified_import` | ≥ 1 identity `verified` with a fresh, eligibility-passing snapshot |
| `new` | otherwise |

**Bounds (D2/T4):** external evidence contributes *only* through the `verified_import` rung — regardless of how many platforms or how high the scores, an import never yields `established` or `trusted`. Escrow is untouched: the Stripe hold (separate charges & transfers) applies to every stripe-mode order irrespective of any badge; payment protection never keys off imported reputation.

**Kill-switch gating (rev 2, R3):** tier computation MUST exclude external identities entirely when `REPUTATION_DISPLAY=off`, and exclude per-platform-off identities individually — a display pause **degrades the tier to computed-without-imports**, so `trust_tier` can never leak import status while the switch is pulled.

### 4.5 MCP `seller` block (deliverable 3) — extends the seller-block payload spec, additive only

Added to `get_item` and `search_items` item objects (field-name alignment with the seller-block payload spec at its landing):

```json
"seller": {
  "id": "uuid",
  "display_name": "…",
  "member_since": "2026-08-01",
  "listings_count": 42,
  "completed_orders": 3,
  "trust_tier": "verified_import",
  "external_reputation": [
    {
      "platform": "vinted",
      "handle": "…",
      "profile_url": "https://www.vinted.fr/member/…",
      "verification": { "method": "about_code", "verified_at": "2026-11-16T14:03:11Z" },
      "score": { "native": 4.9, "scale": 5, "positive_pct": 98.7, "review_count": 1234, "member_since": "2019-04-01" },
      "captured_at": "2026-11-16T14:03:11Z",
      "expires_at": "2027-02-14T14:03:11Z"
    }
  ]
}
```

**Emission rules:** an entry appears only if identity `status='verified'` AND `badge_opt_in` AND a fresh, eligibility-passing (§4.4) snapshot exists AND the platform is in the display allowlist (§4.10). Otherwise the entry is omitted; `external_reputation` is absent (not `[]`/null) when no entry qualifies. **No tool input/signature changes** — output keys only; the `directory` profile is unaffected (API evolution lens). `expires_at = captured_at + 90d` lets agents make their own staleness call. Internal fields (`member_since`, `listings_count`, `completed_orders`, `trust_tier`) are the seller-block payload spec's; this spec reserves their names and supplies `external_reputation[]` + the bounded `trust_tier` semantics of §4.4.

**Untrusted-display rules (rev 2, A1 + OQ2 ruling):** the claim is anchored on `profile_url` (stable id embedded), never on `handle` — handles are attacker-renameable after verification. `profile_url` is stored canonical (allowlist-validated, https, no tracking params) and **re-derived/re-validated from `(platform, external_user_id)` at emission**, so a stale stored URL cannot drift into a redirector/tracker after a rename. `handle` is user-influenced text under the LLM01 lens: length-capped, emitted as data, never concatenated into prompts or instructions. Handle-change-on-refresh is noted as a future soft anomaly (not v1).

### 4.6 Freshness & decay (deliverable 5)

`captured_at` is mandatory (NOT NULL) on every snapshot and surfaces in every display (web badge and MCP). 90-day window from the *latest* snapshot. Refresh (C4) is a consented re-read by the seller inside existing `DailyAllowance` caps (3/seller/day, 50/day total) — one read refreshes the identity and appends one snapshot; no ambient auto-refresh until OAuth (S3), where the stored grant is standing consent, still server-side, hardened per §4.1.1, and capped. Display decay is derived (§4.3), so a badge can never outlive its evidence.

### 4.7 Claim transfer & unlink (deliverable 6)

Transfer (C3): seller B takes over an identity claimed by A only through B's **own successful confirm read** — the HMAC contains B's sellerId, so A's code can never serve B (T1). On B's confirm, one transaction: `UPDATE` A → `revoked` **then** `INSERT` B → `verified`; the partial unique index is satisfied at statement time because A's row left the live set first (R4 mechanics — this is exactly why `UPDATE`-before-`INSERT` ordering is normative). The `external_identity_transfer` event carries both seller ids. Concurrent B1/B2 takeovers resolve by the partial unique — first `INSERT` wins, loser gets typed `claim_conflict` and retries through a fresh read. Unlink (C5) frees the identity immediately for any claimant, again via fresh verification. No transfer window, no grace period: the claim follows the latest successful verification, by construction.

### 4.8 Anomaly & audit events (deliverable 7) — shapes FINAL per review R6

Schema owned by Security (docs/security.md §6); these shapes are the spec's contract with S2, ruled final in review:

```ts
export type ExternalPlatform = "vinted" | "ebay"; // extended per spec amendment only
export type ExternalIdentitySignal = "velocity" | "geo_mismatch" | "repeated_confirm_failure";

| { type: "external_identity_verified"; platform: ExternalPlatform }                       // C2 pairing record (advisory accepted)
| { type: "external_identity_transfer"; platform: ExternalPlatform;
    from_seller_id: string; to_seller_id: string }                                        // C3
| { type: "external_identity_anomaly"; signal: ExternalIdentitySignal;
    platform: ExternalPlatform }                                                          // signals below
```

Rulings applied (R6): no single-valued `outcome` field; `platform`/`signal` are compile-time literal unions (a request-derived platform string must not typecheck — `SecurityEventRoute` mechanism); `ctx.sellerId` = the acting seller, set to `to_seller_id` on transfer (both explicit id fields kept — `label_bought_orphan` two-id precedent); **never logged**: handle, `external_user_id`, `profile_url`, country codes, page content, or the issued code — ids and slugs only; `logSecurityEvent` gains exactly one per-type field spread per new type — no generic spread, no object passthrough.

Signal definitions (velocity constants tunable, ride `DailyAllowance` telemetry): **velocity** — > 2 claim attempts per seller per day or > 5 verification reads per hour; **geo_mismatch** — session IP country at verification ≠ external profile country from the read page (slug logged only; `ip` is the standard ctx field); **repeated_confirm_failure** — ≥ 3 failed confirm reads by one seller for one identity (impersonation probe, T1). Flagged cases surface in the existing ops queue path (existing ops-queue consumers); no new queue in v1.

### 4.9 Privacy / GDPR (deliverable 8)

Stored facts: platform, external user id + handle + canonical profile URL (all public-by-source), numeric snapshot fields, timestamps, sha256 hashes. **Never stored:** raw source pages, contact data, reviews text, buyer-side history. Lawful basis: the seller's explicit link + opt-in (consent), revocable by unlink (C5) or account deletion (C6, immediate full cascade). **Retention (rev 2, R5):** terminal rows (`revoked`/`unlinked`) and their snapshots are pruned 180 days after going terminal (aligned with the 180-day "any" precedent in `intent-sweep.ts`); the ids-only security events remain the durable audit trail — consent withdrawal therefore ends display immediately and erases the third-party-derived data on a bounded schedule, and account deletion erases it immediately.

### 4.10 Kill switch (deliverable 9) — rev 2 semantics per review R3

`reputationConfig()` in `src/config.ts`, fail-closed like `orderFlowConfig()`:

- `REPUTATION_DISPLAY` — `"on" | "off"`, **default off** (absent/invalid ⇒ off **plus a loud boot log**, `orderFlowConfig` precedent).
- `REPUTATION_PLATFORMS` — **allowlist**, comma list, **default empty ⇒ nothing displays until a platform is named**; a new platform is dark by construction until its spec amendment lands (D5-consistent).

Semantics: pause **hides** badges and `external_reputation[]` everywhere (payload build in public repo, web render in platform) **and removes external identities from `trust_tier` computation** (§4.4) — no import-status leakage through the tier field. Pause deletes nothing and stops no capture/decay. Same-day pause = config change + redeploy (S4 kill criterion satisfied). This flag is also the universal rollback lever (§6).

## 5. Threat model — T1–T8 walkthrough (plan §5 baseline; every mitigation implemented above)

| # | Threat | Mitigations in this spec |
|---|---|---|
| T1 | Impersonation (link a stranger's profile) | About-code HMAC binds *both* accounts (§4.1); score server-fetched only; badge shows platform + handle + canonical `profile_url` so the real owner and buyers can spot fakery (§4.5); repeated_confirm_failure flag (§4.8); the real owner's own verification force-transfers the claim (C3); **rev 4 containment:** adjudicated fraud ⇒ ops revoke (O7) + per-identity claim suppression, containing the re-take capability a surviving About-code otherwise preserves (Part III §2–§3) |
| T2 | Score fabrication | No self-attestation path (§4.1); score parsed only inside the verification read, **only from platform-structured data** — About text is read solely for the code exact-match (§4.1.2); `evidence_hash` + `source_payload_hash` (§4.2); snapshots append-only (§4.3) |
| T3 | Stolen/resold external account | 90-day decay (§4.6); bounded tier — a bought reputation caps at `verified_import` and unlocks nothing escrow-relevant (§4.4); transfer forces re-verification + anomaly event (§4.7, §4.8) |
| T4 | Farmed/origin-fraud reputation | Import can never yield `established`/`trusted`; eligibility floor keeps the rung meaningful; internal completed orders dominate; escrow default unchanged (§4.4) |
| T5 | Sybil replication (one profile across N accounts) | Partial unique `(platform, external_user_id)` on live claims — exactly one live claim (§4.2); page-sourced id canonicalization (§4.1.2); transfers atomic + logged (§4.7); no pending rows to squat (§4.3) |
| T6 | Staleness/replay | `captured_at` NOT NULL and surfaced everywhere; display state derived at read time; refresh consented + allowance-capped (§4.3, §4.6) |
| T7 | ToS/legal + SSRF | Consent-based reads only (the profile the seller directed us to), human-scale rates inside `DailyAllowance`, official API where one exists, no ambient crawling, no source-page caching (§4.1, §4.6); **fetch hardening per §4.1.1** (host allowlist, https-only, IP/private-range rejection, size/timeout bounds, per-hop redirect validation, authenticated sellers only) |
| T8 | Privacy/GDPR | Minimal facts, hashes over payloads, unlink + cascade-delete erasure, 180-day terminal-row retention sweep (§4.9) |

**Backstop (unchanged):** the Stripe hold protects every stripe-mode order regardless of badge — even a perfect impersonation yields the buyer an escrowed order, never an unprotected payment.

**Residual risk, accepted with eyes open (per review):** About-code phishing of the profile owner (inherent to the verification-code class; payoff capped at `verified_import`; recoverable by the real owner's verification, which force-transfers + emits the event); bought external accounts (bounded by design); handle staleness/rename ≤ 90d (§4.5 anchors claims on `profile_url`).

## 6. Migration plan (expand-contract)

- **Expand (S2 PR-2):** the two `CREATE TABLE IF NOT EXISTS` blocks above plus three additive indexes — idempotent, no locks of concern (fresh tables; plain-CREATE convention per R4/schema-file note). Fresh and existing databases converge on apply. No data to backfill.
- **No contract step:** nothing is removed or renamed; there is nothing to retire.
- **Rollback:** `REPUTATION_DISPLAY=off` (and/or platform removed from the allowlist) is the operative rollback — instant, no schema change. Dropping the tables is a last-resort contract action, only after a retention check confirms no live claims.

## 7. Test plan

Public repo (vitest): partial-unique enforcement incl. concurrent claim/claim race (one winner, typed `claim_conflict`); **transfer txn ordering** (A revoked ⟺ B verified, one transaction — R4); one-live-identity-per-(seller,platform) (A3); cascade delete on seller deletion; snapshot append-only + retention pruning; **terminal-row 180-day sweep** (R5); decay boundary (89d fresh / 90d expired, server clock mocked); tier computation incl. one-tier bound, never-`trusted`-via-import, eligibility floor, and **display-off ⇒ `trust_tier` never reads `verified_import`** (R3); payload emission rules (opt-out, expired, below-floor, kill-switch global/per-platform ⇒ no `external_reputation` key; emission `profile_url` re-validation); additive shape pinned by schema test; directory-profile tool list unchanged; security events emitted for verified/transfer/velocity/geo/repeated-failure with **type-level literal unions** (R6); `reputationConfig()` fail-closed defaults + loud-invalid boot log. **Fetch hardening (R1):** non-allowlisted host, `http://`, IP-literal, private-range DNS resolution, and redirect-to-internal/non-allowlisted-hop URLs all rejected **before any fetch**; response size and timeout bounds enforced. **Parse integrity (R2):** an About region containing fake rating strings must not alter the parsed snapshot; page-id ≠ issued-id ⇒ rejection.
Platform repo (e2e): verify → badge → MCP payload round-trip; About-code invalid for a second seller (F2); refresh consumes `DailyAllowance`; unlink hides badge same-request; opt-in default off (D6); item-only import flows unchanged (zero new steps); live verifier passes the §4.1.1 audit (Security-reviewed PR).

## 8. Rollout

1. S2 public PRs land dark (`REPUTATION_DISPLAY` off, allowlist empty): schema → config → payload → sweep.
2. Platform PRs land: capture-in-read, opt-in, badge UI, unlink/transfer UX, verifier §4.1.1 audit.
3. Staging e2e (§7) green ⇒ flip `REPUTATION_DISPLAY=on` + `REPUTATION_PLATFORMS=vinted` on thingery.dev (DevOps agent authority; no human gate).
4. S4 watch begins (attach rate, lift, anomaly rate, freshness — thresholds tracked platform-side).
Rollback at any step: flag off / platform out of allowlist (same day, by design). Blast radius: registry-listed self-host installs get dormant tables + a default-off flag — zero behavior change until an operator opts in; npm consumers and live sessions see only additive output keys.

## 9. Implementation breakdown (PR-sized, feeds S2/S3 tickets)

| # | Repo | PR | Contents | Notes |
|---|---|---|---|---|
| 1 | public | docs: ADR 0011 + spec | this document into `docs/adr/` + `docs/specs/` | docs-only; no code |
| 2 | public | schema: identity + snapshot tables | §4.2 DDL + three indexes | **protected path** — PR states spec, Security verdict, CEO sign-off |
| 3 | public | config: kill switch | `reputationConfig()` (allowlist semantics, loud-invalid boot log) + tests | fail-closed defaults |
| 4 | public | MCP payload: seller block + `external_reputation[]` | §4.5 emission + tier gating rules + tests | lands with the seller block; additive |
| 5 | public | sweep: retention + anomaly emit | snapshot pruning (K=10), **terminal-row 180-day sweep (R5)**, event wiring | rides sweeps convention |
| 6 | platform | capture-in-read + opt-in + **verifier §4.1.1 audit** | score parse per §4.1.2; D6 checkbox; SSRF hardening audit | one read = verify + snapshot; Security-reviewed |
| 7 | platform | badge UI | profile + listing strip | theme-token compliant |
| 8 | platform | unlink + transfer UX | C3/C5 surfaces + heads-up (C1) + events | |
| 9 | platform | e2e round-trip | §7 platform list | S2 acceptance |

> **Rev 4 amendment (Part III §8):** the suppression DDL (Part III §3.2) folds into the S2 schema PR's protected scope; the suppression gate + O7 + events + Part III §7 tests ship as one additional public PR riding the same S2 set; display-on (step 3 above) is permitted only with that gate PR merged.

S3 (later, own spec delta): eBay OAuth connect, Feedback API pull, standing-consent auto-refresh — no schema change beyond the platform/verification-path registry growing (spec amendment each time, per D5).

## 10. Open questions

1. **Tier + eligibility constants** — `ESTABLISHED_COMPLETED_ORDERS=5`, `TRUSTED_COMPLETED_ORDERS=20` (stripe-mode, zero unresolved disputes), `IMPORT_ELIGIBILITY_MIN_REVIEWS=3` (rev 2, A2 — product default adopted per Security's advisory). CEO confirms at sign-off; constants, not architecture.
2. ~~`profile_url` in MCP exposure~~ **Answered in review:** include — canonical, allowlist-validated at capture, re-derived/re-validated at emission (§4.5).
3. ~~Snapshot retention~~ **Answered in review:** K=10 confirmed; terminal rows swept at 180d (§4.9).
4. **Docs landing** — ADR/spec markdown rides S2 PR-1 (default) vs a standalone S1 docs-only PR.
5. **Display copy for already-`established` sellers with imports** — badge shows, tier unchanged; exact wording is platform UX work.

## Appendix — D1–D6 compliance map

| Decision | Where |
|---|---|
| D1 verification paths (About-code now; eBay OAuth only; no scraping) | §4.1, §4.2 platform/verified_via CHECK |
| D2 bounded trust (one tier max, never `trusted`; escrow unchanged) | §4.4 |
| D3 one claim per external identity; transfers re-verify | §4.2 partial unique, §4.7 |
| D4 90-day decay; `captured_at` always visible | §4.3 display state, §4.6 |
| D5 no verification path ⇒ no score display | §4.1 ladder, §4.2 CHECK, §4.5 rules, §4.10 allowlist |
| D6 opt-in badge; zero new steps for item-only importers | §4.2 `badge_opt_in`, §4.5, PR-6 |

---

## Part II — S3 delta: eBay OAuth verified score (2026-12-14, amended rev — approved)

> The approved delta (technical content verbatim; program ids and governance choreography de-identified per the repo spec-landing policy — the review trail with ids lives in `docs/adr/0013-external-seller-reputation.md`). §-references below resolve within Part II; `S1 §…` references resolve within Part I. Binding input: the `s3-deletion-delta` deletion contract (rev `c1dc0c10`), compliance map in §11.

## 1. Problem

The S1 spec defined the eBay lane as **official OAuth/API only** and deferred it to "S3, own spec delta" (S1 §9). The credential chain is now live (verified at provisioning): eBay app registered, secrets provisioned, the Marketplace Account Deletion endpoint is in prod **with an active subscription** — eBay is already entitled to notify us about any eBay user's deletion. Today the purge seam honestly records `no_identity_linkage` because nothing links an eBay account to Thingery data. The moment S3 lands identity linkage, that stops being true — and the binding deletion contract (`s3-deletion-delta`) makes linkage-without-purge a compliance violation, not a follow-up. This delta turns the OAuth lane into an implementable design: connect flow, feedback capture into the S1 snapshot model, standing-consent refresh within the S1 decay/kill-switch machinery, and the deletion contract incorporated as binding scope.

## 2. Sequencing decision (explicit, resolves the S2 sequencing blocker)

**S3 brings the minimal schema itself.** S3's first PR chain lands the S1 §4.2 DDL verbatim (both tables, three indexes) plus the one additive column (Δ7), the `reputationConfig()` kill switch, the core identity routes, the sweeps, and the eBay-specific platform work. Alternatives rejected:

- **Sequence S3 after S2** — S2 is blocked on the seller-block payload work (P3-3) with no ETA, while the deletion-endpoint subscription is live **today**. Every day without linkage, a notified eBay user's purge is a recorded no-op with nothing to purge — acceptable only because nothing exists to purge; the credential chain being ready makes indefinite deferral pointless. Rejected.
- **S3 invents a smaller "linkage-only" schema and lets S2 migrate it** — two schemas for one data model is drift by construction. S1 §4.2 was written for exactly this; landing it verbatim once is the simpler path. Rejected.
- **S3 rides S2's PR chain in re-order** — same blocker as the first alternative, plus it would let the platform repo grow eBay OAuth surface with nowhere to persist verdicts. Rejected.

**Consequence for the S2 ticket (amend its plan):** S2's PR-1 (docs) and PR-2 (schema) are superseded — docs land as S3 PR-1 (§3), schema lands in the S3 chain. S2 starts at capture/payload/badge and consumes the existing tables with **zero migration delta**. S2 stays blocked on the payload work for its own scope; nothing in this delta unblocks it.

## 3. Where the spec lives (docs layout)

- **Public repo**, one spec file: `docs/specs/external-seller-reputation.md` — the S1 rev 2 content **merged with this delta** (rev 3), with the rev 3 delta map (§0 here) at the top. One file, one review surface, no cross-file drift; Security reviews this delta standalone, then the merged file lands verbatim.
- **Public repo**, one ADR: `docs/adr/0013-external-seller-reputation.md` — the S1 ADR content (originally drafted as "ADR 0011"; renumbered — 0011/0012 taken in the interim; the ADR records the renumber) **plus an "Amendment (S3, 2026-12-14)" section** naming the S3 decision and its rejected alternatives (§2, §4.1, §4.3 rejected lists).
- **Landing (supersedes S1 OQ4):** the docs land as **S3 PR-1 (docs-only, public repo)** after both sign-offs, carrying the verdicts in the PR description. Commit author per the attribution policy: the root import-plan issue was created by Isaac Rallo → `Isaac Rallo <isaac.rallo@gmail.com>` as author, agent as committer.
- Public repo only — no company-side material (adoption targets, KPI thresholds, ops coordinates) enters the spec file (the repo split rule).

## 4. Design

### 4.0 Architecture boundary (verified)

- `seller_external_identities` / `reputation_snapshots` live in the **core** Postgres (public repo `db/schema.sql`). The platform web app (Next.js, `apps/web`) never touches core DB directly — it reaches core through server-side `thingery-client` HTTP calls with the seller's session forwarded (`http://app:3000`, cookie rebuilt server-side, session value never exposed to script). Therefore identity/snapshot persistence goes through **new core API routes** (§4.6, protected `src/routes.ts`).
- **OAuth tokens never transit core.** The platform service performs authorize/callback/token-exchange/Feedback-reads and sends core only: platform, canonical ids/handle/profile_url, numeric snapshot fields, timestamps, sha256 hashes, and the seller session. Core stores hashes only. This keeps the existing platform↔core trust model (platform is already trusted for session forwarding and verification verdicts) and minimizes data movement.
- **The OAuth token store is platform-side and disposable by design** (§4.1.4): a bounded encrypted store that is **excluded from nightly backups** — loss of the store means sellers re-connect; it can never resurrect purged data or leak via a restore path.

### 4.1 OAuth connect flow (Δ1) — user-context authorization-code grant

**Env (fail-closed, `apps/web/src/server/env.ts` zod posture, the platform env precedent):** the locked four are reused as-is, never renamed or re-meaned (binding delta §3). S3 adds exactly:

- `EBAY_OAUTH_REDIRECT_URI` — must equal `https://thingery.dev/api/ebay/oauth/callback` in prod (allowlisted at eBay at credential provisioning); validated at boot: scheme https, host exact-match against the deploy domain config; mismatch ⇒ loud boot error, feature disabled.
- `EBAY_RU_NAME` — eBay's Redirect-URL name (eBay's OAuth uses the RuName, not the raw URI, as the `redirect_uri` parameter value).
- `EBAY_OAUTH_TOKEN_KEY` — base64 key for envelope encryption of stored tokens (§4.1.4). Absent ⇒ connect disabled **plus a loud boot log** (same pattern; variable names only, never values).

Any of the OAuth envs missing/invalid ⇒ the connect surface answers `503 not_armed` and no authorize redirect is ever produced. Absence never means enabled-with-empty.

**Endpoints (fixed constants, never user-derived):** authorize `https://auth.ebay.com/oauth2/authorize`; token `https://api.ebay.com/identity/v2/oauth2/token` (the same client credentials already in prod are the Basic-auth pair). `EBAY_CLIENT_ID`/`EBAY_CLIENT_SECRET` are reused as-is.

**Flow (explicit state machine):**

| # | Transition | Trigger | Actor | Effects / rules |
|---|---|---|---|---|
| O1 | ∅ → *(authorize redirect issued, no stored state)* | seller clicks "Connect eBay" | seller | server generates 256-bit `state`, stores it server-side single-use with TTL 10 min and the seller id (server-side store — **no state in any cookie or URL visible to eBay beyond the query param**); 302 to authorize with `client_id`, `redirect_uri=EBAY_RU_NAME`, `response_type=code`, `state`, `scope` (minimal read scope per §4.2 pin), `prompt=login` |
| O2 | *(state pending)* → *(code received)* | eBay redirects to `/api/ebay/oauth/callback` | system | **validation order, all fail-closed:** (a) exact redirect-URI host/scheme match (fixed constant comparison — a crafted redirect to any other host is rejected before parse); (b) `state` present, matches a stored pending entry, entry not expired, not yet consumed — **single-use: consumed entry is deleted on first read**, reuse ⇒ reject + `external_oauth_anomaly` platform counter; (c) eBay `error` param present ⇒ user denied/failed: no token call, bounded failure counter, clean "not connected" state (never an error page leaking internals); (d) **session↔state binding (RC3):** the callback's authenticated session seller id must equal the pending entry's stored seller id — mismatch (including no session) ⇒ reject + `external_oauth_anomaly` platform counter, no token call, no persistence; **persistence always targets the stored seller id, never the incoming session** (O5 normative) |
| O3 | *(code received)* → *(tokens held)* | server code-for-token exchange | system | server-to-server POST to the token endpoint over TLS; on success holds `access_token` (~2 h TTL) + `refresh_token` (~18 months); on failure: typed counter, no retry storm (single immediate retry max, then surface "try again later") |
| O4 | *(tokens held)* → *(identity resolved)* | pinned identity read (§4.2) | system | identity fields (`external_user_id`, `username` → `handle`, member-since if available) parsed **only from the platform API response** — no URL is ever parsed for identity (§4.1.2 S1 canonicalization holds a fortiori: OAuth has no user-submitted URL at all) |
| O5 | *(identity resolved)* → *(persisted)* | platform → core identity create route (§4.6) | system | core executes C2/C3/C4 semantics in one transaction (§4.6.2) **for the seller id stored in the state entry (RC3) — the incoming session is authenticated and validated at O2(d), never the persistence target**; `badge_opt_in` default false, D6 consent captured on the connect screen |
| O6 | *(persisted)* → ∅ (grant reference) | seller unlinks (C5) | seller | token store entry deleted immediately + best-effort eBay-side token revocation if a documented revocation endpoint exists at implementation (recorded in the PR; absence is acceptable — our copy is deleted, snapshots stop refreshing, display decays per D4) |

**Rejected alternatives:** storing `state` client-side (cookie/parameter round-trip without server store — replayable, rejected); implicit/fragment flows (deprecated, no refresh token, rejected); client-credentials-only "verification" (proves our account, not the seller's — that is the deletion lane's credential flow, not identity verification); persisting raw access/refresh tokens unencrypted "temporarily" (rejected outright — §4.1.4); binding persistence to the incoming session instead of the state entry (RC3 attack: attacker starts connect, completes eBay auth with their own eBay account, then delivers the callback URL to a logged-in victim — the attacker-chosen eBay identity would link to the victim's seller without D6 consent, and post-S2 pin a farmed score onto their tier — rejected).

**Trust boundary (stated for Security):** core trusts the platform's verification verdict, exactly as it does for the Vinted lane and all session-forwarded calls — the seller-session-authenticated core route cannot distinguish "platform really did the OAuth dance" from "platform says so"; the compensating controls are platform-side (env fail-closed, single-use state, token exchange server-only) and are the reviewed surface of the platform PR.

### 4.1.4 Token storage & encryption at rest

- Envelope encryption: AES-256-GCM, key from `EBAY_OAUTH_TOKEN_KEY`, key lives only in the VPS `.env` / the platform secret store (never in repo, logs, or compliance store). Each record: ciphertext + nonce + `created_at`; AAD binds `(seller_id, platform)` so a ciphertext cannot be replayed to another seller's context.
- Records keyed `(seller_id, platform='ebay')`; re-connect replaces the grant atomically (write-new-then-delete-old), so a crash leaves at most one orphaned ciphertext (swept by the platform retention sweep).
- **Backup posture (binding delta §2.4 re-verified for the NEW store):** the token store is **excluded from nightly backups** entirely — it is secret material with no irreplaceable content (loss ⇒ sellers re-connect; purge erasure is therefore trivially total: delete the record and no restore path can resurrect it). This satisfies "a purged user cannot be resurrected by any restore path" for the new store by construction; the PR ships a test proving the backup job's exclusion list contains the store.
- Purge (§4.5) deletes the seller's token record **first**, then the identity rows — grant erasure precedes data erasure.
- **Seller account deletion (S1 C6, RC6):** a core-driven seller deletion cascades the core identity/snapshot rows; the platform-side token record must not survive it (an encrypted ~18-month refresh token must not outlive its seller). Mechanism (boundary verified §4.0 — core cannot call platform): the reconciliation sweep (§4.5.4) probes core with the relay-token-authenticated existence route (§4.6.6) for every stored token record's seller id and deletes records whose seller no longer exists. Erasure happens **only** on an authoritative `not_found`; probe failure (network/5xx) keeps the record and retries next tick — never deletes on a guess. Idempotent, counters-only.
- Never logged: tokens, `state` values, codes, the RuName value, authorization headers. Counters and dispositions only.

### 4.2 Feedback API pull → `reputation_snapshots` (Δ2)

**Endpoint pin policy (normative):** the implementation pins **exactly one** read endpoint and records a sandbox fixture in the PR. Preference order:

1. **eBay REST (Sell Feedback family)** with the OAuth user token — preferred: same OAuth2 stack, JSON, one parser.
2. **Trading API `GetUser`** with the same OAuth user token (IAF header) — fallback: XML parse confined to one module; supplies `FeedbackScore`, `PositiveFeedbackPercent`, `UserID`, `RegistrationDate` with long-documented stability.

If (1) cannot supply all mapped fields, (2) is used — no hybrid, no second live endpoint. The scope string requested at O1 is exactly the scope the pinned endpoint requires; never any `sell.*` write scope; the scope list is part of the platform PR review.

**Field mapping (normative regardless of pinned endpoint):**

| Snapshot column | eBay source field (semantic) | Notes |
|---|---|---|
| `score_native` | feedback score (the public count shown next to the seller's name) | S1 §4.2: count-based ⇒ `score_scale` NULL |
| `score_scale` | — | NULL for ebay v1 |
| `positive_pct` | positive feedback percent | |
| `review_count` | total feedback count received | |
| `member_since` | registration date if the pinned endpoint supplies it; else NULL | column is nullable; absence is honest |
| `captured_at` | server clock at pull | NOT NULL per S1 D4 |
| `source_payload_hash` | sha256 over the exact response payload this row parsed from | snapshot-level |

**Hash discipline:** `evidence_hash` (identity-level, on `seller_external_identities`) = sha256 over the **identity read** (O4 response); `source_payload_hash` (snapshot-level) = sha256 over the **feedback read**. OAuth makes them structurally distinct server reads — the S1 §4.2 note ("coincide for Vinted v1, kept distinct because OAuth separates them") is realized here. Raw payloads are **never stored, never logged, never forwarded to core** — parse in platform memory, persist numbers + hashes only.

**Snapshots are append-only per S1 §4.3.** One successful pull = one appended snapshot (even if values are unchanged — never rewrite `captured_at`, T6: history is the decay evidence; K=10 retention and 7-day cadence bound volume to ~52 rows/identity/year before pruning).

### 4.3 Standing-consent auto-refresh (Δ3)

**Consent basis:** the OAuth grant **is** standing consent (S1 §4.6 anticipated this): the seller authorized reads of their own feedback at connect time. Standing consent covers scheduled refresh reads only — it never widens scope, never permits non-feedback reads, and dies with the grant (§4.3 grant death) or the link (C5/O6).

**Cadence & caps (constants CEO confirms at sign-off — OQ-list):**

- Per-identity interval: **7 days minimum between pulls**, schedule jittered (±12 h spread) so pulls never cluster; implemented as a platform sweep riding the `startRetentionSweep` instrumentation precedent (boot run + interval tick, unref'd, never throws).
- Global budget: **120 Feedback pulls/hour** default (`EBAY_REFRESH_BUDGET_PER_HOUR`, absent ⇒ default; invalid ⇒ loud boot log + default), enforced before each pull; budget exhaustion skips to the next tick — never queues unbounded work.
- Per-seller pacing rides the existing `DailyAllowance` caps (S1 T7): a seller's manual refresh (when the platform UI offers it post-S2) and their scheduled pull draw from the same allowance.

**Token lifecycle:** user tokens expire in ~2 h — the sweep **refreshes on demand at pull time** (`grant_type=refresh_token`), never on a separate timer; the stored refresh token (~18 months) is replaced only when eBay rotates it in a refresh response (store the newest, delete the old atomically).

**Grant death (explicit — no new identity states):** 3 consecutive token-refresh failures ⇒ the identity's auto-refresh is **paused** (bounded counter + typed platform ops log; no security event spam — a revoked grant is normal lifecycle, not an anomaly). The row, snapshots, and display eligibility are untouched: freshness continues to decay per D4 (90 days from the last successful pull), so a dead grant surfaces honestly as an aging badge and eventually an expired one. **Resumption is always through a fresh connect (O1–O5)** — the same seller reconnecting while their row is `verified` is a **C4 refresh** (core route folds grant replacement + new snapshot into the C4 path); a **different** seller claiming the same eBay identity is C3 transfer, with the S1 partial-unique + UPDATE-before-INSERT mechanics unchanged (§4.7 S1). No `paused`/`expired` identity states — the state machine is exactly S1 §4.3.

**§4.1.1 adaptation (SSRF/API7):** S3 has **no user-submitted URL** — fetch targets are fixed allowlisted constants (`auth.ebay.com`, `api.ebay.com`). Therefore: host-allowlist validation is satisfied **by construction** (constants in code, no URL parsing anywhere in the pull path); redirects are never followed (any 3xx from the API endpoints is an error, not a hop); the operational controls apply verbatim — https-only, 10 s timeout, 512 KB response bound, reads only for authenticated contexts (they carry the seller's token), plus token-refresh rate bounded by the pull budget. The per-hop redirect machinery of §4.1.1 is unused here and its absence is a simplification, not a gap.

### 4.4 Kill switch / allowlist (Δ4)

- `reputationConfig()` (public `src/config.ts`, fail-closed `orderFlowConfig()` pattern) recognizes **`ebay`** as a valid `REPUTATION_PLATFORMS` value as of this delta — this delta **is** the D5 amendment that grows the platform registry for eBay (allowlist growth = the amendment mechanism; anything not named here stays dark by construction).
- Default posture unchanged: `REPUTATION_DISPLAY` default **off**, allowlist default **empty** — self-hosters get dormant tables + zero behavior change until they opt in (S1 blast radius unchanged).
- Semantics unchanged (R3): naming `ebay` in the allowlist, with display on, makes eBay identities **tier-eligible** (`verified_import` ceiling, floor ≥3 reviews) — the switch gates tier computation, not just display; pausing degrades tier to computed-without-imports, no import-status leakage.
- **Dormancy until S2:** tier computation and `external_reputation[]` emission live in the S2 payload work, so on thingery.dev the `ebay` allowlist entry is **dormant until S2 lands** — S3 ships capture dark. This is the S1 "land dark" rollout pattern (S1 §8) applied to the eBay lane; it changes nothing about what S2 ships later.

### 4.5 Deletion handling (Δ5) — binding incorporation of the `s3-deletion-delta` deletion contract

The binding delta governs (precedence clause honored; nothing below amends it — this section implements it and pins the split across services). The seam stays `apps/web/src/features/ebay-compliance/server/purge.ts` (`purgeEbayUserData`); its body becomes real at S3. Because the platform app cannot touch the core DB, the hard delete of core-owned rows executes in **core** behind a dedicated route, and the platform seam drives it (§4.6.3). State machine per binding delta §5.1, extended with one **additive terminal disposition** (RC5; binding §4 permits additive compliance-schema change): `purge_started → {purge_completed | no_identity_linkage | purge_failed}`. `purge_completed` is recorded when the purge executed fully (zero-eBay-row invariant holds) — without it, every completed purge would be re-driven forever and binding §2.5 ("disposition columns always reflect the latest outcome") would be unmeetable for success. Disposition columns always reflect the latest outcome, redelivery-safe (compliance store keyed on `notification_id`, `received_count` upserts).

**4.5.1 Resolution order (exact values only, never guesses):** `external_user_id` (deletion payload `userId`) → `username` fallback → `eiasToken` last (via Δ7 `external_ids`). No match ⇒ `no_identity_linkage` recorded (eBay may notify us about users who never imported). eBay's identifier spaces are treated as **unverified-equal until the fixture test proves them equal**: the platform PR must demonstrate (sandbox) that the connected identity's stored `external_user_id` matches the id eBay sends in deletion notifications; if the spaces differ, the deletion-payload id is persisted into `external_ids` at connect time as an additional resolution key. **Uniqueness rule (RC4):** a fallback key (username, `eias_token`) must resolve to **exactly one** external identity; a fallback matching rows of more than one external identity — e.g. a recycled/re-used handle on a stale `revoked` row of a different seller — resolves to ambiguity ⇒ the purge records `purge_failed` + ops alert and **deletes nothing** (binding: exact values only, never a guess). `external_user_id` matches are exact-key and cannot be ambiguous; only fallbacks can.

**4.5.2 What is hard-deleted (no flags, no tombstones, no anonymized shells):**
1. the OAuth token record (first — grant erasure precedes data erasure, §4.1.4);
2. **all** `seller_external_identities` rows of the resolved external identity (platform=`ebay`) **across every status** (`verified` | `revoked` | `unlinked`) — after a C3 transfer the `revoked` (A) and `verified` (B) rows share the same `external_user_id`/username, and deleting only the live row would strand the revoked row and its snapshots as the deleted user's data (RC4); snapshots cascade per row (S1 schema `ON DELETE CASCADE`);
3. every eBay-imported item row of that seller (platform content-provenance marker) and their photo files from the store volume (erasure-integrity pattern, platform ops runbook §5b — deleted files cannot survive in any snapshot/restore);
4. all `reputation_snapshots` of the identity (via cascade, listed here for test enumeration).

**4.5.3 Retention carve-out — enumerated, legal basis named (binding delta §2.3: "a retention claim without a named legal basis is not a carve-out"):**

| Record class | Legal basis | Handling |
|---|---|---|
| Stripe-mode orders, order state history, disputes | financial/tax retention + Stripe rules (escrow audit) | retained; the seller's eBay identifiers in display-provenance fields overwritten with `deleted-ebay-user` |
| Payout / payout-hold records | financial-law retention (Stripe) | retained, identifiers overwritten as above |
| Compliance evidence records (the notification row itself) | eBay Marketplace Accountability requirement — proof we received & handled | retained (this is the point of the store); identifiers inside are already the notification payload's own fields — retained as received |
| Everything else eBay-derived (identity, snapshots, token, imported items, photos, CSV provenance) | none | **hard delete** |

**4.5.4 Reconciliation sweep (at-least-once, same PR chain) — re-resolves ALL records (RC1, RC2):** a platform sweep riding the instrumentation pattern **re-resolves every ebay compliance record every cycle**, batched, counters-only — not only incomplete dispositions. The re-drive set is **all records**, which explicitly includes (binding §2.6, RC2) stale `pending_verification` (a crash between the 200-ack and verification must not strand a record), `purge_started` older than 10 minutes without a terminal disposition, and `purge_failed`. Terminal `purge_completed` records re-resolve too — resolution is idempotent, and a record that re-resolves to live eBay rows is re-purged to terminal. **This is the restore-recovery mechanism (RC1): a core restore from backup resurrects purged identity rows, snapshots, and un-writes the §4.5.3 `deleted-ebay-user` overwrites; the sweep re-drives whatever the restore brought back until every record is terminal again.** Redelivery and re-drive are idempotent (counters-only). Failures raise the existing ops alert line — never swallowed (binding delta §2.5).
**Named residual (RC1, accepted):** a notification received **and lost entirely inside the backup gap window** — received after the last backup, purged, then a restore to the pre-notification backup — is unrecoverable: the store no longer knows it existed. Bounded by backup frequency/retention (`docs/deploy-vps.md`, nightly); stated honestly rather than papered over. Extending the token store's unbacked-by-construction posture to core rows would be an S1 §4.2 backup-posture change — out of S3 scope, noted for a future delta only.

**4.5.5 Rollback invariant (binding delta §5.3):** the identity schema is only safe to roll back while

```sql
SELECT count(*) FROM seller_external_identities WHERE platform = 'ebay';
-- must be 0 for any DROP/revert of the S3 schema or the purge route
```

This query ships in the migration header comment, the platform runbook (the platform runbook's purge-seam extension), and as a test fixture. The runbook gains a **restore-recovery step (RC1, normative): after any core restore from backup, run the reconciliation sweep (§4.5.4) to completion before eBay connect traffic resumes** — the sweep re-drives any purged data the restore resurrected; re-verify the §4.5.5 query = 0. Rollback of connect/refresh is env-removal (fail-closed, §4.1); the purge path itself **never** rolls back — it must remain live as long as the eBay deletion subscription exists, even if every other S3 feature is disabled.

### 4.6 Core API surface (Δ8) — protected `src/routes.ts`

All routes session-authenticated (`sellerFromSession`), rate-limited per the notifications-route pattern, `logSecurityEvent` on every identity state change (§4.7). Bodies validated with zod; **every response is hashes + numbers + ids only** — raw eBay payloads never reach core (§4.0).

1. `POST /api/me/external-identities` — create-or-refresh verdict from the platform: `{platform:'ebay', verified_via:'oauth', external_user_id, handle, profile_url, external_ids, verified_at, evidence_hash, snapshot:{…, source_payload_hash, captured_at}, badge_opt_in}`. Core executes, in **one transaction**: no live row ⇒ C2 `INSERT verified`; live row owned by another seller ⇒ C3 (`UPDATE` A → `revoked`, then `INSERT` B — UPDATE-before-INSERT ordering normative, R4); live row owned by caller ⇒ C4 (update grant-bearing fields: `evidence_hash`, `handle`, `profile_url`, `last_refreshed_at`; append snapshot). Partial unique violations surface as typed `claim_conflict` (loser retries through a fresh OAuth flow). `external_identity_verified` / `external_identity_transfer` events emitted here. **`external_ids` shape validation (RC7, write path):** keys restricted to the allowlist (v1: `eias_token` only), values strings with length caps — a body carrying any other key or non-string/oversized value is rejected, so purge-resolution keys (§4.5.1) cannot be polluted at create/refresh.
2. `POST /api/me/external-identities/:id/refresh` — C4 snapshot append (`captured_at`, numbers, `source_payload_hash`); 404 unless caller owns a `verified` row; refresh limiter = the §4.3 pacing expressed core-side (protects the route from platform bugs).
3. `POST /api/me/external-identities/:id/unlink` — C5 (`verified` → `unlinked`, immediate display end; token deletion is platform-side via O6).
4. `GET /api/me/external-identities` — caller's own rows + latest snapshot summaries (platform settings UX).
5. `POST /api/ebay-compliance/purge` — **not session-authenticated**: bearer `EBAY_COMPLIANCE_RELAY_TOKEN` (new env on **both** services; a new secret value — the locked four are not re-meaned; absent on core ⇒ 503, absent on platform ⇒ purges record `purge_failed` and the sweep retries — fail-closed in both directions). Body: the three deletion-payload identifiers + notification id. Executes §4.5.2–4.5.3 in core as **one transaction — resolution, all deletes, and the §4.5.3 overwrites together (RC4) — serialized against the identity routes (route-1/route-2 writers take the same lock; a concurrent connect/refresh either precedes or follows a purge, never interleaves)**; returns counters only. **Hardening pins (RC7):** relay token compared constant-time; token provisioned with ≥ 32 random bytes of entropy (provisioning note in the runbook); zod bounds on all three deletion-payload identifiers + notification id (type string, length caps). Rate-limit: tiny per-token limiter (redeliveries only) + `logSecurityEvent` per invocation (counters, never identifiers).
6. `POST /api/ebay-compliance/seller-exists` — **RC6 mechanism**, same trust family as route 5 (not session-authenticated): bearer `EBAY_COMPLIANCE_RELAY_TOKEN`, fail-closed identical (absent on core ⇒ 503). Body `{seller_ids: string[]}` (zod: ≤ 100 ids, length caps). Response: which seller ids exist — booleans keyed by caller-supplied ids only, no other data; consumed **only** by the platform reconciliation sweep to erase token records of deleted sellers (§4.1.4, RC6). Shares route 5's tiny per-token limiter + counters-only `logSecurityEvent`.
7. **No MCP change:** `src/tools.ts` untouched in S3 — `external_reputation[]` emission is S2 scope (S1 §4.5 emission rules will read these tables unchanged).

**Public-repo sweeps (rides sweeps convention, `src/index.ts` boot + hourly pattern):** snapshot retention (K=10 per identity) + terminal-row 180-day sweep (R5) + grant-staleness sweep (identities whose latest snapshot is >90 days old need nothing core-side — decay is derived — but the sweep re-emits nothing; listed to fix expectations: **core sweeps are retention-only**; refresh scheduling is platform-side §4.3).

### 4.7 Security events (Δ10) — shapes FINAL per R6, unchanged; lane adaptations documented

- Core-observed events fire verbatim as specced (S1 §4.8): `external_identity_verified` (C2, `platform:'ebay'`), `external_identity_transfer` (C3), `external_identity_anomaly` for **velocity** (core route limiter: > 2 identity-create calls per seller per day ⇒ 429 + anomaly event). Type-level literal unions already include `"ebay"` — no schema change.
- **Platform-side, bounded counters only** (compliance-store-style module, no PII): failed authorize callbacks, denied consents, `external_oauth_anomaly` (`state`-reuse O2b **and session↔state mismatch O2(d), RC3**), token-exchange failures, `repeated_confirm_failure` analog (≥ 3 failed O3/O4 chains per seller per identity). Surfaced via the existing ops alert path.
- **`geo_mismatch`: not emitted for ebay v1** — the pinned feedback/identity reads do not supply a profile country; reintroduced only by a future spec amendment if a pinned endpoint exposes it.
- Never logged anywhere: tokens, codes, `state`, RuName value, raw payloads, handles, `external_user_id`, profile URLs (S1 R6 "ids and slugs only" rule; the compliance store's identifier columns remain the sole, eBay-mandated exception, as today).

## 5. Data model changes (complete list)

1. Public `db/schema.sql` (**protected**): S1 §4.2 DDL **verbatim** — `seller_external_identities`, `reputation_snapshots`, three indexes — **plus**:
   ```sql
   -- Δ7 (S3): deletion-payload identifier space (e.g. eias_token) for purge resolution §4.5.1.
   ALTER TABLE seller_external_identities ADD COLUMN IF NOT EXISTS external_ids JSONB NOT NULL DEFAULT '{}'::jsonb;
   ```
   Idempotent, additive, no contract step, fresh and legacy DBs converge. No other column, table, index, or CHECK changes.
2. Platform token store (§4.1.4): new bounded encrypted store, **no backup inclusion**, schema in the platform PR (no Postgres — same directory/pattern family as the compliance store; contents: ciphertext + nonce + timestamps only).
3. Compliance store (`apps/web/src/features/ebay-compliance/server/schema.ts`): **one additive disposition value, `purge_completed`** (RC5; idempotent enum extension — binding §4's additive-only rule respected; existing dispositions otherwise unchanged).
4. Core `.env`: `EBAY_COMPLIANCE_RELAY_TOKEN` (new secret, bound to DevOps; same value provisioned platform-side). Platform `.env`: `EBAY_OAUTH_REDIRECT_URI`, `EBAY_RU_NAME`, `EBAY_OAUTH_TOKEN_KEY` (+ optional `EBAY_REFRESH_BUDGET_PER_HOUR`). All names fixed by this delta.

## 6. Threat model addendum (S1 §5 T1–T8, eBay lane)

| Threat | eBay-lane mitigation |
|---|---|
| T1 impersonation | OAuth consent at eBay (seller must authenticate to eBay itself) — strictly stronger than About-code; identity parsed from signed API response only; C3 transfer still applies on re-claim |
| T2 score fabrication | no self-attestation path; numbers parsed only from the pinned endpoint's response; `evidence_hash`/`source_payload_hash` over distinct reads; core stores hashes only |
| T3 stolen/resold external account | standing consent dies with the grant; refresh-pause + 90-day decay; bounded `verified_import` ceiling unchanged; escrow untouched |
| T4 farmed reputation | eligibility floor + tier bounds unchanged (§4.4); eBay feedback inflation gains nothing beyond `verified_import` |
| T5 Sybil | S1 partial uniques unchanged — one live claim per identity, one identity per (seller, platform) |
| T6 staleness/replay | 7-day pulls keep `captured_at` honest; grant death decays honestly; no snapshot rewriting; single-use `state` kills authorization replays |
| T7 ToS/legal/SSRF | official API with user consent only; fixed hosts, no URL-derived targets (§4.1.1 adapted §4.3); budget-capped; no ambient reads; **deletion obligations honored by construction** (§4.5) |
| T8 privacy/GDPR | minimal facts + hashes; token store encrypted, unbacked, purge-first; hard-delete enumeration §4.5.2; carve-outs enumerated with legal basis §4.5.3; account deletion cascades (C6) unchanged **and now also erases the platform token record** (§4.1.4 RC6); restore-path erasure via sweep re-resolve-all (§4.5.4 RC1); purge unique-resolution + all-status deletes (§4.5.1/4.5.2 RC4) |

New residual risks, accepted with eyes open: platform service compromise could fabricate identity verdicts within the existing platform-trust boundary (compensating controls §4.1 trust boundary; blast radius capped at `verified_import`); eBay identifier-space mismatch would silently break purge resolution **if untested** — hence the fixture test being normative (§4.5.1); refresh-token theft from platform memory (not disk) — encrypted at rest, never logged, short access-token TTL bounds it; notification lost inside the backup gap window (§4.5.4 residual — bounded by backup retention, stated not hidden); `purge_completed` re-resolution is the restore-recovery mechanism, not churn — idempotent, batched, counters-only (§4.5.4).

## 7. Migration plan (expand-contract) & rollout

- **Expand only:** fresh tables + one additive column (idempotent), new envs, new routes, new platform feature. No rename, no contract step, nothing removed. Fresh and existing databases converge on apply; no data backfill (identity rows are born from connects, never migrated).
- **Deploy order (runbook, DevOps agent authority):** ① docs PR (post-sign-off) → ② public chain: schema → config → routes (protected-path PRs state spec + Security verdict + CEO sign-off) → sweeps → ③ provision `EBAY_COMPLIANCE_RELAY_TOKEN` core-side → ④ platform: purge seam + reconciliation sweep → ⑤ platform: connect (OAuth envs verified) → ⑥ platform: pull/refresh sweep → ⑦ S2 later flips display. **Steps ④–⑤ are ordering-normative** (zero-eBay-row invariant, binding delta §5.3): the runbook's go/no-go check is the §4.5.5 query = 0 before connect ships.
- **Rollback levers:** connect/refresh ⇒ env removal (fail-closed 503, §4.1); display/tier (post-S2) ⇒ `REPUTATION_DISPLAY=off` / `ebay` out of allowlist; schema revert ⇒ only while the §4.5.5 query is 0; **purge path never rolls back** while the subscription exists.
- **Restore recovery (RC1, runbook-normative):** after any core restore from backup, the reconciliation sweep (§4.5.4) runs to completion before eBay connect traffic resumes; zero-eBay-row invariant re-verified with the §4.5.5 query.
- Blast radius: registry-listed self-hosters — dormant tables + default-off flag, zero behavior until opted in; npm consumers — additive schema file, no API change; live sessions — new routes only, no existing route touched; thingery.dev — capture dark until S2 (§4.4).

## 8. Implementation breakdown (PR-sized; each carries its review gate)

| # | Repo | PR | Contents | Gate / protected path |
|---|---|---|---|---|
| 1 | public | docs: ADR 0013 + spec rev 3 | §3 layout; verdicts cited in PR body; **author: Isaac Rallo** (attribution policy) | docs-only; merge after sign-offs |
| 2 | public | schema: S1 §4.2 DDL + Δ7 column | verbatim DDL + invariant comment §4.5.5 | **protected `db/schema.sql`** — PR states spec + Security verdict + CEO sign-off |
| 3 | public | config: `reputationConfig()` | allowlist semantics incl. `ebay`, loud-invalid boot log, fail-closed tests | public `src/config.ts` |
| 4 | public | routes: identity CRUD + compliance purge | §4.6.1–4.6.6, txns C2/C3/C4, limiters, events | **protected `src/routes.ts`** — same PR-body requirements; Security reviews the purge route family (routes 5 + 6) specifically; **mandatory checklist: RC4 (single serialized transaction, all-status deletes, ambiguity ⇒ fail) + RC7 (constant-time compare, entropy, zod bounds, `external_ids` shape) + RC6 probe route** |
| 5 | public | sweeps: retention + terminal 180d | K=10 prune, R5 sweep, tests | public, rides sweeps convention |
| 6 | platform | purge seam + reconciliation sweep | `purgeEbayUserData` real body (binding delta §2.1–2.5), re-drive sweep (re-resolve-all, RC1/RC2), backup-exclusion test for token store, rollback-invariant + restore-recovery steps in runbook | **Security review mandatory** (highest-risk component, binding delta §5.4); **mandatory checklist: RC1 (re-resolve-all + restore re-drive + runbook step + named residual), RC2 (§2.6 set incl. stale `pending_verification`), RC4 (multi-row + ambiguity), RC5 (`purge_completed` pin)**; lands **before** PR 7 in deploy order |
| 7 | platform | OAuth connect | env fail-closed, O1–O6 state machine, single-use state, token store (AES-256-GCM §4.1.4), endpoint-pin fixture (identity read), connect UX + D6 consent | **Security review** (auth surface); **mandatory checklist: RC3 (session↔state binding + foreign-session replay test)**; fixture test proves §4.5.1 identifier-space match |
| 8 | platform | Feedback pull + standing-consent refresh | pinned endpoint fixture (snapshot read), §4.2 mapping, §4.3 sweep/caps/grant-death, C4/C3 via core routes | Security reviews the pull path with PR 7's fixture; **mandatory checklist: RC1/RC4 race tests (refresh/connect vs purge)** |
| 9 | platform | e2e round-trip | connect → snapshot → (mocked) decay → unlink → deletion notification → purge → counters; redelivery idempotency; grant-death pause | S3 acceptance |

PRs 2–5 are each < ~300 lines; PRs 6–8 are each one purpose; none mixes repos. The S3 implementation ticket follows this table exactly.

## 9. Test plan (summary; per-PR specifics in the table)

Core: schema idempotency (fresh + legacy apply); Δ7 column default; partial-unique races incl. concurrent C3 (one winner, typed `claim_conflict`); C2/C3/C4 transaction atomicity; unlink cascade + 180-day sweep; K=10 pruning; tier-gating unchanged tests from S1 §7 (they now acquire real ebay rows to exercise); `reputationConfig` fail-closed + `ebay` valid + loud-invalid; **purge route**: exact-match resolution order (userId → username → `external_ids.eias_token`), hard-delete enumeration (no tombstones survive any table), carve-out leaves only §4.5.3 classes with identifiers overwritten, redelivery idempotent, missing relay token ⇒ 503 fail-closed, counters-only responses; rollback invariant query returns 0 on fresh DB; **amendment tests:** purge deletes revoked+live rows of the resolved identity (C3 history in scope); ambiguous fallback key ⇒ `purge_failed` + ops alert, nothing deleted; concurrent connect/refresh vs purge race — serialization holds (RC4); completed purge records `purge_completed` and is not re-driven as failed (RC5); **core-restore recovery (RC1): restore pre-purge backup → sweep re-drive → zero ebay rows, §4.5.3 overwrites re-applied**; stale `pending_verification` re-driven (RC2); relay token compared constant-time, sub-32-byte-entropy provisioning rejected, identifier zod bounds enforced, `external_ids` polluted-key write rejected (RC7). Platform: env matrix fail-closed (each var absent ⇒ 503 + loud log); O2 validation order (bad host, reused/expired/foreign `state`, eBay error param); single-use state concurrency; token store: ciphertext-only at rest (no plaintext in file snapshots), AAD binding (ciphertext not replayable across sellers), backup-exclusion; pull: fixture-based mapping (§4.2 table), budget caps, 7-day jitter floor, token-refresh-on-demand, 3-failure pause ⇒ decay continues; **deletion e2e** per binding delta §5.2 (purge hard-deletes items+files+identity+snapshots+token; no-linkage path records disposition; verification failure never purges); **amendment tests (platform):** callback replayed under a foreign session ⇒ reject + `external_oauth_anomaly`, no persistence (RC3); C6 seller deletion → sweep existence probe → token record erased; probe failure ⇒ record kept and retried (RC6); restore-recovery sweep e2e (batched re-resolve-all, counters-only).

## 10. Open questions — **CONFIRMED by the CEO at the amendment round (2026-12-14): all four confirmed, none reopen**

Verdict: 7-day cadence ✅ · 120 pulls/hour ✅ · AES-256-GCM posture binding, mechanism substitutable by Security ✅ · REST-first endpoint pin with fixture test ✅ — the amendment round does not re-route these.

1. Refresh cadence default **7 days** and pull budget **120/hour** (§4.3) — product constants.
2. Token-encryption mechanism: default **AES-256-GCM + `EBAY_OAUTH_TOKEN_KEY`** (§4.1.4) — Security may substitute the platform's existing envelope pattern if one exists; posture is binding, mechanism is reviewable.
3. Endpoint pin: REST-first, Trading `GetUser` fallback (§4.2) — implementation fixture decides; scope string reviewed in PR 7/8.
4. `member_since` for ebay: populate only if the pinned endpoint supplies it (§4.2) — expected NULL v1.

## 11. Binding-inputs compliance map (`s3-deletion-delta` §2/§5 → this delta)

| Binding requirement | Where honored |
|---|---|
| §2.1 resolve userId → username → eiasToken, exact only, `no_identity_linkage` recorded | §4.5.1, §4.6.5 |
| §2.2 hard delete, no flags/tombstones; items + photos + identity + snapshots in scope | §4.5.2 |
| §2.3 retention carve-out enumerated with legal basis, identifiers overwritten | §4.5.3 |
| §2.4 backups: new store's erasure story ships same PR | §4.1.4 (unbacked by construction) + PR 6 test |
| §2.5 idempotency + counters-only + `purge_failed` ops alerts | §4.5.4, §4.6.5 |
| §2.6 sweep re-runs `pending_verification`, `purge_started`, `purge_failed` | §4.5.4 (re-resolve-**all** supersedes the enumeration — the §2.6 set is preserved inside it, RC2) |
| §3 locked env names reused; adds `EBAY_OAUTH_REDIRECT_URI`, `EBAY_RU_NAME` | §4.1, §5.4 |
| §4 must-NOT-change list (endpoint contract, compliance schema additive-only, MCP surface untouched, fail-closed) | §5.3, §4.6.7, §4.1 |
| §5.1 deletion section + state machine referencing the seam | §4.5 |
| §5.2 test list | §9 |
| §5.3 purge lands with the identity table; rollback invariant query stated | §7, §4.5.5 |
| §5.4 Security review of the deletion path | gate on PRs 4 + 6 (mandatory, this delta's own gate) |

---

## 12. Amendment log

**Round 1 (2026-12-14):** gate verdicts on the first rev — Security **REQUEST-CHANGES** (RC1–RC7, each with class/evidence/blast-radius/fix), CEO **amendments requested** (adopted RC1–RC7 as its list; §10 constants confirmed, none reopen; "no redesign" — fail-closed env posture, tokens-never-transit-core, single-use server-side state, purge-seam-before-connect ordering §7 ④→⑤, rollback invariant, unbacked token store all confirmed sound). This rev incorporates:

| RC | Where amended |
|---|---|
| RC1 restore-path erasure | §4.5.4 (re-resolve-all + restore re-drive + named backup-gap residual), §4.5.5 + §7 (runbook restore-recovery step), §9 (restore test) |
| RC2 `pending_verification` re-drive (binding §2.6) | §4.5.4 (§2.6 set preserved inside re-resolve-all), §11 (new §2.6 row), §9 |
| RC3 session↔state binding | §4.1 O2(d)/O5 + rejected list, §4.7 counter, §9 (foreign-session replay test) |
| RC4 purge atomicity / multi-row / ambiguity | §4.5.1 (unique-resolution rule), §4.5.2 (all-status deletes), §4.6.5 (single serialized transaction), §9 (3 tests) |
| RC5 terminal `purge_completed` | §4.5 state machine (additive, binding §4), §5.3, §9 |
| RC6 C6 erases platform token record | §4.1.4 (mechanism: §4.6.6 existence probe), §4.6.6 (new route), §6 T8, §9 |
| RC7 hardening pins | §4.6.1 (`external_ids` shape), §4.6.5 (constant-time / entropy / zod), §9, §8 checklist |

Per the CEO amendment: RC1–RC4 are mandatory Security checklist items on PR reviews (PRs 4, 6, 7, 8 — §8 gate column updated). R6 constraints honored: no core event-shape change (O2(d) is a platform-side bounded counter), Vinted lane untouched, tier bounds untouched.

---

## Part III — T1 containment amendment: ops revoke & identity suppression (2026-12-22)

> Found in the fraud-adjudication round (the security role's verdict on the S4 fraud-watch ask): ADR 0013 rev 3's state machine cannot *contain* an adjudicated impersonation — revocation has no ops path, and the deterministic About-code leaves a confirmed impersonator a durable re-take capability. This part adds two small mechanisms — an ops-initiated revoke transition (O7) and an ops-held identity-suppression table checked at every claim gate — and amends S1 §4.2 (scope), §4.3, §4.8, §4.9, §5 (T1 row), §7, §8, §9. Nothing here reopens anomaly shapes (S1 §4.8, final per R6), verification mechanics (§4.1), tier bounds (§4.4), the eBay lane (Part II), or any MCP payload/tool shape.

## 1. Problem

Two halves, one root: claim control is code validity, and codes never die.

1. **No ops-initiated revocation.** S1 §4.3 reaches `revoked` only via C3 (transfer — i.e. *another seller's successful confirm read*) plus the seller-owned C5/C6. When the fraud-adjudication standard (security docs, definition v1) confirms an impersonation, ops has no first-class exit: the fraudulent claim can only be displaced by the true owner completing a full verification — exactly the move an attacker holding the About channel can pre-empt or reverse.
2. **Re-claim loop.** The About-code is `HMAC(secret, site ∥ sellerId ∥ externalUserId)` — deterministic, minted statelessly through C1 by *any* seller account for any external id, and valid forever. After an ops revocation, the attacker re-claims via a fresh C2: §4.3 refuses resurrection of terminal rows, but a reclaim is by construction a fresh C2, and nothing refuses it. Even after the legitimate owner reclaims via C3, the attacker's code still validates for as long as their code string sits in the external profile's About (About text does not expire, and during an incident its controller is often the attacker): while the owner is live, the attacker's confirm read *transfers the claim back* (C3 grants takeover to any successful confirm read); while it is not, a fresh C2 re-inserts. A confirmed impersonator therefore holds a durable re-take capability.

Blast radius is bounded by design (`verified_import` cap, escrow untouched), but it defeats containment intent: the kill switch (S1 §4.10) is a *display* lever — global or per-platform — with no durable per-identity *claim* control.

## 2. Decision

**Add (a) an ops-held identity-suppression table checked at every claim gate (C1/C2/C3), plus (b) a first-class ops revoke transition (O7). Suppressed ⇒ refused, fail-closed; writes ops-only; events ids-only.**

Why the alternatives lose (Economy of Mechanism; each evaluated against the re-claim loop, not just revocation):

- **Revocation epoch in the HMAC derivation** — rejected, and not merely for blast radius: it is *ineffective*. Codes are minted statelessly through C1 by any seller; an epoch invalidates old codes, and the attacker immediately mints a current-epoch code for the same identity through the same C1. Any scheme that invalidates *codes* loses to a claimant who can always obtain fresh valid codes; the only durable control is refusing *claims per identity* — exactly the suppression gate. The epoch would additionally touch derivation + secret versioning for every legitimate identity (all re-verifications break at each bump): bigger blast radius, zero containment gain.
- **Fraud flag on terminal rows + N-day claim-suppression window** — rejected: time-boxed containment is defeated by attacker patience (the code outlives any window), adds flag state on terminal rows interacting with the 180-day sweep, and re-arms the loop at expiry — the weakest of the three.

Suppression blocks the legitimate owner too while active — accepted during incident windows; ops clears only on owner proof-of-control evidence at the adjudication standard's bar (§5). The two containment levers stay distinct by design: **pause (S1 §4.10) hides display; suppression kills claims.** Neither substitutes for the other.

## 3. Mechanics

### 3.1 O7 — ops revoke transition (amends S1 §4.3)

| # | Transition | Trigger | Actor | Effects |
|---|---|---|---|---|
| O7 | `verified` → `revoked` | adjudicated impersonation/fraud case per the security adjudication standard | ops | single `UPDATE … SET status='revoked', updated_at=now() WHERE id=$1 AND status='verified'`; `external_identity_ops_revoked` event (§4); no new columns — the event + the ops case carry the reason (S1 §4.8 ids-only rule; rows are swept at 180d per S1 §4.9) |

Illegal: O7 on `revoked`/`unlinked` rows throws (typed, no-op). Concurrent O7 vs C3 on the same row: row-level serialization — if O7 lands first, C3's `UPDATE` of A matches 0 rows and the whole transfer txn rolls back (typed conflict; B retries through a fresh read); if C3 lands first, A is already terminal via transfer and O7 throws. Either order ends with A terminal; no window leaves a fraudulent claim live through both.

### 3.2 Suppression table (amends S1 §4.2 scope — additive DDL, folds into the S2 schema PR)

```sql
CREATE TABLE IF NOT EXISTS seller_identity_suppressions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform          TEXT NOT NULL CHECK (platform IN ('vinted', 'ebay')),  -- ReputationPlatform union; grows only by spec amendment (D5), CHECK amended in the same change
  external_user_id  TEXT NOT NULL,     -- the suppressed identity (stored, never logged — S1 §4.8 rule)
  reason_ref        TEXT NOT NULL CHECK (char_length(reason_ref) BETWEEN 1 AND 128),  -- opaque ops case reference (ids/slugs only, no free text; length-bounded)
  suppress_until    TIMESTAMPTZ,       -- NULL = indefinite until ops clears
  created_by        TEXT NOT NULL,     -- ops actor reference (ids only)
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at        TIMESTAMPTZ,
  cleared_by        TEXT
);
-- at most one active suppression per identity
CREATE UNIQUE INDEX IF NOT EXISTS seller_identity_suppressions_active_uniq
  ON seller_identity_suppressions (platform, external_user_id) WHERE cleared_at IS NULL;
CREATE INDEX IF NOT EXISTS seller_identity_suppressions_sweep_idx
  ON seller_identity_suppressions (cleared_at) WHERE cleared_at IS NOT NULL;
```

**Active ⇔ `cleared_at IS NULL AND (suppress_until IS NULL OR suppress_until > now())`** — the single predicate every gate uses.

Defense-in-depth constraints (review round 1, RC3): `platform` pinned to the `ReputationPlatform` union and `reason_ref` length-bounded — hardening only; the gate predicate and the ops procedure do not depend on them. A registry growth (D5 convention: one spec amendment per platform) amends the CHECK in the same change, so a new platform is suppressible from its first day.

### 3.3 Claim-gate enforcement (C1/C2/C3)

One shared check next to the claim tables in this repo (`identitySuppressionActive(platform, externalUserId)` + a guarded-insert helper); the platform verifier consumes it (repo split: gate mechanics + tests public; verification UX platform-side).

- **C1 (mint):** checked before code issuance and before the allowance charge. Suppressed ⇒ refuse with `identity_unavailable`; the C1 heads-up may say "identity currently unavailable" without revealing why.
- **C2 (confirm):** checked before the server read (no fetch, no allowance charge). Defense in depth: the claim `INSERT` runs guarded — `INSERT … SELECT … WHERE NOT EXISTS (<active predicate>)`; 0 rows inserted ⇒ the whole txn rolls back ⇒ refusal (closes the check-then-act race where a suppression lands mid-verification).
- **C3 (transfer):** same pre-check for the incoming claimant B; inside the txn, B's `INSERT` carries the same guard — 0 rows ⇒ rollback of the UPDATE-A-then-INSERT-B pair (A untouched). A suppressed claimant can never take over; a suppression landing mid-transfer can never strand a half-transfer.
- **Fail-closed (Fail Securely):** a suppression-lookup failure refuses the attempt with the *same* `identity_unavailable` response as an active hit — externally uniform, so refusal never becomes a suppression oracle; the infra failure surfaces only through standard error telemetry (no per-failure security event — no flood).
- **Uniform refusal:** suppression hit, lookup failure, and C1-unavailable are indistinguishable to the caller; internal cause lives in logs only.

### 3.4 Ops set/clear (no seller-facing path)

- **Set** is upsert-shaped against the uncleared row (the partial unique enforces one active suppression per identity); re-suppression after a clear inserts a fresh row — history lives in the events + ops case references.
- **Set is one atomic transaction:** insert the suppression row, then an **identity-wide** revoke — `UPDATE seller_external_identities SET status='revoked' WHERE platform=$1 AND external_user_id=$2 AND status='verified'` — never a revoke by a remembered row id. Each revoked row emits its `external_identity_ops_revoked` event (§4). Because the sweep is identity-wide inside the set txn, a straddled claim (guard snapshot predating the suppression, INSERT committed before the sweep statement takes its snapshot) is revoked with it — no live-but-suppressed claim persists at statement granularity; display containment during adjudication stays with the pause lever (S1 §4.10).
- **Straddle residual, closed procedurally (Fail Securely):** a guarded insert closes read-to-insert, not insert-to-commit — a claim whose guard snapshot predates the suppression and whose commit lands after the whole set txn can still insert live-but-suppressed. The runbook's **post-set re-check** (§5) closes it: after the set txn commits, ops re-verifies zero live claims for the identity and typed-re-revokes any straggler. Residual window: ops latency, not protocol.
- **Clear** stamps `cleared_at`/`cleared_by`, only once owner proof-of-control evidence at the adjudication standard's bar is on file in the referenced case. A set `suppress_until` deactivates automatically on expiry (§3.5).

### 3.5 Retention (amends S1 §4.9)

Active suppression rows persist (indefinite by construction). Expired rows (`suppress_until` past): the sweep stamps `cleared_at = suppress_until` for audit cleanliness, which frees the unique slot. Cleared rows are pruned 180 days after `cleared_at` — aligned with the terminal-row precedent, riding the same sweep. Ids-only events remain the durable audit trail.

## 4. Security events (proposed shapes; ruled final at PR review per the S1 §4.8 R6 contract)

```ts
| { type: "external_identity_ops_revoked"; platform: ExternalPlatform; reason_ref: string }
  // O7; ctx.sellerId = affected (revoked) seller
| { type: "external_identity_suppression_set"; platform: ExternalPlatform; reason_ref: string; indefinite: boolean }
  // ops; no seller/external ids (S1 §4.8 never-log rule) — the case ref carries linkage
| { type: "external_identity_suppression_cleared"; platform: ExternalPlatform; reason_ref: string }
| { type: "external_identity_suppressed_refusal"; platform: ExternalPlatform; gate: "mint" | "confirm" | "transfer" }
  // ctx.sellerId = refused claimant
```

Same R6 constraints: compile-time literal unions, exactly one per-type field spread per new type, ids/slugs only — never handle, `external_user_id`, `profile_url`, or the code.

## 5. Ops path & runbook requirements (procedural; the security-docs fold owns the text)

No seller-facing or MCP path exists for set/clear/O7 — ops executes via the documented runbook in the security docs, which must cover: the atomic set and its internal order (insert suppression, then the identity-wide `verified → revoked` sweep, §3.4), the **post-set re-check** (re-verify zero live claims; typed re-revoke of stragglers — closes the insert-to-commit straddle), the clearing evidence standard (owner proof-of-control), `reason_ref` conventions, and the display-pause pairing during adjudication. Every write emits its typed event.

## 6. Data model & API surface

One additive table (§3.2). No column changes to `seller_external_identities`/`reputation_snapshots`. No MCP payload/tool shape changes: a suppressed identity has (after the paired O7) no live claim, so there is no badge eligibility to suppress at emission. Ops actions are runbook/DB-level, not core routes — nothing new in `src/routes.ts`; the gate + O7 live in the claim mechanics this repo owns.

## 7. Test-plan additions (public repo, vitest)

- Suppressed identity: fresh C2 refused (no server read issued, no allowance charge, no row); C3 takeover by a suppressed claimant refused (A unchanged); C1 refused pre-mint.
- Uniform-refusal property: suppression hit, lookup failure, and C1-unavailable produce byte-identical seller-facing responses (no oracle).
- Guarded insert: a suppression landing between read and insert ⇒ 0-row insert ⇒ rollback + refusal.
- Set-straddle containment (review round 1, RC1): a claim INSERT that commits before the set txn's identity-wide revoke statement is revoked by it; a commit after the set txn is caught by the post-set re-check — at re-check time no live-but-suppressed row exists.
- O7: `verified → revoked` + event emitted; O7 on a terminal row throws; O7-vs-C3 race in either order ends terminal with no half-state.
- Set/clear: active-unique enforced (upsert path); re-suppression after clear; `suppress_until` expiry ⇒ claim allowed + sweep stamps `cleared_at`; cleared row pruned at 180d.
- Events: the four types emit with literal-union fields; no `external_user_id`/handle/code in any payload.

## 8. Rollout & implementation deltas (ride the S2 PR set — must land before display-on)

- **Schema delta:** the suppression DDL (§3.2) folds into the S2 schema PR — same protected-path gates (spec + Security verdict + CEO sign-off stated in that PR).
- **Gate delta (new public PR):** suppression gate + O7 + events + §7 tests — rides the S2 set.
- **Platform delta:** the verifier integrates the C1/C2 pre-checks and the uniform refusal copy (rides the S2 platform capture/UX PR).
- **Rollout rule (amends S1 §8):** display-on (S1 §8 step 3) is permitted only with the gate delta merged — containment must predate any displayed badge. No separate deploy; no config surface (suppression is data, not env).

## 9. Amendment log

**Round 1 (2026-12-22):** gap surfaced by the security role during the fraud-adjudication round; amendment drafted by the architect role in the same PR that carries this text; Security verdict recorded in that PR before merge (S1 precedent). No anomaly shapes or verification mechanics reopened.

**Round 2 (2026-12-22):** Security review round 1 returned REQUEST-CHANGES (RC1–RC3), all textual: **RC1** — the set op is one atomic transaction (suppression insert + identity-wide revoke sweep) and the runbook gains a post-set re-check, closing the insert-to-commit straddle a guarded insert alone cannot (§3.4, §5, §7); **RC2** — the S1 §5 T1 row and S1 §9 now carry their Part III pointers (the delta map claimed those amendments; the pointers realize them); **RC3** — suppression DDL hardened (platform CHECK on the `ReputationPlatform` union; `reason_ref` length bound). No mechanism, event-shape, or scope change; re-review requested at the folded head.
