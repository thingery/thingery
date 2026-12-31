// Price offers & counteroffers core (spec docs/specs/price-offers.md, THI-4931;
// PR 1a THI-4936). Native listings only — external listings have no offers.
//
// Normative protocol (same discipline as src/orders.ts): every status change
// is ONE conditional UPDATE … WHERE id = $id AND status = 'expected'
// (rowcount-checked) inside the same transaction as its side effects. Zero
// rows = racing writer or illegal transition → OfferError, never inferred.
// Terminal states are final: a counter inserts a NEW row (parent_offer_id)
// and CASes its parent pending → countered in the same transaction.
//
// PR 1a scope: settings, creation-side rules (min-offer floor, anti-spam
// limits, seller floor auto-reject) and offer notifications. PR 1b adds the
// accept path (order handoff + compensation, below) and the decision verbs
// (src/offers-lifecycle.ts); the expiry and payment-window sweeps land in
// 1c. Nothing here is reachable from MCP yet — the tools PR wires that
// (this deploy is dark by construction).

import type { PoolClient } from "pg";
import { pool } from "./db.js";
import { planAccountNotification } from "./notify/items.js";
import { RateLimiter } from "./rate-limit.js";
import { orderFlowConfig, type OrderFlowConfig } from "./config.js";
import { buyerProtectionBaseCents, buyerProtectionFeeCents } from "./fees.js";
import { AddressSuggestedError } from "./address-verification.js";
import { cardReadySql, sellerCountrySql } from "./first-sales.js";
import { cardOnlyOrderability, createOrder, sellerPayoutGate, type ShippingAddress } from "./order-flow.js";
import type { OrderRow } from "./orders.js";

// Decided product parameters (CEO, 2026-12-21, THI-4936) — constants, not
// config: changing them is a product decision, not a deployment knob.
export const OFFER_PENDING_HOURS = 72;
export const OFFER_PAYMENT_WINDOW_HOURS = 24; // documented; the window itself rides orders.payment_deadline
export const MIN_OFFER_RATIO = 0.5;           // buyer moves ≥ 50% of the current listed price
export const MAX_OFFERS_PER_LISTING = 5;      // per (item, buyer) chain, counters included
export const MAX_OFFERS_PER_BUYER_PER_DAY = 10; // platform-wide, counters included
/** Postgres INTEGER ceiling — item_offers.amount_cents and the sellers rule
 *  columns are INTEGER, so anything above this would surface as a raw 22003. */
export const MAX_MONEY_CENTS = 2_147_483_647;

export const OFFER_STATUSES = [
  "pending", "accepted", "rejected", "countered", "cancelled", "expired", "expired_unpaid",
] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

export interface OfferRow {
  id: string;
  item_id: string;
  seller_id: string;
  buyer_id: string;
  created_by: "buyer" | "seller";
  amount_cents: number;
  currency: string;
  status: OfferStatus;
  parent_offer_id: string | null;
  order_id: string | null;
  expires_at: Date;
  decided_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** What the fee preview reads: the offer's amount, the seller's payout gate
 *  (createOrder's sellerPayoutGate columns) and, once the offer has produced
 *  an order, that order's frozen payment mode and stored fee. */
export interface OfferFeePreviewInput {
  amount_cents: number;
  seller_payout_ready: boolean;
  seller_stripe_country: string | null;
  order_payment_mode?: string | null;
  order_buyer_protection_fee_cents?: number | null;
}

/** Buyer-protection fee preview for an offer payload (THI-6217) — the twin of
 *  itemToPublic's field, priced on the OFFER amount instead of the listed
 *  price. Present exactly when the order this offer produces is a 'stripe'
 *  order, the only mode that carries the fee:
 *  - offer already has an order ⇒ that order's STORED fee (frozen at mint,
 *    src/fees.ts header) when it is a stripe order, absent otherwise;
 *  - no order yet ⇒ the same route derivation createOrder applies to an
 *    accepted offer (card-only: the shared gate's channel; otherwise payments
 *    configured AND seller payout-ready), computed through src/fees.ts.
 *  Clients never compute the fee; absent means no card charge applies. */
export function offerFeePreview(
  cfg: Pick<OrderFlowConfig, "cardOnlyMode" | "stripePaymentsEnabled" | "sellerCountryAllowlist">,
  input: OfferFeePreviewInput,
): { buyer_protection_fee_cents?: number } {
  if (input.order_payment_mode != null) {
    return input.order_payment_mode === "stripe" && (input.order_buyer_protection_fee_cents ?? 0) > 0
      ? { buyer_protection_fee_cents: input.order_buyer_protection_fee_cents! }
      : {};
  }
  const cardRoute = cfg.cardOnlyMode
    ? cardOnlyOrderability(cfg, {
        priceCents: input.amount_cents,
        payoutReady: input.seller_payout_ready,
        country: input.seller_stripe_country,
      }).channel === "stripe"
    : cfg.stripePaymentsEnabled && input.seller_payout_ready;
  return cardRoute
    ? {
        buyer_protection_fee_cents: buyerProtectionFeeCents(
          buyerProtectionBaseCents({ price_cents: input.amount_cents, shipping_price_cents: 0 }),
        ),
      }
    : {};
}

/** SQL twins of OfferFeePreviewInput for list queries that already join the
 *  offer (alias `o`), its item (`i`), seller (`s`) and order (`ord`, LEFT JOIN). */
export const offerFeePreviewColumns = (): string =>
  `${cardReadySql("s", { priceCents: "o.amount_cents", currency: "i.currency" })} AS seller_payout_ready,
   ${sellerCountrySql("s")} AS seller_stripe_country,
   ord.payment_mode AS order_payment_mode,
   ord.buyer_protection_fee_cents AS order_buyer_protection_fee_cents`;

/** Single-offer read of the preview inputs (mutation responses). `orderId`
 *  overrides the row's order_id when the caller holds a fresher link. */
export async function loadOfferFeePreview(
  offer: Pick<OfferRow, "amount_cents" | "seller_id" | "order_id" | "item_id">,
  orderId: string | null = offer.order_id,
): Promise<{ buyer_protection_fee_cents?: number }> {
  const { rows } = await pool.query<
    Pick<OfferFeePreviewInput, "order_payment_mode" | "order_buyer_protection_fee_cents"> & { currency: string }
  >(
    `SELECT i.currency, ord.payment_mode AS order_payment_mode,
            ord.buyer_protection_fee_cents AS order_buyer_protection_fee_cents
       FROM items i
       LEFT JOIN orders ord ON ord.id = $2
      WHERE i.id = $1`,
    [offer.item_id, orderId],
  );
  const row = rows[0];
  if (!row) return {};
  const payout = await sellerPayoutGate(offer.seller_id, pool, {
    priceCents: offer.amount_cents,
    currency: row.currency,
  });
  return offerFeePreview(orderFlowConfig(), {
    amount_cents: offer.amount_cents,
    seller_payout_ready: payout.ready,
    seller_stripe_country: payout.country,
    order_payment_mode: row.order_payment_mode,
    order_buyer_protection_fee_cents: row.order_buyer_protection_fee_cents,
  });
}

/** Fee quote for an offer amount that has not been sent yet (THI-6217): what
 *  the web offer form shows while the buyer types. Same derivation as the
 *  offer payload (offerFeePreview, no order yet), so the quote can never
 *  disagree with the offer then created. Read-only; null when the id is not
 *  an active first-party listing. Deliberately NOT an offer validation: the
 *  min-offer floor, caps and own-item rule stay with createOffer. */
export async function quoteOfferFee(
  itemId: string,
  amountCents: number,
): Promise<{ amount_cents: number; currency: string; buyer_protection_fee_cents?: number; total_cents?: number } | null> {
  const { rows } = await pool.query<{ seller_id: string; currency: string }>(
    "SELECT seller_id, currency FROM items WHERE id = $1 AND status = 'active'",
    [itemId],
  );
  const row = rows[0];
  if (!row) return null;
  const payout = await sellerPayoutGate(row.seller_id, pool, { priceCents: amountCents, currency: row.currency });
  const { buyer_protection_fee_cents: fee } = offerFeePreview(orderFlowConfig(), {
    amount_cents: amountCents,
    seller_payout_ready: payout.ready,
    seller_stripe_country: payout.country,
  });
  return {
    amount_cents: amountCents,
    currency: row.currency,
    ...(fee !== undefined ? { buyer_protection_fee_cents: fee, total_cents: amountCents + fee } : {}),
  };
}

export class OfferError extends Error {
  constructor(
    public readonly code:
      | "not_found" | "own_item" | "item_unavailable" | "offer_too_low"
      | "offer_limit_listing" | "offer_limit_daily" | "offer_limit_open"
      | "bad_amount" | "bad_settings" | "not_recipient" | "illegal"
      | "offer_expired",
    message: string,
  ) {
    super(message);
  }
}

export interface OfferSettings {
  /** Floor price: buyer moves below this auto-reject instantly (cents). */
  floorCents: number | null;
  /** Auto-accept threshold: buyer moves ≥ this accept instantly (cents). */
  autoAcceptCents: number | null;
  /** The single currency both thresholds are expressed in. */
  currency: string;
}

/** Save the seller's standing offer rules (account page, PR 3 route). Y ≥ X
 *  is validated here AND backstopped by sellers_offer_rules_check. Setting a
 *  side to null disables that rule; both null = all offers manual. */
export async function saveOfferSettings(
  sellerId: string,
  settings: OfferSettings,
): Promise<void> {
  const { floorCents, autoAcceptCents, currency } = settings;
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new OfferError("bad_settings", "offer_rules_currency must be a 3-letter currency code.");
  }
  for (const [name, v] of [["floor", floorCents], ["auto-accept", autoAcceptCents]] as const) {
    if (v !== null && (!Number.isInteger(v) || v < 0 || v > MAX_MONEY_CENTS)) {
      throw new OfferError("bad_settings", `${name} price must be a non-negative integer amount of cents.`);
    }
  }
  if (floorCents !== null && autoAcceptCents !== null && autoAcceptCents < floorCents) {
    throw new OfferError("bad_settings", "Auto-accept threshold (Y) must be ≥ floor price (X).");
  }
  await pool.query(
    `UPDATE sellers SET offer_floor_cents = $2, offer_auto_accept_cents = $3,
       offer_rules_currency = $4 WHERE id = $1`,
    [sellerId, floorCents, autoAcceptCents, currency],
  );
}

/** One hourly budget per account, shared by the settings page and the MCP tools. */
export const offerSettingsLimiter = new RateLimiter(60, 60 * 60_000);

export async function readOfferSettings(sellerId: string): Promise<OfferSettings | null> {
  const { rows } = await pool.query<{
    offer_floor_cents: number | null; offer_auto_accept_cents: number | null; offer_rules_currency: string | null;
  }>(
    "SELECT offer_floor_cents, offer_auto_accept_cents, offer_rules_currency FROM sellers WHERE id = $1",
    [sellerId],
  );
  return rows[0]
    ? {
        floorCents: rows[0].offer_floor_cents,
        autoAcceptCents: rows[0].offer_auto_accept_cents,
        currency: rows[0].offer_rules_currency ?? "EUR",
      }
    : null;
}

// --- Notifications -----------------------------------------------------------
// Every offer event lands in the existing notification channel
// (planAccountNotification — the notifications table is the channel; the
// email outbox row rides along and the delivery sweep is the single choke
// point). Payloads are PII-free: ids, title, amount, currency, reason.
// dedupeKey is per (event, offer): replays and sweep retries are no-ops.

const OFFER_SUBJECTS: Record<string, (t: string) => string> = {
  "seller.offer_received": (t) => `New offer on ${t} — Thingery`,
  "seller.offer_countered": (t) => `Counteroffer on ${t} — Thingery`,
  "seller.offer_accepted": (t) => `Offer accepted on ${t} — Thingery`,
  "seller.offer_rejected": (t) => `Offer declined on ${t} — Thingery`,
  "seller.offer_expired": (t) => `Offer expired on ${t} — Thingery`,
  "seller.offer_auto_accepted": (t) => `Offer auto-accepted on ${t} — Thingery`,
  "seller.offer_cancelled": (t) => `Offer withdrawn on ${t} — Thingery`,
  "seller.offer_payment_timeout": (t) => `Unpaid offer order on ${t} — Thingery`,
  "buyer.offer_received": (t) => `The seller offers you a price on ${t} — Thingery`,
  "buyer.offer_countered": (t) => `Counteroffer received on ${t} — Thingery`,
  "buyer.offer_accepted": (t) => `Offer accepted: ${t} — pay within 24h — Thingery`,
  "buyer.offer_auto_accepted": (t) => `Offer auto-accepted: ${t} — pay within 24h — Thingery`,
  "buyer.offer_rejected": (t) => `Offer declined on ${t} — Thingery`,
  "buyer.offer_expired": (t) => `Offer expired on ${t} — Thingery`,
  "buyer.offer_cancelled": (t) => `Offer withdrawn on ${t} — Thingery`,
  "buyer.offer_payment_timeout": (t) => `Offer payment window closed on ${t} — Thingery`,
};

/** Plan one notification (+ email) for an offer event. Caller supplies the
 *  recipient's account id and role; the email address is looked up here so
 *  call sites stay one-liners. */
export async function notifyOfferEvent(p: {
  recipientId: string;
  role: "buyer" | "seller";
  eventType: string;
  offer: Pick<OfferRow, "id" | "item_id" | "amount_cents" | "currency" | "status">;
  itemTitle: string;
  extra?: Record<string, unknown>;
  client?: PoolClient;
}): Promise<void> {
  const subject = OFFER_SUBJECTS[p.eventType]?.(p.itemTitle.slice(0, 80));
  if (!subject) throw new Error(`notifyOfferEvent: unknown event type ${p.eventType}`);
  const email = await pool.query<{ email: string | null }>(
    "SELECT email FROM sellers WHERE id = $1",
    [p.recipientId],
  );
  await planAccountNotification({
    recipientId: p.recipientId,
    toEmail: email.rows[0]?.email ?? null,
    eventType: p.eventType,
    role: p.role,
    subject,
    dedupeKey: `${p.eventType}:${p.offer.id}`,
    payload: {
      offer_id: p.offer.id, item_id: p.offer.item_id, item_title: p.itemTitle,
      amount_cents: p.offer.amount_cents, currency: p.offer.currency,
      offer_status: p.offer.status, ...(p.extra ?? {}),
    },
    ...(p.client ? { client: p.client } : {}),
  });
}

// --- Creation (buyer-initiated; PR 1a) --------------------------------------

/** Throws when the chat moved on since the actor decided. Runs in the move's own transaction, under
 *  the pair's lock, so two confirmations of one decision cannot both pass. */
export type StillAsSeen = (db: PoolClient, pair: Pick<OfferRow, "item_id" | "buyer_id">) => Promise<void>;

export interface CreateOfferInput {
  itemId: string;
  buyerId: string;
  amountCents: number;
  /** Only consumed by the auto-accept branch (a buyer offer ≥ Y turns into
   *  an order instantly): forwarded to the order handoff so the flow can
   *  complete in one step. Without it, a shippable item's auto-accept
   *  degrades gracefully: the offer stays pending and the seller is
   *  notified offer_received (address collected by the accept path). */
  shippingAddress?: ShippingAddress;
  stillAsSeen?: StillAsSeen;
}

export interface CreateOfferResult {
  offer: OfferRow;
  /** True when the seller's floor rule rejected the offer on arrival. The
   *  buyer learns why via the notification (reason: "floor") — the floor
   *  amount itself is never disclosed to the counterpart side. */
  autoRejected: boolean;
  /** True when the seller's auto-accept rule accepted the offer instantly
   *  (system as deciding actor); orderId carries the created order with its
   *  24h payment window. Absent when the offer waits for the seller. */
  autoAccepted?: boolean;
  orderId?: string;
}

/** Buyer makes an offer on a native listing (MCP tool lands in a later PR).
 *  Standing rules enforced system-side, agent or no agent: floor below X
 *  auto-rejects instantly; anti-spam limits (1 open / 5 per listing / 10 per
 *  day, counters included) bound the chain. The 72h clock starts here. */
export async function createOffer(input: CreateOfferInput): Promise<CreateOfferResult> {
  if (!Number.isInteger(input.amountCents) || input.amountCents < 0 || input.amountCents > MAX_MONEY_CENTS) {
    throw new OfferError("bad_amount", "Offer amount must be a non-negative integer amount of cents.");
  }
  // Transaction first, notifications after: the tx client is released before
  // any notification work so bursty callers cannot starve the pool (each
  // createOffer would otherwise hold two clients across its notify window).
  let outcome: CreateOfferResult & {
    notify?: { recipientId: string; role: "buyer" | "seller"; eventType: string; extra?: Record<string, unknown> };
    itemTitle: string;
  };
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const item = await db.query<{
      id: string; seller_id: string; title: string; price_cents: number; currency: string; status: string;
    }>(
      "SELECT id, seller_id, title, price_cents, currency, status FROM items WHERE id = $1",
      [input.itemId],
    );
    const item_row = item.rows[0];
    if (!item_row) throw new OfferError("not_found", "Item not found.");
    if (item_row.seller_id === input.buyerId) {
      throw new OfferError("own_item", "Sellers cannot offer on their own listing.");
    }
    if (item_row.status !== "active") {
      throw new OfferError("item_unavailable", "This listing is no longer open to offers.");
    }
    // Min-offer floor: ≥ 50% of the CURRENT listed price (a mid-chain price
    // change re-bases the floor for subsequent buyer moves — decided params).
    // Clamped to ≥ 1 cent so a 0-price listing cannot produce 0-cent offers
    // (THI-5014 zero-amount advisory).
    const minCents = Math.max(1, Math.floor(item_row.price_cents * MIN_OFFER_RATIO));
    if (input.amountCents < minCents) {
      throw new OfferError(
        "offer_too_low",
        `Offers must be at least 50% of the listed price (${minCents} cents).`,
      );
    }

    // Race serialization for the per-listing caps (THI-5014 advisory):
    // count-then-insert under READ COMMITTED lets N concurrent offers pass
    // at n = cap-1. One transaction-scoped lock per (item, buyer) chain
    // serializes every creation/counter for the pair before any cap read.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))", [
      input.itemId,
      input.buyerId,
    ]);
    await input.stillAsSeen?.(db, { item_id: input.itemId, buyer_id: input.buyerId });

    // Anti-spam 2: max 5 offers per buyer per listing TOTAL — every row in
    // the chain (either author) counts, so a chain cannot exceed 5 hops.
    const pair = await db.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM item_offers WHERE item_id = $1 AND buyer_id = $2",
      [input.itemId, input.buyerId],
    );
    if (pair.rows[0].n >= MAX_OFFERS_PER_LISTING) {
      throw new OfferError(
        "offer_limit_listing",
        `Offer limit reached for this listing (${MAX_OFFERS_PER_LISTING} per buyer).`,
      );
    }

    // Anti-spam 1: at most one pending offer per (listing, buyer) — enforced
    // by the partial unique index; the pre-check gives a friendly error and
    // the index arbitrates the race (23505 → same code).
    const openOffer = await db.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM item_offers WHERE item_id = $1 AND buyer_id = $2 AND status = 'pending'",
      [input.itemId, input.buyerId],
    );
    if (openOffer.rows[0].n > 0) {
      throw new OfferError("offer_limit_open", "You already have an open offer on this listing.");
    }

    // Anti-spam 3: 10 offers per buyer per day platform-wide (counters
    // included). Atomic conditional upsert (THI-380 R2 pattern): the
    // increment only lands while offers < cap — delete-cycling cannot reset it.
    const quota = await db.query<{ offers: number }>(
      `INSERT INTO offer_buyer_quota (buyer_id, day, offers)
       VALUES ($1, CURRENT_DATE, 1)
       ON CONFLICT (buyer_id, day) DO UPDATE SET offers = offer_buyer_quota.offers + 1
       WHERE offer_buyer_quota.offers < $2
       RETURNING offers`,
      [input.buyerId, MAX_OFFERS_PER_BUYER_PER_DAY],
    );
    if (!quota.rows[0]) {
      throw new OfferError(
        "offer_limit_daily",
        `Daily offer limit reached (${MAX_OFFERS_PER_BUYER_PER_DAY} per day). Try again tomorrow.`,
      );
    }

    // Seller standing rules (floor): the system enforces them even when the
    // seller has no agent. Rules apply only in the seller's configured
    // currency — never a silent cross-currency comparison.
    const rules = await db.query<{
      offer_floor_cents: number | null; offer_auto_accept_cents: number | null; offer_rules_currency: string;
    }>(
      "SELECT offer_floor_cents, offer_auto_accept_cents, offer_rules_currency FROM sellers WHERE id = $1",
      [item_row.seller_id],
    );
    const cfg = rules.rows[0];
    const floorApplies =
      cfg?.offer_floor_cents != null && cfg.offer_rules_currency === item_row.currency;
    const autoAcceptApplies =
      cfg?.offer_auto_accept_cents != null && cfg.offer_rules_currency === item_row.currency;
    if (floorApplies && input.amountCents < cfg.offer_floor_cents!) {
      const rejected = await insertOffer(db, input, item_row, "rejected");
      await db.query("COMMIT");
      outcome = {
        offer: rejected, autoRejected: true,
        itemTitle: item_row.title,
        notify: {
          recipientId: input.buyerId, role: "buyer", eventType: "buyer.offer_rejected",
          // reason only: the seller's exact floor stays private.
          extra: { reason: "floor" },
        },
      };
    } else {
      const offer = await insertOffer(db, input, item_row, "pending");
      await db.query("COMMIT");
      if (autoAcceptApplies && input.amountCents >= cfg.offer_auto_accept_cents!) {
        // Auto-accept (decided params): a buyer move ≥ Y accepts instantly,
        // system as deciding actor. The offer row is committed above — if
        // the order handoff fails, completeAcceptance compensates and the
        // error is swallowed HERE on purpose: the buyer's offer stands
        // (pending again), and rethrowing would misreport a placed offer
        // as failed.
        try {
          const { offer: accepted, order } = await completeAcceptance(offer, {
            system: true,
            shippingAddress: input.shippingAddress,
          });
          outcome = { offer: accepted, autoRejected: false, autoAccepted: true, orderId: order.id, itemTitle: item_row.title };
        } catch {
          // Graceful degradation: the order handoff refused (typically a
          // shippable item without an address). The offer stands pending —
          // notify the seller so it never sits in silence.
          outcome = {
            offer, autoRejected: false, itemTitle: item_row.title,
            notify: { recipientId: item_row.seller_id, role: "seller", eventType: "seller.offer_received" },
          };
        }
      } else {
        outcome = {
          offer, autoRejected: false, itemTitle: item_row.title,
          notify: { recipientId: item_row.seller_id, role: "seller", eventType: "seller.offer_received" },
        };
      }
    }
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    // Two concurrent creations racing past the open-offer pre-check are
    // arbitrated by item_offers_one_pending_per_pair: translate its 23505
    // into the same friendly error the pre-check produces.
    if ((err as { code?: string } | null)?.code === "23505") {
      throw new OfferError("offer_limit_open", "You already have an open offer on this listing.");
    }
    throw err;
  } finally {
    db.release();
  }
  if (outcome.notify) {
    await notifyOfferEvent({
      recipientId: outcome.notify.recipientId,
      role: outcome.notify.role,
      eventType: outcome.notify.eventType,
      offer: outcome.offer,
      itemTitle: outcome.itemTitle,
      extra: outcome.notify.extra,
    });
  }
  const { notify: _n, itemTitle: _t, ...result } = outcome;
  void _n; void _t;
  return result;
}

// --- Acceptance (order handoff, PR 1b) --------------------------------------

async function itemTitle(itemId: string): Promise<string> {
  const r = await pool.query<{ title: string }>("SELECT title FROM items WHERE id = $1", [itemId]);
  return r.rows[0]?.title ?? "";
}
export { itemTitle };

export interface CompleteAcceptanceResult {
  offer: OfferRow;
  order: OrderRow;
}

/** Order handoff for an accepted-or-pending offer (spec §Order handoff):
 *  CAS pending → accepted (decided_at = now) — auto-accept paths hand it a
 *  fresh pending row; acceptOffer arrives already accepted and the CAS is
 *  a no-op. Then create the order at the agreed price (24h payment window
 *  rides orders.payment_deadline), link order_id, and notify both parties —
 *  strictly after the order commit (THI-5014 advisory). On failure the
 *  offer is compensated: back to `pending` while the item is still active,
 *  else to terminal `rejected` (reason item_unavailable) — never re-armed
 *  against a listing that can no longer produce an order (THI-5014
 *  repair-time advisory). A crash between the CAS and the link leaves an
 *  accepted offer with order_id NULL — the offers sweep's orphan rule
 *  re-links the live order. */
export async function completeAcceptance(
  accepted: OfferRow,
  opts: { system?: boolean; shippingAddress?: ShippingAddress } = {},
): Promise<CompleteAcceptanceResult> {
  const cas = await pool.query<OfferRow>(
    "UPDATE item_offers SET status = 'accepted', decided_at = now() WHERE id = $1 AND status = 'pending' RETURNING *",
    [accepted.id],
  );
  const target = cas.rows[0] ?? accepted;
  let order: OrderRow;
  const orderInput = {
    buyerId: target.buyer_id,
    itemId: target.item_id,
    priceOverrideCents: target.amount_cents,
    shippingAddress: opts.shippingAddress,
  };
  try {
    try {
      ({ order } = await createOrder(orderInput));
    } catch (err) {
      if (!(err instanceof AddressSuggestedError)) throw err;
      // The carrier offered a correction, but an acceptance has no one to
      // ask: the deciding party is often the seller (or the system), who
      // must never see or pick the buyer's address. The address is the one
      // the buyer already chose, so it ships as given. The retry reads the
      // suggestion the first attempt just cached (no second provider call)
      // and stores it on the order as suggested/kept for the buyer to see —
      // marked awaiting_buyer, because this keep was not the buyer's choice
      // (THI-6255): they can still resolve it while the order is unpaid.
      ({ order } = await createOrder({
        ...orderInput,
        verificationChoice: "keep_original",
        verificationUnprompted: true,
      }));
    }
  } catch (err) {
    await compensateFailedAcceptance(target);
    throw err;
  }
  // Link in its own statement (createOrder owns its transaction). A crash
  // before this write leaves accepted + order_id NULL — sweep-repairable.
  const linked = await pool.query<OfferRow>(
    "UPDATE item_offers SET order_id = $2 WHERE id = $1 AND status = 'accepted' AND order_id IS NULL RETURNING *",
    [target.id, order.id],
  );
  const offer = linked.rows[0] ?? target;
  const title = await itemTitle(offer.item_id);
  const eventType = opts.system ? "auto_accepted" : "accepted";
  await notifyOfferEvent({
    recipientId: offer.buyer_id, role: "buyer", eventType: `buyer.offer_${eventType}`,
    offer, itemTitle: title, extra: { order_id: order.id },
  });
  await notifyOfferEvent({
    recipientId: offer.seller_id, role: "seller", eventType: `seller.offer_${eventType}`,
    offer, itemTitle: title, extra: { order_id: order.id },
  });
  return { offer, order };
}

/** Compensation (spec §Order handoff): CAS accepted → pending while the
 *  item is still active, else → terminal `rejected` (both parties notified,
 *  reason item_unavailable). decided_at stays stamped on a re-pended row:
 *  it records that a decision attempt happened; the state machine only
 *  reads it as information, never as a transition guard. */
async function compensateFailedAcceptance(accepted: OfferRow): Promise<void> {
  const db = await pool.connect();
  let terminal: OfferRow | null = null;
  try {
    await db.query("BEGIN");
    const item = await db.query<{ status: string }>("SELECT status FROM items WHERE id = $1", [accepted.item_id]);
    const active = item.rows[0]?.status === "active";
    const cas = await db.query<OfferRow>(
      `UPDATE item_offers SET status = $2,
         decided_at = CASE WHEN $2 = 'rejected' THEN now() ELSE decided_at END
       WHERE id = $1 AND status = 'accepted' AND order_id IS NULL RETURNING *`,
      [accepted.id, active ? "pending" : "rejected"],
    );
    await db.query("COMMIT");
    if (!active && cas.rows[0]) terminal = cas.rows[0];
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    // Compensation is best-effort: the original createOrder error is the
    // one that matters to the caller; the orphan sweep repairs anything
    // this leave behind.
    console.error("[offers] compensation failed:", err);
  } finally {
    db.release();
  }
  if (terminal) {
    const title = await itemTitle(terminal.item_id);
    await notifyOfferEvent({
      recipientId: terminal.buyer_id, role: "buyer", eventType: "buyer.offer_rejected",
      offer: terminal, itemTitle: title, extra: { reason: "item_unavailable" },
    });
    await notifyOfferEvent({
      recipientId: terminal.seller_id, role: "seller", eventType: "seller.offer_rejected",
      offer: terminal, itemTitle: title, extra: { reason: "item_unavailable" },
    });
  }
}

/** Shared INSERT: expiry = created_at + 72h (UTC clock, sweep-scanned).
 *  Directly-terminal inserts (floor auto-reject) stamp decided_at at once. */
async function insertOffer(
  db: PoolClient,
  input: CreateOfferInput,
  item: { id: string; seller_id: string; title: string; currency: string },
  status: "pending" | "rejected",
): Promise<OfferRow> {
  const inserted = await db.query<OfferRow>(
    `INSERT INTO item_offers (item_id, seller_id, buyer_id, created_by, amount_cents, currency, status, expires_at, decided_at)
     VALUES ($1, $2, $3, 'buyer', $4, $5, $6, now() + ($7 || ' hours')::interval, $8)
     RETURNING *`,
    [input.itemId, item.seller_id, input.buyerId, input.amountCents, item.currency, status,
     String(OFFER_PENDING_HOURS), status === "pending" ? null : new Date()],
  );
  return inserted.rows[0];
}
