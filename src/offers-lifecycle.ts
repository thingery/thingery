// Offer decisions — accept / reject / counter / withdraw (spec
// docs/specs/price-offers.md, state machine + §Order handoff; PR 1b of
// THI-4936). Same discipline as src/offers.ts: every status change is ONE
// conditional UPDATE … WHERE id = $id AND status = 'pending'
// (rowcount-checked) inside the same transaction as its side effects; the
// decision row is SELECT … FOR UPDATE so concurrent decisions serialize.
// "Who may act" is derived from created_by, never caller-asserted: the
// recipient decides accept/reject/counter, the author withdraws.
//
// Buyer moves (initial offers via createOffer AND buyer counters here)
// carry the same system rules: min-offer ≥ max(1, 50%) of the listed price,
// floor auto-reject, auto-accept ≥ Y — all currency-scoped to the seller's
// configured rules currency. Seller counters are free-priced.
//
// Nothing here is reachable from MCP yet — the tools PR wires it (this
// deploy is dark by construction).

import type { PoolClient } from "pg";
import { pool } from "./db.js";
import {
  MAX_MONEY_CENTS,
  MAX_OFFERS_PER_BUYER_PER_DAY,
  MAX_OFFERS_PER_LISTING,
  MIN_OFFER_RATIO,
  OFFER_PENDING_HOURS,
  OfferError,
  completeAcceptance,
  itemTitle,
  notifyOfferEvent,
  type OfferRow,
  type StillAsSeen,
} from "./offers.js";
import type { ShippingAddress } from "./order-flow.js";

type Side = "buyer" | "seller";

const otherSide = (s: Side): Side => (s === "buyer" ? "seller" : "buyer");
/** The account that owns a side of the offer. */
const sideAccount = (o: OfferRow, s: Side): string => (s === "buyer" ? o.buyer_id : o.seller_id);

/** Load a pending offer with a row lock: concurrent decisions on the same
 *  offer serialize here; a decided offer is an illegal decision, never
 *  silently re-decided. */
async function lockPendingOffer(db: PoolClient, offerId: string): Promise<OfferRow> {
  const r = await db.query<OfferRow>("SELECT * FROM item_offers WHERE id = $1 FOR UPDATE", [offerId]);
  const offer = r.rows[0];
  if (!offer) throw new OfferError("not_found", "Offer not found.");
  if (offer.status !== "pending") {
    throw new OfferError("illegal", `Offer is ${offer.status}; only pending offers can be decided.`);
  }
  // THI-4938 (tools PR): decisions and the sweep must agree — a pending offer
  // past expires_at is expired NOW, even before the sweep's next pass, so an
  // accept/counter/withdraw racing the sweep can never revive it.
  if (offer.expires_at.getTime() <= Date.now()) {
    throw new OfferError("offer_expired", "Offer is expired; it can no longer be decided.");
  }
  return offer;
}

/** Both parties learn that the listing can no longer produce an order
 *  (THI-5014: terminal, not a re-armed pending row). */
async function notifyItemUnavailable(offer: OfferRow): Promise<void> {
  const title = await itemTitle(offer.item_id);
  await notifyOfferEvent({
    recipientId: offer.buyer_id, role: "buyer", eventType: "buyer.offer_rejected",
    offer, itemTitle: title, extra: { reason: "item_unavailable" },
  });
  await notifyOfferEvent({
    recipientId: offer.seller_id, role: "seller", eventType: "seller.offer_rejected",
    offer, itemTitle: title, extra: { reason: "item_unavailable" },
  });
}

export interface AcceptOfferResult {
  offer: OfferRow;
  orderId: string;
}

/** Recipient accepts a pending offer → accepted + order at the agreed
 *  price, payment window riding the order (spec §Order handoff). With
 *  `system` (auto-accept rule) the actor check is skipped and the accepted
 *  events carry the auto vocabulary. */
export async function acceptOffer(
  offerId: string,
  actorId: string,
  opts: { system?: boolean; shippingAddress?: ShippingAddress; stillAsSeen?: StillAsSeen } = {},
): Promise<AcceptOfferResult> {
  const db = await pool.connect();
  let accepted: OfferRow;
  let itemDead = false;
  try {
    await db.query("BEGIN");
    const offer = await lockPendingOffer(db, offerId);
    if (!opts.system && actorId !== sideAccount(offer, otherSide(offer.created_by))) {
      throw new OfferError("not_recipient", "Only the recipient of the offer can accept it.");
    }
    await opts.stillAsSeen?.(db, offer);
    // Repair-time item re-check (THI-5014): never accept against a listing
    // that can no longer produce an order — terminal `rejected` instead of
    // an accept that is doomed to compensate against a dead listing.
    const item = await db.query<{ status: string }>("SELECT status FROM items WHERE id = $1", [offer.item_id]);
    itemDead = item.rows[0]?.status !== "active";
    const target = itemDead ? "rejected" : "accepted";
    const cas = await db.query<OfferRow>(
      `UPDATE item_offers SET status = $2, decided_at = now()
       WHERE id = $1 AND status = 'pending' RETURNING *`,
      [offerId, target],
    );
    await db.query("COMMIT");
    accepted = cas.rows[0];
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
  if (itemDead) {
    await notifyItemUnavailable(accepted);
    throw new OfferError("item_unavailable", "This listing is no longer available.");
  }
  const { offer, order } = await completeAcceptance(accepted, {
    system: opts.system,
    shippingAddress: opts.shippingAddress,
  });
  return { offer, orderId: order.id };
}

/** Recipient rejects a pending offer. The offer's AUTHOR is notified (the
 *  rejecting party performed the action and needs no echo). */
export async function rejectOffer(
  offerId: string,
  actorId: string,
  opts: { stillAsSeen?: StillAsSeen } = {},
): Promise<OfferRow> {
  const db = await pool.connect();
  let decided: OfferRow;
  try {
    await db.query("BEGIN");
    const offer = await lockPendingOffer(db, offerId);
    if (actorId !== sideAccount(offer, otherSide(offer.created_by))) {
      throw new OfferError("not_recipient", "Only the recipient of the offer can reject it.");
    }
    await opts.stillAsSeen?.(db, offer);
    const cas = await db.query<OfferRow>(
      `UPDATE item_offers SET status = 'rejected', decided_at = now()
       WHERE id = $1 AND status = 'pending' RETURNING *`,
      [offerId],
    );
    await db.query("COMMIT");
    decided = cas.rows[0];
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
  await notifyOfferEvent({
    recipientId: sideAccount(decided, decided.created_by),
    role: decided.created_by,
    eventType: `${decided.created_by}.offer_rejected`,
    offer: decided,
    itemTitle: await itemTitle(decided.item_id),
  });
  return decided;
}

/** Author withdraws a pending offer. The recipient is notified. */
export async function cancelOffer(
  offerId: string,
  actorId: string,
  opts: { stillAsSeen?: StillAsSeen } = {},
): Promise<OfferRow> {
  const db = await pool.connect();
  let cancelled: OfferRow;
  try {
    await db.query("BEGIN");
    const offer = await lockPendingOffer(db, offerId);
    if (actorId !== sideAccount(offer, offer.created_by)) {
      throw new OfferError("not_recipient", "Only the offer's author can withdraw it.");
    }
    await opts.stillAsSeen?.(db, offer);
    const cas = await db.query<OfferRow>(
      `UPDATE item_offers SET status = 'cancelled', decided_at = now()
       WHERE id = $1 AND status = 'pending' RETURNING *`,
      [offerId],
    );
    await db.query("COMMIT");
    cancelled = cas.rows[0];
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
  const recipient: Side = otherSide(cancelled.created_by);
  await notifyOfferEvent({
    recipientId: sideAccount(cancelled, recipient),
    role: recipient,
    eventType: `${recipient}.offer_cancelled`,
    offer: cancelled,
    itemTitle: await itemTitle(cancelled.item_id),
  });
  return cancelled;
}

export interface CounterOfferResult {
  counter: OfferRow;
  /** True when the buyer's counter tripped the floor rule on arrival: the
   *  counter row is terminal `rejected` (reason "floor" in the buyer's
   *  notification), the parent offer stays pending, no price is disclosed. */
  autoRejected: boolean;
  /** True when the buyer's counter met the auto-accept rule: accepted
   *  instantly, order created (24h window). */
  autoAccepted?: boolean;
  orderId?: string;
}

/** Takes the pair's lock, then one place under both caps (decided params): 5 offers per buyer and
 *  listing, whoever made them, and 10 a day for the account that makes this one. The lock comes
 *  first so racing moves cannot all pass at cap - 1 (THI-5014 advisory; createOffer's discipline). */
async function claimOfferSlot(
  db: PoolClient,
  pair: Pick<OfferRow, "item_id" | "buyer_id">,
  actorId: string,
): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))", [
    pair.item_id,
    pair.buyer_id,
  ]);
  const made = await db.query<{ n: number }>(
    "SELECT COUNT(*)::int AS n FROM item_offers WHERE item_id = $1 AND buyer_id = $2",
    [pair.item_id, pair.buyer_id],
  );
  if (made.rows[0].n >= MAX_OFFERS_PER_LISTING) {
    throw new OfferError(
      "offer_limit_listing",
      `Offer limit reached for this listing (${MAX_OFFERS_PER_LISTING} per buyer).`,
    );
  }
  const quota = await db.query<{ offers: number }>(
    `INSERT INTO offer_buyer_quota (buyer_id, day, offers)
     VALUES ($1, CURRENT_DATE, 1)
     ON CONFLICT (buyer_id, day) DO UPDATE SET offers = offer_buyer_quota.offers + 1
     WHERE offer_buyer_quota.offers < $2
     RETURNING offers`,
    [actorId, MAX_OFFERS_PER_BUYER_PER_DAY],
  );
  if (!quota.rows[0]) {
    throw new OfferError(
      "offer_limit_daily",
      `Daily offer limit reached (${MAX_OFFERS_PER_BUYER_PER_DAY} per day). Try again tomorrow.`,
    );
  }
}

/** Shared counter INSERT: 72h clock, parent chain, chain currency. The
 *  parent's pending CAS must run BEFORE this insert — the one-pending
 *  partial unique index sees at most one pending row at any statement. */
async function insertCounter(
  db: PoolClient,
  parent: Pick<OfferRow, "item_id" | "seller_id" | "buyer_id" | "currency"> & { id: string | null },
  createdBy: Side,
  amountCents: number,
  status: "pending" | "rejected",
): Promise<OfferRow> {
  const inserted = await db.query<OfferRow>(
    `INSERT INTO item_offers (item_id, seller_id, buyer_id, created_by, amount_cents, currency,
       status, parent_offer_id, expires_at, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + ($9 || ' hours')::interval, $10)
     RETURNING *`,
    [
      parent.item_id, parent.seller_id, parent.buyer_id, createdBy,
      amountCents, parent.currency, status, parent.id, String(OFFER_PENDING_HOURS),
      status === "pending" ? null : new Date(),
    ],
  );
  return inserted.rows[0];
}

/** Recipient counters a pending offer: the parent retires pending →
 *  countered and a NEW pending row (author = counter's side) is born in the
 *  same transaction. Caps count the new row (5 per listing incl. counters;
 *  10/day platform-wide). Buyer counters re-run the system rules; seller
 *  counters are free-priced. */
export async function counterOffer(
  offerId: string,
  actorId: string,
  amountCents: number,
  opts: { shippingAddress?: ShippingAddress; stillAsSeen?: StillAsSeen } = {},
): Promise<CounterOfferResult> {
  // Same bounds as createOffer — a counter is a money move like any other
  // (THI-5014: the ceiling must land before the INTEGER column sees it).
  if (!Number.isInteger(amountCents) || amountCents < 0 || amountCents > MAX_MONEY_CENTS) {
    throw new OfferError("bad_amount", "Counter amount must be a non-negative integer amount of cents.");
  }
  const db = await pool.connect();
  let counter: OfferRow;
  let floorRejected = false;
  let autoAccept = false;
  try {
    await db.query("BEGIN");
    const parent = await lockPendingOffer(db, offerId);
    const recipient: Side = otherSide(parent.created_by);
    if (actorId !== sideAccount(parent, recipient)) {
      throw new OfferError("not_recipient", "Only the recipient of the offer can counter it.");
    }
    const item = await db.query<{
      price_cents: number; currency: string; status: string;
    }>("SELECT price_cents, currency, status FROM items WHERE id = $1", [parent.item_id]);
    const item_row = item.rows[0];
    if (!item_row || item_row.status !== "active") {
      // Refusal without state change: the pending parent still expires
      // naturally (sweep) — no new row is born against a dead listing.
      throw new OfferError("item_unavailable", "This listing is no longer open to offers.");
    }

    await opts.stillAsSeen?.(db, parent);
    await claimOfferSlot(db, parent, actorId);

    if (recipient === "buyer") {
      // Buyer counter: system rules re-apply (min-offer, floor, auto-accept).
      const minCents = Math.max(1, Math.floor(item_row.price_cents * MIN_OFFER_RATIO));
      if (amountCents < minCents) {
        throw new OfferError(
          "offer_too_low",
          `Offers must be at least 50% of the listed price (${minCents} cents).`,
        );
      }
      const rules = await db.query<{
        offer_floor_cents: number | null; offer_auto_accept_cents: number | null; offer_rules_currency: string;
      }>("SELECT offer_floor_cents, offer_auto_accept_cents, offer_rules_currency FROM sellers WHERE id = $1", [
        parent.seller_id,
      ]);
      const cfg = rules.rows[0];
      const rulesCurrency = cfg?.offer_rules_currency === parent.currency;
      if (rulesCurrency && cfg?.offer_floor_cents != null && amountCents < cfg.offer_floor_cents) {
        // Floor auto-reject on arrival: the counter is born terminal, the
        // parent stays pending; the exact floor stays private (reason only).
        counter = await insertCounter(db, parent, "buyer", amountCents, "rejected");
        await db.query("COMMIT");
        floorRejected = true;
      } else {
        await db.query(
          `UPDATE item_offers SET status = 'countered', decided_at = now()
           WHERE id = $1 AND status = 'pending'`,
          [parent.id],
        );
        counter = await insertCounter(db, parent, recipient, amountCents, "pending");
        await db.query("COMMIT");
        autoAccept = rulesCurrency && cfg?.offer_auto_accept_cents != null && amountCents >= cfg.offer_auto_accept_cents;
      }
    } else {
      // Seller counter: free-priced (decided params) — same retire+insert.
      await db.query(
        `UPDATE item_offers SET status = 'countered', decided_at = now()
         WHERE id = $1 AND status = 'pending'`,
        [parent.id],
      );
      counter = await insertCounter(db, parent, recipient, amountCents, "pending");
      await db.query("COMMIT");
    }
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    // Defensive: with the parent retired first the one-pending index should
    // never fire (the advisory lock serializes the chain) — map it anyway.
    if ((err as { code?: string } | null)?.code === "23505") {
      throw new OfferError("offer_limit_open", "You already have an open offer on this listing.");
    }
    throw err;
  } finally {
    db.release();
  }

  if (floorRejected) {
    await notifyOfferEvent({
      recipientId: counter.buyer_id, role: "buyer", eventType: "buyer.offer_rejected",
      offer: counter, itemTitle: await itemTitle(counter.item_id), extra: { reason: "floor" },
    });
    return { counter, autoRejected: true };
  }
  if (autoAccept) {
    // Same swallow-as-stands contract as createOffer's auto-accept: if the
    // order handoff fails, completeAcceptance compensates (pending or
    // terminal) and the counter still exists — report it as placed, and
    // degrade gracefully (recipient notified offer_countered) so it never
    // sits in silence.
    try {
      const { offer: accepted, order } = await completeAcceptance(counter, {
        system: true,
        shippingAddress: opts.shippingAddress,
      });
      return { counter: accepted, autoRejected: false, autoAccepted: true, orderId: order.id };
    } catch {
      const reread = await pool.query<OfferRow>("SELECT * FROM item_offers WHERE id = $1", [counter.id]);
      const row = reread.rows[0] ?? counter;
      const recipient: Side = otherSide(row.created_by);
      await notifyOfferEvent({
        recipientId: sideAccount(row, recipient),
        role: recipient,
        eventType: `${recipient}.offer_countered`,
        offer: row,
        itemTitle: await itemTitle(row.item_id),
      });
      return { counter: row, autoRejected: false };
    }
  }
  const recipient: Side = otherSide(counter.created_by);
  await notifyOfferEvent({
    recipientId: sideAccount(counter, recipient),
    role: recipient,
    eventType: `${recipient}.offer_countered`,
    offer: counter,
    itemTitle: await itemTitle(counter.item_id),
  });
  return { counter, autoRejected: false };
}

/** The seller names a price in a chat they already have with a buyer, with nothing on the table:
 *  the last offer was declined, withdrawn or expired, or the buyer only asked something. It opens
 *  a new chain. An offer still pending is answered with `counterOffer` instead. The caller has
 *  established that the chat exists; a seller never offers to someone who did not write first. */
export async function offerFromSeller(p: {
  itemId: string;
  buyerId: string;
  sellerId: string;
  amountCents: number;
  stillAsSeen?: StillAsSeen;
}): Promise<OfferRow> {
  if (!Number.isInteger(p.amountCents) || p.amountCents < 1) {
    throw new OfferError("bad_amount", "Offer amount must be a positive integer amount of cents.");
  }
  const db = await pool.connect();
  let offer: OfferRow;
  let title: string;
  try {
    await db.query("BEGIN");
    const { rows } = await db.query<{
      seller_id: string; title: string; price_cents: number; currency: string; status: string;
    }>("SELECT seller_id, title, price_cents, currency, status FROM items WHERE id = $1", [p.itemId]);
    const item = rows[0];
    if (!item) throw new OfferError("not_found", "Item not found.");
    if (item.seller_id !== p.sellerId) {
      throw new OfferError("not_recipient", "Only the seller of the item can make this offer.");
    }
    if (item.status !== "active") {
      throw new OfferError("item_unavailable", "This listing is no longer open to offers.");
    }
    // The buyer can order at the listed price already, so an offer above it can only be a mistake.
    if (p.amountCents > item.price_cents) {
      throw new OfferError("bad_amount", "The offer cannot be above the listed price.");
    }
    await p.stillAsSeen?.(db, { item_id: p.itemId, buyer_id: p.buyerId });
    await claimOfferSlot(db, { item_id: p.itemId, buyer_id: p.buyerId }, p.sellerId);
    offer = await insertCounter(
      db,
      { id: null, item_id: p.itemId, seller_id: p.sellerId, buyer_id: p.buyerId, currency: item.currency },
      "seller",
      p.amountCents,
      "pending",
    );
    title = item.title;
    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    // item_offers_one_pending_per_pair: there is an offer on the table, to be answered first.
    if ((err as { code?: string } | null)?.code === "23505") {
      throw new OfferError("offer_limit_open", "There is already an open offer in this chat.");
    }
    throw err;
  } finally {
    db.release();
  }
  await notifyOfferEvent({
    recipientId: offer.buyer_id, role: "buyer", eventType: "buyer.offer_received",
    offer, itemTitle: title,
  });
  return offer;
}
