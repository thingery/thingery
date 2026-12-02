# Spec: non-EUR payout on an EUR-settling platform (presentment-exact guard, settlement-currency transfers)

- **Status:** Landed 2026-12-02. This is the design record (infra-stripped): the security-review conditions and their landing status, the probe outcome that selected the final shape, and the landed behavior.
- **Date:** 2026-12-02
- **Author:** Architect
- **Money model:** refines ADR 0003 on the settlement axis only (Amendment 3); the fee model (Amendment 2, `docs/specs/platform-covered-stripe-fees.md`) is untouched.
- **Operator runbook:** payout verification in `docs/deploy-vps.md` §5.3.

## Problem

On a deployment whose Stripe platform account settles in EUR, a paid order presented in another currency (e.g. GBP) could never pay out. `sellerNetTransfer` (`src/stripe.ts`) required the charge's balance transaction to satisfy `bt.currency === order.currency && bt.amount === chargeTotalCents(order)`. A cross-currency card charge settles against the platform balance in the **settlement** currency, FX-converted at Stripe's charge-time rate (a GBP charge on an EUR-settling platform yields an EUR balance transaction) — so the check could never pass. Every payout attempt failed closed (`payout_charge_mismatch: balance transaction 2277 eur ≠ charge 1899 gbp`), the order stayed `payout_pending`, the deadline sweep retried forever, and the rule-7 stale alert fired. Downstream, review eligibility requires `paid_out`, so non-EUR volume could never produce reviews. Verified live in TEST mode before the fix: a £18.99 GB→GB order wedged exactly this way.

## Root cause

The old guard conflated two distinct invariants:

1. **Presentment exactness** — the buyer's charge is exactly this order's total (`charge.amount == chargeTotal` in `order.currency`).
2. **Settlement equality** — the balance transaction equals the charge (same currency, same amount).

Cross-currency settlement legitimately breaks invariant 2 while invariant 1 still holds; the guard treated normal FX settlement as corruption and failed closed permanently.

## Decision drivers

1. **Fail closed on unknowns** — never transfer against an unverified base; every mismatch throws, the order stays `payout_pending` for sweep retry.
2. **No wrong money movement in any race** — transfer params deterministic across retries (`payout:{order_id}` idempotency key, replay-safe); the amount can never exceed what the charge settled for.
3. **Test/live parity** — one code path, no env branches, no flags on the money path.
4. **EUR byte-identical** — same-currency orders (the whole pre-existing volume) produce byte-identical transfer params and identical guard outcomes (snapshot-asserted in CI).
5. **Expand-contract** — additive schema only; no mutation of settled rows.
6. **No currency allowlists** — currency-agnostic by construction; a payout allowlist would be product policy masquerading as money safety.

## Options considered

- **FX-converted acceptance with a tolerance band** — rejected: a band is a guess at Stripe's FX margin; too tight re-wedges on rate moves, too loose accepts wrong settlements inside the band. Nondeterministic acceptance is what the fail-closed posture forbids.
- **Presentment-currency source-transaction transfer (original primary)** — keep `source_transaction`, move exactness to the charge's presentment level, accept the FX-settled balance transaction by structural binding, transfer unchanged (`payoutBaseCents` in the order currency). Conditional on Stripe accepting a presentment-currency transfer under FX settlement — decided by probe (below).
- **Transfer from available balance without `source_transaction`** — rejected: loses the charge binding (the core property that a payout can only move funds backed by this order's payment), adds `balance_insufficient` timing failures.
- **Do nothing / EUR-only listings** — rejected: kills the non-EUR product; the wedge was proven live.

## Security review record

**Verdict: APPROVE with conditions F1–F4 as PR-level requirements** (reviewed before implementation, against the pre-change tree). No blocking money-safety finding; no release veto. Residual risks accepted: cross-pair bound semantics (covered by fail-closed retry + alerting), the pre-existing orphan-transfer crash window (unchanged), FX spread cost (platform fee-pool cost, owner FYI). Condition and note labels are kept here as the review issued them.

- **F1 — regression tests for every new acceptance branch.** GBP order + EUR balance transaction with `bt.amount = 0` must throw; an absent `bt.source` field must NOT throw when structural binding holds. **Landed** in the payout test matrix.
- **F2 — probe hygiene.** (a) *Key poisoning:* after a successful presentment-currency probe, the implementation must keep byte-identical probe params so the app's idempotent replay cannot wedge on `idempotency_error`. (b) *24h sequencing:* deploy within Stripe's idempotency retention, or use the documented fallback — replay after expiry fails closed (`amount_already_transferred`), the order stays `payout_pending`, and the operator writes the probe's transfer id onto the order and lets reconcile settle it; probe evidence records the transfer id for exactly this path. **Landed** in the probe runbook; the reconcile fallback was exercised for real (probe-created transfer reconciled onto the wedged order; settlement settled via webhook redelivery).
- **F3 — scope the generalization claim.** "Any non-EUR listing currency works" is unproven across Stripe's per-pair bound semantics; state it as "probe-proven for GBP→EUR at current rates; other pairs rely on fail-closed retry + stale-order alerting", with the FX observability log line so wedged pairs are diagnosable. **Landed** here, in ADR 0003 Amendment 3, and in the §5.3 runbook.
- **F4 — amend docs carrying the old invariant.** ADR 0003's R1 balance-transaction-equality framing and the deploy runbook's "cross-currency fails closed by design" paragraph had to be rewritten, or the repo would self-contradict; under the settlement-currency fallback, the ADR additionally records the derived-amount money-model deviation. **Landed** as ADR 0003 Amendment 3 + the §5.3 runbook update, in the same PR as the code.
- **N1** — `payout_currency` as `CHAR(3)` matching `orders.currency`. **Adopted.**
- **N2** — keep the same-currency `payout_charge_mismatch` message shape stable so alert/event parsers don't drift; only the FX path adds a new log line. **Adopted.**
- **N3** — the `bt.source === charge.id` assertion is added only if the probe shows the field present-and-matching; an absent field must not spuriously throw. **Adopted** (probe confirmed present-and-matching; assertion throws only when the field is present and differs).

## Probe: decision procedure and outcome

The probe ran in TEST mode against the live wedged order, using the order's **canonical payout idempotency key** — a successful probe transfer IS the order's real payout, and a failed attempt does not consume the key.

1. Read the payment intent + expanded latest charge and balance transaction; record presentment (amount/currency), settlement (amount/currency), and whether `balance_transaction.source` names the charge.
2. Attempt a **presentment-currency** `source_transaction` transfer (`amount = order total`, `currency = order currency`).
   - `201` → presentment-currency shape confirmed; the app's replay of the same key returns the same transfer.
   - `400` (currency constraint) → settlement-currency shape forced; a follow-up settlement-currency attempt on the same key is safe.
3. Record the `bt.source` observation either way (feeds the N3 binding decision).

**Outcome:** the presentment-currency transfer was **rejected (400)** — Stripe enforces settlement-currency `source_transaction` transfers; the settlement-currency transfer **succeeded (200)**, paying the wedged order its real payout. The probe-created transfer id was later reconciled onto the order row (the probe cannot write the DB — known F2 gap) and the settlement webhook redelivery moved the order to `paid_out`. **Consequence:** the primary shape was unimplementable as specced; the settlement-currency fallback (below) is what landed, keeping decision B's guard half (presentment exactness + structural binding) verbatim.

## Landed design

### Guard — `sellerNetTransfer` (src/stripe.ts)

Steps 1–2 unchanged (retrieve the payment intent with the expanded latest charge; the charge must be a succeeded charge object). Then:

1. Balance transaction present, else `payout_netting_unavailable`.
2. **Presentment exactness:** `charge.currency === order.currency.toLowerCase()` and `charge.amount === chargeTotalCents(order)`, else `payout_charge_mismatch` (message names the charge, not the balance transaction).
3. **Structural settlement binding:** when the balance transaction carries a string `source` field, it must equal the charge id, else `payout_charge_mismatch`; when the field is absent, the structural binding alone holds (the balance transaction was expanded from this charge of this order's payment intent — no code path yields a foreign one).
4. **Settlement amount:**
   - Same-currency (`bt.currency` = order currency): `bt.amount === chargeTotal` else `payout_charge_mismatch` — byte-identical to the pre-change invariant and message shape.
   - FX (`bt.currency` ≠ order currency): `bt.amount ≥ 1` else `payout_netting_unavailable`; transfer amount is the deterministic derived share `Math.round((gross × bt.amount) / chargeTotal)`; a derived amount `< 1` fails closed (`payout_netting_unavailable`). One structured log line per FX payout: `[payout] order <id>: FX settlement accepted bt=<amount> <cur> derived=<amount> for charge=<amount> <cur> (presentment verified exact)`.
5. `gross ≥ 1` else `payout_netting_unavailable`; returns `{ amountCents, currency, sourceChargeId }` where currency is the order currency under same-currency settlement and the settlement currency under FX.

### Transfer construction

Same `source_transaction: charge.id` binding and the same `payout:{order_id}` idempotency key as before. Same-currency settlement produces params byte-identical to the pre-change release (CI snapshot assertion); FX settlement transfers the derived amount in the settlement currency. Safety property: since `gross ≤ chargeTotal`, the derived amount is `≤ bt.amount` **always** — a payout can never exceed what the charge settled for. Every input is fixed once the charge settles, so replays carry identical params and drift can only produce `idempotency_error`, never a second transfer.

### Settle, reverse, refund — unchanged

Settlement is `transfer_id`-keyed and amount-agnostic (`transfer.created/updated` webhook → paid-out; inline reconcile same keying). Dispute-lost reversal is a **full** reversal by `transfer_id` — currency-agnostic. Refund amounts derive from the order row as before. **No payout state-machine change:** no new states, no new transitions; the fix alters only the acceptance predicate of a payout attempt. The retry machinery is unchanged (fail-closed throw → `payout_attempt_failed` event → next sweep; stale-order alert).

## Data model

Additive, expand-only (protected-path change; spec + security review + sign-off stated in the landing PR):

- `orders.payout_amount_cents BIGINT` — what the seller transfer actually moved (cents).
- `orders.payout_currency CHAR(3)` — the transfer currency (order currency under same-currency settlement, settlement currency under FX).

Written in the same UPDATE as `transfer_id` at exactly two write sites (`releaseFunds` inline release; `attemptPayout` sweep retry). NULL for every pre-deploy row and for zero-base orders (no transfer exists). No backfill; no read-side change in this landing — surfacing payout currency/amount in order reads is a deliberate later item.

## Configuration surface

**None.** No new env keys, no flags, no TEST/LIVE branch: the guard is pure charge/balance-transaction math against the immutable order row, identical in both Stripe modes. The only deploy-visible delta is the two additive columns above, applied automatically by the standard idempotent schema step on the next deploy (single-transaction, replay-safe; leftover columns are harmless on code rollback).

## EUR regression evidence

The `transfers.create` params snapshot captured from the pre-change tree is asserted byte-identical in CI: same-currency orders take exactly the old guard branch and the old param construction path (single code path — the snapshot is what production builds, not a parallel construction).

## Rollout + rollback

- **Rollout:** merge → deploy (schema step adds the columns) → the sweep retries previously wedged non-EUR orders within one sweep interval. Verified live in TEST mode: the wedged GBP order paid out and reached `paid_out` (probe + reconcile + webhook redelivery as recorded above).
- **Rollback:** redeploy the previous image. Orders already `paid_out` are correct final states (no reverse migration, settled rows untouched). Wedged orders return to today's fail-closed retry state — safe, alerts resume. No flag to flip; the guard change is atomic.
- **Blast radius:** exported function signatures unchanged; MCP tool surface unchanged; registry-listed installs unaffected; self-hosted non-EUR deployments gain working payouts (intended); same-currency deployments see zero behavior change.

## Alternatives rejected (post-probe)

- **Refund-and-retry at presentment currency** — Stripe rejects presentment-currency `source_transaction` transfers outright (probe-confirmed); there is no retry shape that keeps them.
- **Paying the presentment base in the settlement currency** — transfers unbacked funds: the amount no longer relates to what the charge settled for (over- or under-pays vs. settlement).
- **Widening the FX path to all currency pairs by assumption** — no evidence beyond GBP→EUR; the generalization stays scoped to the probe evidence (F3), with fail-closed retry + alerting as the safety net elsewhere.

## Open items

1. Surface `payout_amount_cents`/`payout_currency` in order reads (seller-visible payout currency under FX settlement) — later PR, read-side only.
2. Additional currency pairs remain probe-unproven; the FX log line + stale-order alerting is the diagnosability path if one wedges.
3. Double-FX spread on the seller leg under FX settlement (settlement EUR → seller base GBP) is a platform fee-pool cost, owner FYI; no code decision.
