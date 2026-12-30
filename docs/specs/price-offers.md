# Price offers & counteroffers (native listings)

Status: approved. Product parameters decided by the company, 2026-12; this
document describes core-product behavior only (governance lives outside the
public repo).

## Problem

Native listings are fixed-price only: a buyer who wants a different price has no
in-band way to ask, and a seller has no way to delegate price negotiation with
system-enforced guardrails. Vinted-style offers close this gap for native
listings; external listings are out of scope entirely (no control over their
price or availability).

## Context

- Thingery is the open item database and MCP server for AI agents to list, find, and trade second-hand goods. Offers extend the native-listing pipeline (items → orders) without touching the external-listing pipeline.
- Every offer event must reach both parties through the existing notification
  channel (notifications + email outbox + delivery sweep).
- Sellers may or may not have an agent. Seller standing rules (floor,
  auto-accept) must be enforced by the system, not by agent behavior.
- Direct orders already reserve the item, snapshot prices, and run a 24h
  payment window (orders state machine + orders sweep rule 1). An offer
  acceptance should converge into that exact machinery, not invent a second one.

## Product parameters (decided 2026-12)

- Offer window: 72h pending, then expired (system sweep).
- On accept, an order is created at the agreed price with the standard 24h
  payment window; if unpaid, the order is cancelled by the existing orders
  sweep and the offer lands `expired_unpaid`.
- Buyer moves (offers and buyer counters) must be ≥ 50% of the current listed
  price; lower is rejected at the door (`offer_too_low`).
- Seller standing rules, account-level (one pair for the whole account):
  - floor price X: a buyer move below X auto-rejects instantly;
  - auto-accept threshold Y: a buyer move ≥ Y is accepted instantly and the
    payment window starts;
  - Y ≥ X is validated at save time (service check + DB CHECK backstop).
  - Rules apply only to items listed in the rules' currency; no silent
    cross-currency comparison.
- Anti-spam limits (counters count toward every one):
  - at most 1 open offer per buyer per listing;
  - at most 5 offers per buyer per listing total;
  - at most 10 offers per buyer per day platform-wide.
- Shipping: an offer applies to the listed price only; the listing's shipping
  mode is unchanged (order creation resolves shipping exactly like a direct
  order).

## Design

### Data model (db/schema.sql — protected path)

- `item_offers`: one row per offer in a counter chain. Columns: `item_id`,
  `seller_id`, `buyer_id` (sellers IS the accounts table), `created_by`
  (buyer|seller), `amount_cents`, `currency` (snapshot of `items.currency`),
  `status`, `parent_offer_id` (chain root = NULL), `order_id` (set on accept),
  `expires_at` (pending deadline), `decided_at` (first non-pending stamp),
  timestamps. FKs cascade from items; order reference is plain.
- Status state machine (explicit, enforced by conditional UPDATEs in
  `src/offers.ts`):

  ```
  pending ─┬→ accepted ──→ expired_unpaid   (accepted, order unpaid past 24h)
           ├→ rejected    (seller, buyer-on-counter, or system floor rule)
           ├→ countered   (the recipient replied with a NEW pending row)
           ├→ cancelled   (author withdrew)
           └→ expired     (72h elapsed, system sweep)
  ```

  Every terminal state is final. A counter retires its parent (`pending →
  countered`) and inserts the new row in the same transaction; the new row's
  author is the counter's author, so "who may act" is always
  `created_by`'s opposite party for accept/counter, the author for withdraw,
  and the seller (or system) for reject.
- At most ONE pending row per (item, buyer): partial unique index on
  `(item_id, buyer_id) WHERE status = 'pending'` — the DB arbitrates the race.
- Indexes: listing history, buyer history, pending-expiry scan, accepted scan.
- `offer_buyer_quota (buyer_id, day, offers)`: per-buyer daily cap via the
  same atomic conditional upsert used by the wanted-intent daily quota (the
  increment only lands while the count is below the cap, so concurrent saves
  serialize on the row lock). Offer rows have no delete path — the rows are
  the cap's ground truth, the quota table only records today's spend.
- Seller standing rules on `sellers`: `offer_floor_cents`,
  `offer_auto_accept_cents` (NULL = rule off), `offer_rules_currency`
  (default EUR), plus `sellers_offer_rules_check` (Y ≥ X, NULL-tolerant).

### Order handoff (accept)

`acceptOffer` CASes the offer `pending → accepted` (with `decided_at`), then
calls `createOrder` with an offer-price override (agreed `amount_cents`
snapshotted into `orders.price_cents` instead of `items.price_cents`). The
override is a new optional parameter; all other order machinery (item
reservation conditional update, one-live-order-per-item index, seller payout
gate, shipping quote, Stripe checkout, `payment_deadline` = 24h,
notifications fan-out incl. the payment-deadline reminder) is reused
unchanged. Buyer-protection fee computes on the agreed price automatically
(`orders.price_cents` is its base). If order creation fails, the offer is
CASed back to `pending` (compensation); a hard crash between the two writes
leaves an accepted offer with `order_id IS NULL`, which the offers sweep
reverts to `pending` after 1h (log-only repair).

Auto-accept (buyer move ≥ Y) is the same path with the system as deciding
actor.

### Time side (offers sweep, mirrors orders-sweep)

In-process boot + interval sweep:
- rule 1: `pending` past `expires_at` → `expired` + notify both parties;
- rule 2: `accepted` with a cancelled/unpaid order past its payment deadline
  → `expired_unpaid` + notify both parties (the order itself is already
  cancelled by the orders sweep, which frees the item);
- rule 3: orphan repair — `accepted` with `order_id IS NULL` older than 1h →
  back to `pending` (then rule 1 catches a stale one).

The payment-window reminder for buyers is the existing
`buyer.payment_deadline_reminder` fan-out — it already fires for any pending
order approaching its deadline, offer orders included. No new reminder code.

### Notifications

One event → one notification (+ email) per party, deduped per
`(event_type, offer_id)` — replays and sweep retries are no-ops. Event
vocabulary (all under the account namespaces, PII-free payloads: ids, title,
amount, currency, reason): `seller/buyer.offer_received`, `seller/buyer
.offer_countered`, `seller/buyer.offer_accepted`, `seller/buyer
.offer_auto_accepted`, `seller/buyer.offer_rejected`,
`seller/buyer.offer_expired`, `seller/buyer.offer_cancelled`,
`seller/buyer.offer_payment_timeout`. Floor auto-rejects carry
`reason: "floor"` in the buyer payload. One generic email renderer covers the
whole vocabulary (copy table in `src/notify/templates.ts`).

### MCP / API surface

Out of scope for the first PRs: the MCP tools (`make_offer`,
`respond_to_offer`, offer settings, offer listing) and any web UI land in
follow-up PRs. Nothing in the data-model and core-logic PRs is reachable
until the tools PR wires them — those deploys are dark by construction.
External listings: offers are refused (`item_unavailable`) by checking the
listing source at creation.

## Migration plan

Single additive, idempotent block appended to `db/schema.sql` (whole-file
replay per docs/db-migrations.md): `CREATE TABLE IF NOT EXISTS`,
`ADD COLUMN IF NOT EXISTS`, guarded `ADD CONSTRAINT`, indexes
`IF NOT EXISTS`. No backfills (tables start empty; seller columns start NULL
= rules off). The `sellers` CHECK passes on all existing rows (both sides
NULL). No data changes, no destructive step, no contract phase.

## Test plan (tests/offers-core.test.ts, DB-backed)

Settings: valid save, Y<X rejected, malformed inputs, DB CHECK backstop.
Creation: 72h clock, currency snapshot, min-offer floor boundary, floor
auto-reject (+ reason payload, no seller spam), cross-currency rules skipped,
own-item and non-active refusals, bad amounts. Anti-spam: 1-open,
5-per-listing (rejects counted), 10/day platform-wide under concurrency.
Notifications: channel row + outbox row + dedupe replay no-op. The lifecycle
PR adds: accept/reject/counter chains, auto-accept, accept→order→payment
timeout, expiry sweep, orphan repair.

## Rollout & rollback

Rollout: data-model PR (dark) → core-module PR (dark) → lifecycle+sweep PR
(dark) → tools PR wires MCP. Each step is independently deployable and
inert. Rollback: revert the code PRs; the schema block is additive and
harmless if left in place (empty tables, unused columns). No feature flag
needed at this stage.

## Open questions

1. Should the daily cap reset on the UTC day or seller-local midnight?
   (UTC day — matches the wanted-intent quota; revisit only with user data.)
2. Counter-chain notification copy for buyers on seller counters uses the
   same "counteroffer received" event for both directions; the tools PR
   should name the events agents can subscribe to.
3. Whether accepted-offer emails should deep-link the checkout URL directly
   (currently the order page; the tools PR decides with the checkout
   handoff).
