# ADR 0013 — External seller identity & reputation import

- **Status:** Accepted — S1 rev 2 decision (2026-11-16), amended by the S3 delta: eBay OAuth verified score (2026-12-14), and by the T1-containment amendment: ops revoke + identity suppression (2026-12-22).
- **Gate record:** S1 — Security THI-861 REQUEST-CHANGES (R1–R6 incorporated) → re-review + CEO sign-off (THI-863). S3 amendment — Security THI-4069 REQUEST-CHANGES (RC1–RC7 incorporated, amendment log: spec Part II §12) → **Security re-review THI-4089: APPROVE** + **CEO sign-off THI-4090** (2026-12-14). T1 amendment — Security THI-5182 REQUEST-CHANGES (design approved in substance; RC1–RC3 incorporated, amendment log: Round 2) → **Security re-review THI-5188: APPROVE** (2026-12-22); the S2 protected-path PRs implementing it state this amendment + Security verdict + CEO sign-off per THI-36.
- **Numbering note:** drafted as **ADR 0011** with S1 (THI-857); 0011 (availability side table) and 0012 (category taxonomy) were taken in the interim, so this lands as **0013** (spec rev 3, Δ9).
- **Spec:** [`docs/specs/external-seller-reputation.md`](../specs/external-seller-reputation.md) (rev 4 — carries this amendment as Part III) — the normative design; this ADR is the decision record.
- **Landing note (de-identification):** the repo content policy forbids internal program ids in `docs/specs/**` (spec-landing policy in AGENTS.md, enforced by `check-company-markers.sh`), so the landed spec file is the approved text with tracker ids and governance choreography replaced by neutral descriptors ("review R1/RC1", "the S2 ticket", "the board-accepted import plan"); technical content is unchanged. This ADR carries the review trail with ids — the sanctioned place to cite it.
- **Sources:** THI-855 board-accepted plan · THI-857 (S1) · THI-859 (implementation; `s3-deletion-delta` binding input) · THI-4064 (S3 delta) · THI-5179 (T1-containment amendment) · THI-5176 (fraud-adjudication verdicts — confirmed-impersonation definition v1 + owner proof-of-control standard) · THI-5180 (security-docs fold: adjudication + pause runbook) · extends THI-827 (trust & reputation fields in the MCP payload).

## Context

### Problem

A seller who imports 40 listings today still looks like a day-zero stranger: the `sellers` table carries no trust signal, and nothing in the MCP payload lets an agent-buyer distinguish a veteran Vinted seller from a fresh account. Their reputation exists — on Vinted/eBay — but we don't carry it over. THI-855 (board-accepted) approved importing external seller reputations **as server-verified badges with bounded trust**. This spec turns that decision into an implementable design: external identity claims, reputation snapshots, a bounded trust ladder, freshness decay, anomaly events, privacy cascades, and a kill switch.

### Existing system context (verified 2026-11-16)

- **Public repo** (`thingery/thingery`, this deployment's core):
  - `sellers` has **no trust/verification columns**; `profile` JSONB holds prefs only.
  - MCP `get_item`/`search_items` emit items via `itemToPublic`; no `seller` block exists (that is THI-827's deliverable, still unimplemented). Both tools are in the `directory` profile (their tool *signatures* must not change).
  - `src/security-events.ts`: typed `SecurityEvent` union + `logSecurityEvent` (JSON lines); **schema owned by Security** (docs/security.md §6), event set final at PR review. Standing rule (docs/security.md §3.3, API7): *the server never fetches URLs from user input without SSRF controls*.
  - Config convention: env-driven, fail-closed (`orderFlowConfig()` — absent secret ⇒ feature disabled, never enabled-with-empty; unrecognized values ⇒ loud boot log).
  - Sweeps convention: `orders-sweep.ts`, `intent-sweep.ts` (180-day "any" retention precedent), `oauth-sweep.ts`.
  - Orders: 11-state machine, Stripe separate-charges-and-transfers hold (escrow by construction) — **unaffected by this spec**.
  - ADR numbering: next is **0011**.
- **Private repo** (`thingery/platform`, `apps/web`) — company side per THI-565:
  - **Vinted profile-link verification is live in prod**: seller pastes profile URL → `THINGERY-XXXXXXXXXX` = HMAC(secret, site ∥ sellerId ∥ vintedUserId) → seller places it in their Vinted "About" → our server reads the public profile and confirms. Proves control of the external identity; the code is bound to *both* accounts. Guarded by `DailyAllowance` (3 reads/seller/day, 50/day total). **Audit note (THI-861 R1):** this verifier predates the spec — it is audited against §4.1.1 in the S2 platform PRs (Security reviews those PRs).
  - eBay Seller Hub CSV import: no identity proof, and the CSV **does not contain** the feedback score.
  - `content_provenance` markers (THI-109) — the machine-readable-provenance pattern this spec reuses.
- **Repo split rule (THI-565):** schema, MCP payload, sweeps, security events → public repo. Verification UX, opt-in checkbox, badge UI, web profile → platform repo. The public ADR/spec must not carry company-side KPI targets or strategy (S4 numbers stay in THI-855/platform).


## Decision (S1 rev 2)


**Import external seller reputations only as server-verified, opt-in badges backed by two new append-oriented tables, with bounded trust and mandatory freshness.**

1. **Verify control, then fetch server-side — no exceptions.** An external score is stored only when our hardened, allowlisted server read (§4.1.1) parsed the source (§4.1.2) during a successful identity verification (Vinted About-code now; eBay only via official OAuth when that lane exists). No self-attestation, no screenshots, no ambient scraping (THI-812 D3).
2. **One live claim per external identity, one live identity per (seller, platform).** Partial unique indexes on live claims kill Sybil replication (T5) and badge walls (A3); transfers revoke-and-replace atomically with forced re-verification (D3).
3. **Bounded trust.** A verified import lifts a seller at most `new → verified_import`, never to `trusted`; internal completed orders + escrow history always dominate; the escrow default for high-value orders is unchanged (D2, T4).
4. **Freshness is part of the claim.** Every snapshot carries `captured_at` (server clock); display decays after 90 days without a consented, allowance-capped refresh (D4, T6).
5. **Provenance is machine-readable** (THI-109 pattern): `seller.external_reputation[]` in MCP `get_item`/`search_items`, additive only (D5 gating: no verification path ⇒ no score).
6. **Minimal data, hard cascades, bounded retention** (T8): ids, handle, numeric snapshot, timestamps, hashes — never the raw source page; account deletion cascades to both tables; terminal rows swept after 180 days.
7. **Kill switch by construction**: display is env-gated, default **off**, global + per-platform **allowlist**, checked at payload-build and render time — and it gates the `trust_tier` computation itself, not just the badge (S4 kill criterion: same-day pause with no status leakage).

**Alternatives rejected** (THI-855 §4.2, not re-litigated): self-attested/screenshot upload; third-party reputation oracles; ambient scraping. Additional S1-level rejections:

- **Blended cross-platform "Thingery score"** — different quantities; synthesis manufactures a number we cannot defend (plan §13 non-goal).
- **Stored tier column on `sellers`** — a cached tier goes stale the moment an order completes or a badge decays; tier is computed at read time from orders + identities. YAGNI on caching until a measured need.
- **Full-table `UNIQUE (platform, external_user_id)`** — permanently burns an identity slot on terminal rows, breaking re-claims; partial unique on live claims preserves audit history *and* re-claimability.
- **`pending` claim rows** (rev 2, per THI-861 R4) — with stateless code issuance, a pending row has no invariant to protect: the claim row is created only by a successful confirm read. Removes pending-squatting (A4) and TTL sweep machinery instead of accepting the residual.
- **Per-platform denylist for display** (rev 2, per THI-861 R3) — fails open on typos and on every future platform; an allowlist (default empty) is dark-by-construction for anything not yet specced.
- **Retention of raw source payloads for forensics** — privacy/ToS cost outweighs benefit; sha256 evidence hashes give tamper-evidence without storage.

**Consequences:** two new public-repo tables (protected-path PR, spec-gated); platform repo gains capture/opt-in/badge work plus a verifier audit against §4.1.1; self-hosters get dormant tables behind a default-off flag (zero behavior change until enabled); agent-buyers get a filterable trust surface that is honest about provenance and age.


## Amendment (S3, 2026-12-14) — eBay OAuth verified score

**Decision.** Bring the eBay lane forward now, as its own spec delta and PR chain, ahead of S2: official OAuth user-context verification with feedback capture into the S1 snapshot model, standing-consent refresh inside the S1 decay/kill-switch machinery — and the THI-859 deletion contract (`s3-deletion-delta`, rev `c1dc0c10`) incorporated **as binding scope** in the same chain: no eBay identity linkage lands anywhere (schema, routes, sweeps, connect) without the purge path (resolution → single serialized hard-delete transaction → reconciliation sweep) landed first in deploy order. Sequencing: **S3 brings the minimal schema itself** — S1 §4.2 DDL verbatim plus one additive `external_ids JSONB` column — and does not wait for S2; S2 consumes the landed tables with zero migration delta. S3 ships capture dark: tier/display stay S2 scope; the `ebay` allowlist entry is dormant on thingery.dev until the payload lands.

**Rejected alternatives (named per ADR discipline):**

- **Sequence S3 after S2** — the deletion-endpoint subscription is live today; indefinite deferral of linkage while eBay is already entitled to notify us is pointless risk. Rejected.
- **S3 invents a smaller "linkage-only" schema** for S2 to migrate later — two schemas for one data model is drift by construction. Rejected.
- **S3 rides S2's PR chain in re-order** — same blocker, plus platform-side OAuth surface with nowhere to persist verdicts. Rejected.
- **OAuth flow alternatives** — client-side `state` storage (replayable); implicit/fragment flows (deprecated, no refresh token); client-credentials-only "verification" (proves our account, not the seller's); persisting raw tokens unencrypted (rejected outright); binding persistence to the incoming session instead of the server-side state entry (session-fixation attack — RC3). All rejected (spec Part II §4.1).
- **New identity states for grant pause/expiry** — rejected: standing-consent death decays honestly through the existing freshness machinery (D4/T6); the state machine stays exactly S1 §4.3 (spec Part II §4.3).

**Consequences.** Blast radius: registry-listed self-hosters get dormant tables + a default-off flag until they opt in; npm consumers get an additive schema file; live sessions see new routes only; thingery.dev capture is dark until S2. The purge path never rolls back while the eBay deletion subscription exists; the OAuth token store is encrypted and excluded from backups (loss ⇒ re-connect; erasure is total by construction); restore-from-backup recovery is the reconciliation sweep's re-resolve-all re-drive, runbook-normative. Rollout and rollback levers: spec Part II §7; PR chain and Security gates: Part II §8.

## Amendment (T1 containment, 2026-12-22) — ops revoke + confirmed-fraud identity suppression

**Problem** (THI-5179, Security courier from the THI-5176 fraud-adjudication round): the §4.3 state machine cannot contain an *adjudicated* impersonation. Two halves:

1. **No ops revoke path.** `revoked` is reachable only via C3 — another seller's successful confirm read — so an adjudicated fraudulent claim has no first-class exit.
2. **Re-claim loop.** The About-code is deterministic HMAC, minted statelessly via C1 by any seller account, valid forever, and persisting in the external profile's About. After revocation a fresh C2 re-inserts (terminal rows are never resurrected, but nothing refuses a fresh claim); even with the legitimate owner live, C3 semantics transfer the claim back to the attacker's next successful confirm read. A confirmed impersonator holds a durable re-take capability. The pause flag (§4.10) is a display lever, not a per-identity claim control.

**Decision** (Economy of Mechanism; courier option (a)):

1. **O7** — `verified → revoked`, actor ops, typed security event, ids-only. No new columns: the event + ops case carry the reason.
2. **Suppression** — ops-held `(platform, external_user_id, reason_ref, suppress_until NULLable)` table checked at C1/C2/C3; suppressed ⇒ uniform `identity_unavailable` refusal; fail-closed (lookup failure ⇒ refuse, externally indistinguishable from a hit — no suppression oracle); set/clear ops-only, no seller-facing path; clearing requires owner proof-of-control evidence at the THI-5176 §1 standard; **set is one atomic transaction** — suppression insert + identity-wide `verified → revoked` sweep of that identity's live claims (per-row `external_identity_ops_revoked` event) — with a runbook **post-set re-check** typed-re-revoking any commit-straddling straggler (the guarded insert closes read-to-insert; the in-txn sweep + re-check close insert-to-commit).

**Rejected alternatives** (recorded per ADR discipline):

- **(b) Revocation epoch in the HMAC derivation** — ineffective, not merely heavier: codes are statelessly mintable through C1 by any seller, so epoch-invalidated codes are replaced by fresh current-epoch codes on the attacker's next C1. Any code-invalidation scheme loses to a claimant who can always mint valid codes; per-identity claim refusal is the only durable control. It would also touch derivation + secret versioning for every legitimate identity (bigger blast radius, zero containment gain).
- **(c) Fraud flag on terminal rows + N-day suppression window** — time-boxed containment loses to attacker patience (the code outlives any window), adds sweep-interacting flag state, and re-arms the loop at expiry.

**Consequences.** One additive table folding into the S2 schema PR (protected path: that PR states this amendment, the Security verdict, and CEO sign-off per THI-36); one new public gate PR (gate + O7 + events + vitest); the platform verifier integrates the pre-checks. Suppression blocks the legitimate owner too while active — accepted during incident windows, cleared only on proof-of-control. Display containment stays with the pause lever; claim containment moves here; the two levers are distinct by design. Must land with the S2 PR set before display-on (S1 §8 step 3; S2 ticket THI-858).

**Gate record.** Security review of the amendment PR (THI-5182): **REQUEST-CHANGES** round 1 (2026-12-22) — design approved in substance; RC1 (set-txn straddle), RC2 (T1-row/§9 doc pointers), RC3 (DDL hardening) incorporated same-day (amendment log: Round 2); **Security re-review (THI-5188): APPROVE** at the folded head `b865e076` (2026-12-22) — RC1–RC3 verified in-tree, no mechanism, event-shape, or scope change; the re-review's residual note (pin the gate transaction's isolation level explicitly in the implementing S2 PR) rides the S2 checklist. The S2 protected-path PRs implementing this amendment state it, the Security verdict, and CEO sign-off per THI-36.
