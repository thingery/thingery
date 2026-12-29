// The buyer↔seller chat that starts with a price offer (docs/specs/offer-chats.md).
//
// One chat per (item, buyer). It exists once that buyer has made an offer on
// the item — never before, so nobody can be messaged out of the blue — and is
// addressed by the id of any offer in it (the first one is the canonical id).
// A missing chat and another party's chat are the same `not_found`.
//
// When the pair gets an order, the order's own thread (src/order-messages.ts)
// takes over: sends here are refused and the order page reads this chat as the
// earlier part of the conversation.
//
// Contact details are masked on every read until that order exists. The stored
// body is what the sender wrote; no payload carries it before then.

import type { PoolClient } from "pg";
import { maskContactInfo } from "./contact-scrub.js";
import { pool } from "./db.js";
import { partyDisplayName } from "./display-names.js";
import type { OfferRow } from "./offers.js";
import { MAX_MESSAGE_BODY_CHARS, orderMessageLimiter } from "./order-messages.js";
import type { RateLimiter } from "./rate-limit.js";
import { logSecurityEvent } from "./security-events.js";

/** Per chat per sender, the same bound an order's thread has. */
export const MESSAGES_PER_OFFER_CHAT_PER_SENDER = 30;
const PREVIEW_CHARS = 120;

export type OfferChatErrorCode = "not_found" | "forbidden" | "rate_limited" | "validation";

export class OfferChatError extends Error {
  constructor(readonly code: OfferChatErrorCode, message: string) {
    super(message);
    this.name = "OfferChatError";
  }
}

const NOT_FOUND = () => new OfferChatError("not_found", "Chat not found.");

type Party = "buyer" | "seller";

export interface OfferChatMessage {
  id: string;
  sender_role: Party;
  body: string;
  created_at: Date;
}

export interface OfferChatSummary {
  /** The chat's first offer. */
  id: string;
  item_id: string;
  item_title: string;
  item_price_cents: number;
  item_condition: string | null;
  item_image: string | null;
  currency: string;
  role: Party;
  counterpart_name: string;
  latest_offer: Pick<OfferRow, "id" | "amount_cents" | "status" | "created_by" | "expires_at" | "created_at">;
  last_message: { preview: string; sender_role: Party; created_at: Date } | null;
  last_activity_at: Date;
  unread: number;
  /** The order that took this conversation over, if there is one. */
  order_id: string | null;
  can_send: boolean;
}

export interface OfferChat {
  chat: OfferChatSummary;
  offers: OfferRow[];
  messages: OfferChatMessage[];
}

interface ChatRow {
  id: string;
  item_id: string;
  buyer_id: string;
  item_title: string;
  item_price_cents: number;
  item_condition: string | null;
  item_status: string;
  item_image: string | null;
  currency: string;
  buyer_name: string;
  buyer_email: string | null;
  seller_name: string;
  seller_email: string | null;
  offer_id: string;
  offer_amount_cents: number;
  offer_status: OfferRow["status"];
  offer_created_by: Party;
  offer_expires_at: Date;
  offer_created_at: Date;
  message_body: string | null;
  message_sender_role: Party | null;
  message_created_at: Date | null;
  last_activity_at: Date;
  unread: number;
  order_id: string | null;
}

/**
 * The viewer's chats. `$1` is the viewer; `scope` narrows the pairs. Unread is what the other
 * party did after the viewer's marker: a message, an offer, or an answer to the viewer's offer.
 * An order takes the chat over only when it is newer than the last offer: after an unpaid order
 * falls through, a new offer opens the chat again.
 */
const chatsSql = (scope: string) => `
  WITH pairs AS (
    SELECT DISTINCT o.item_id, o.buyer_id
      FROM item_offers o
     WHERE (o.buyer_id = $1 OR o.seller_id = $1) ${scope}
  )
  SELECT first.id, p.item_id, p.buyer_id,
         i.title AS item_title, i.price_cents AS item_price_cents, i.condition AS item_condition,
         i.status AS item_status, i.images[1] AS item_image, latest.currency,
         b.display_name AS buyer_name, b.email AS buyer_email,
         s.display_name AS seller_name, s.email AS seller_email,
         latest.id AS offer_id, latest.amount_cents AS offer_amount_cents,
         latest.status AS offer_status, latest.created_by AS offer_created_by,
         latest.expires_at AS offer_expires_at, latest.created_at AS offer_created_at,
         newest.body AS message_body, newest.sender_role AS message_sender_role,
         newest.created_at AS message_created_at,
         GREATEST(latest.created_at, latest.decided_at, newest.created_at) AS last_activity_at,
         (SELECT COUNT(*) FROM offer_messages m
           WHERE m.item_id = p.item_id AND m.buyer_id = p.buyer_id
             AND m.sender_id <> $1 AND m.created_at > seen.at)::int
         + (SELECT COUNT(*) FROM item_offers o
             WHERE o.item_id = p.item_id AND o.buyer_id = p.buyer_id
               AND CASE WHEN (o.created_by = 'buyer') = (p.buyer_id = $1)
                        THEN o.status IN ('accepted', 'rejected') AND o.decided_at > seen.at
                        ELSE o.created_at > seen.at END)::int AS unread,
         ord.id AS order_id
    FROM pairs p
    JOIN items i ON i.id = p.item_id
    JOIN LATERAL (SELECT o.id FROM item_offers o
                   WHERE o.item_id = p.item_id AND o.buyer_id = p.buyer_id
                   ORDER BY o.created_at, o.id LIMIT 1) first ON TRUE
    JOIN LATERAL (SELECT o.* FROM item_offers o
                   WHERE o.item_id = p.item_id AND o.buyer_id = p.buyer_id
                   ORDER BY o.created_at DESC, o.id DESC LIMIT 1) latest ON TRUE
    JOIN sellers b ON b.id = p.buyer_id
    JOIN sellers s ON s.id = latest.seller_id
    LEFT JOIN LATERAL (SELECT m.body, m.sender_role, m.created_at FROM offer_messages m
                        WHERE m.item_id = p.item_id AND m.buyer_id = p.buyer_id
                        ORDER BY m.created_at DESC, m.id DESC LIMIT 1) newest ON TRUE
    LEFT JOIN LATERAL (SELECT ord.id FROM orders ord
                        WHERE ord.item_id = p.item_id AND ord.buyer_id = p.buyer_id
                          AND ord.created_at >= latest.created_at
                        ORDER BY ord.created_at DESC LIMIT 1) ord ON TRUE
    CROSS JOIN LATERAL (SELECT COALESCE(
        (SELECT r.last_read_at FROM offer_chat_reads r
          WHERE r.item_id = p.item_id AND r.buyer_id = p.buyer_id AND r.reader_account_id = $1),
        '-infinity'::timestamptz) AS at) seen`;

function toSummary(row: ChatRow, viewerId: string): OfferChatSummary {
  const role: Party = row.buyer_id === viewerId ? "buyer" : "seller";
  const text = row.message_body === null ? null : visibleBody(row.message_body, row.order_id !== null);
  return {
    id: row.id,
    item_id: row.item_id,
    item_title: row.item_title,
    item_price_cents: row.item_price_cents,
    item_condition: row.item_condition,
    item_image: row.item_image,
    currency: row.currency,
    role,
    counterpart_name:
      role === "buyer"
        ? partyDisplayName(row.seller_name, row.seller_email)
        : partyDisplayName(row.buyer_name, row.buyer_email),
    latest_offer: {
      id: row.offer_id,
      amount_cents: row.offer_amount_cents,
      status: row.offer_status,
      created_by: row.offer_created_by,
      expires_at: row.offer_expires_at,
      created_at: row.offer_created_at,
    },
    last_message:
      text !== null && row.message_sender_role && row.message_created_at
        ? {
            preview: Array.from(text).slice(0, PREVIEW_CHARS).join(""),
            sender_role: row.message_sender_role,
            created_at: row.message_created_at,
          }
        : null,
    last_activity_at: row.last_activity_at,
    unread: row.unread,
    order_id: row.order_id,
    can_send: row.order_id === null && row.item_status === "active",
  };
}

/** Masked before it is cut, so a cut can never leave half a phone number showing. */
function visibleBody(body: string, hasOrder: boolean): string {
  return hasOrder ? body : maskContactInfo(body);
}

/** The viewer's chats, latest activity first. */
export async function listOfferChats(viewerId: string, limit: number): Promise<OfferChatSummary[]> {
  const { rows } = await pool.query<ChatRow>(
    `SELECT * FROM (${chatsSql("")}) chats ORDER BY last_activity_at DESC, id LIMIT $2`,
    [viewerId, limit],
  );
  return rows.map((row) => toSummary(row, viewerId));
}

type Pair = { item_id: string; buyer_id: string };

/** The pair behind an offer id, only for its two parties. */
async function pairOfOffer(db: PoolClient, offerId: string, viewerId: string): Promise<Pair> {
  const { rows } = await db.query<Pair>(
    "SELECT item_id, buyer_id FROM item_offers WHERE id = $1 AND (buyer_id = $2 OR seller_id = $2)",
    [offerId, viewerId],
  );
  if (!rows[0]) throw NOT_FOUND();
  return rows[0];
}

/** One chat by any of its offers. Reading it moves the viewer's marker unless `markRead` is false. */
export async function readOfferChat(p: {
  offerId: string;
  viewerId: string;
  markRead?: boolean;
}): Promise<OfferChat> {
  return readPair(p.viewerId, p.markRead ?? true, null, (db) => pairOfOffer(db, p.offerId, p.viewerId));
}

/** What was said before an order: the same pair's chat, up to the moment the order was made. */
export async function readOfferChatOfOrder(p: {
  orderId: string;
  viewerId: string;
}): Promise<OfferChat> {
  return readPair(p.viewerId, true, p.orderId, async (db) => {
    const { rows } = await db.query<Pair>(
      "SELECT item_id, buyer_id FROM orders WHERE id = $1 AND (buyer_id = $2 OR seller_id = $2)",
      [p.orderId, p.viewerId],
    );
    if (!rows[0]) throw NOT_FOUND();
    return rows[0];
  });
}

async function readPair(
  viewerId: string,
  markRead: boolean,
  orderId: string | null,
  findPair: (db: PoolClient) => Promise<Pair>,
): Promise<OfferChat> {
  const db = await pool.connect();
  try {
    // One snapshot, so the marker covers exactly what this answer shows.
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const pair = await findPair(db);
    const key = [pair.item_id, pair.buyer_id];
    const summary = await db.query<ChatRow>(
      chatsSql("AND o.item_id = $2 AND o.buyer_id = $3"),
      [viewerId, ...key],
    );
    if (!summary.rows[0]) throw NOT_FOUND();
    const before = "($3::uuid IS NULL OR created_at <= (SELECT created_at FROM orders WHERE id = $3))";
    const offers = await db.query<OfferRow>(
      `SELECT * FROM item_offers WHERE item_id = $1 AND buyer_id = $2 AND ${before} ORDER BY created_at, id`,
      [...key, orderId],
    );
    const messages = await db.query<OfferChatMessage>(
      `SELECT id, sender_role, body, created_at FROM offer_messages
        WHERE item_id = $1 AND buyer_id = $2 AND ${before} ORDER BY created_at, id`,
      [...key, orderId],
    );
    if (offers.rows.length === 0) throw NOT_FOUND();
    // As text: a JS date would drop the microseconds and leave the newest row unread for good.
    const seen = await db.query<{ at: string }>(
      `SELECT GREATEST(
         (SELECT MAX(GREATEST(created_at, decided_at)) FROM item_offers WHERE item_id = $1 AND buyer_id = $2),
         (SELECT MAX(created_at) FROM offer_messages WHERE item_id = $1 AND buyer_id = $2))::text AS at`,
      key,
    );
    await db.query("COMMIT");
    if (markRead) {
      await db.query(
        `INSERT INTO offer_chat_reads (item_id, buyer_id, reader_account_id, last_read_at)
         VALUES ($1, $2, $3, $4::timestamptz)
         ON CONFLICT (item_id, buyer_id, reader_account_id) DO UPDATE
           SET last_read_at = GREATEST(offer_chat_reads.last_read_at, EXCLUDED.last_read_at)`,
        [...key, viewerId, seen.rows[0].at],
      );
    }
    const chat = toSummary(summary.rows[0], viewerId);
    const hasOrder = orderId !== null || chat.order_id !== null;
    return {
      chat: markRead ? { ...chat, unread: 0 } : chat,
      offers: offers.rows,
      messages: messages.rows.map((m) => ({ ...m, body: visibleBody(m.body, hasOrder) })),
    };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
}

export async function sendOfferMessage(
  input: { offerId: string; senderId: string; body: string },
  limiter: RateLimiter = orderMessageLimiter,
): Promise<OfferChatMessage> {
  if (input.body.trim().length === 0 || input.body.length > MAX_MESSAGE_BODY_CHARS) {
    throw new OfferChatError("validation", `A message must be 1–${MAX_MESSAGE_BODY_CHARS} characters, not only whitespace.`);
  }
  // The same hourly allowance as order messages: one account, one budget.
  if (!limiter.allow(`ordermsg:acct:${input.senderId}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/offer-chats" }, { sellerId: input.senderId });
    throw new OfferChatError("rate_limited", "Too many messages sent in the last hour. Try again later.");
  }
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const pair = await pairOfOffer(db, input.offerId, input.senderId);
    const key = [pair.item_id, pair.buyer_id];
    // The pair's own lock (createOffer takes it too) makes count-then-insert atomic.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))", key);
    const summary = await db.query<ChatRow>(
      chatsSql("AND o.item_id = $2 AND o.buyer_id = $3"),
      [input.senderId, ...key],
    );
    if (!summary.rows[0] || !toSummary(summary.rows[0], input.senderId).can_send) {
      throw new OfferChatError(
        "forbidden",
        summary.rows[0]?.order_id
          ? "This chat continues in the order's messages."
          : "This listing is no longer available, so its chat is read-only.",
      );
    }
    const sent = await db.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM offer_messages WHERE item_id = $1 AND buyer_id = $2 AND sender_id = $3",
      [...key, input.senderId],
    );
    if (sent.rows[0].n >= MESSAGES_PER_OFFER_CHAT_PER_SENDER) {
      throw new OfferChatError(
        "rate_limited",
        `Message limit for this chat reached (${MESSAGES_PER_OFFER_CHAT_PER_SENDER} per party).`,
      );
    }
    const { rows } = await db.query<OfferChatMessage>(
      // clock_timestamp: now() is when the transaction began, which can be before a rival's
      // committed message while this one waited for the lock.
      `INSERT INTO offer_messages (item_id, buyer_id, sender_id, sender_role, body, created_at)
       VALUES ($1, $2, $3, $4, $5, clock_timestamp())
       RETURNING id, sender_role, body, created_at`,
      [...key, input.senderId, pair.buyer_id === input.senderId ? "buyer" : "seller", input.body],
    );
    await db.query("COMMIT");
    return { ...rows[0], body: visibleBody(rows[0].body, false) };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
}
