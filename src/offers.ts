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
// limits, seller floor auto-reject) and offer notifications. Accept /
// counter / reject / withdraw + auto-accept land in 1b; the expiry and
// payment-window sweeps in 1c. Nothing here is reachable from MCP yet —
// the tools PR wires that (this deploy is dark by construction).

import type { PoolClient } from "pg";
import { pool } from "./db.js";
import { planAccountNotification } from "./notify/items.js";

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

export class OfferError extends Error {
  constructor(
    public readonly code:
      | "not_found" | "own_item" | "item_unavailable" | "offer_too_low"
      | "offer_limit_listing" | "offer_limit_daily" | "offer_limit_open"
      | "bad_amount" | "bad_settings" | "not_recipient" | "illegal",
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

export interface CreateOfferInput {
  itemId: string;
  buyerId: string;
  amountCents: number;
}

export interface CreateOfferResult {
  offer: OfferRow;
  /** True when the seller's floor rule rejected the offer on arrival. The
   *  buyer learns why via the notification (reason: "floor") — the floor
   *  amount itself is never disclosed to the counterpart side. */
  autoRejected: boolean;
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
  let outcome: CreateOfferResult & { notify?: { recipientId: string; role: "buyer" | "seller"; eventType: string; extra?: Record<string, unknown> }; itemTitle: string };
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
    const minCents = Math.floor(item_row.price_cents * MIN_OFFER_RATIO);
    if (input.amountCents < minCents) {
      throw new OfferError(
        "offer_too_low",
        `Offers must be at least 50% of the listed price (${minCents} cents).`,
      );
    }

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
      outcome = {
        offer, autoRejected: false, itemTitle: item_row.title,
        notify: { recipientId: item_row.seller_id, role: "seller", eventType: "seller.offer_received" },
      };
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
