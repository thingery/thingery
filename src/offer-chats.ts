// The buyer↔seller chat about one item, before any order (docs/specs/offer-chats.md).
//
// One chat per (item, buyer). The buyer starts it, with an offer or a message
// about an item on sale; a seller can only answer. It is addressed by the id of
// any offer or message in it (the first one is the canonical id). A missing chat
// and another party's chat are the same `not_found`.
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
import { offerFromSeller } from "./offers-lifecycle.js";
import type { OfferRow, StillAsSeen } from "./offers.js";
import { MAX_MESSAGE_BODY_CHARS, orderMessageLimiter } from "./order-messages.js";
import { planAccountNotification } from "./notify/items.js";
import type { RateLimiter } from "./rate-limit.js";
import { logSecurityEvent } from "./security-events.js";

/** Per chat per sender, the same bound an order's thread has. */
export const MESSAGES_PER_OFFER_CHAT_PER_SENDER = 30;
/** Chats one buyer can start with a message per day; offers have their own daily cap. */
export const MAX_NEW_CHATS_PER_BUYER_PER_DAY = 10;
/** A message read within this time sends no email, so a live conversation sends none. */
export const MESSAGE_EMAIL_DELAY_MINUTES = 5;
const PREVIEW_CHARS = 120;

export type OfferChatErrorCode = "not_found" | "forbidden" | "rate_limited" | "validation" | "changed";

export class OfferChatError extends Error {
  constructor(readonly code: OfferChatErrorCode, message: string) {
    super(message);
    this.name = "OfferChatError";
  }
}

const NOT_FOUND = () => new OfferChatError("not_found", "Chat not found.");
const OWN_LISTING = () => new OfferChatError("forbidden", "This is your own listing.");
const NOT_FOR_SALE = () => new OfferChatError("forbidden", "This listing is no longer available.");

type Party = "buyer" | "seller";

export interface OfferChatMessage {
  id: string;
  sender_role: Party;
  body: string;
  created_at: Date;
}

export interface OfferChatSummary {
  /** The chat's first offer or message, whichever came first. */
  id: string;
  item_id: string;
  item_title: string;
  item_price_cents: number;
  item_condition: string | null;
  item_image: string | null;
  currency: string;
  role: Party;
  counterpart_name: string;
  latest_offer: Pick<OfferRow, "id" | "amount_cents" | "status" | "created_by" | "expires_at" | "created_at"> | null;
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
  offer_id: string | null;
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
 * An order takes the chat over only when it is newer than the last offer (or, without offers, than
 * the first message): after an unpaid order falls through, a new offer opens the chat again.
 */
const chatsSql = (scope: string) => `
  WITH pairs AS (
    SELECT DISTINCT o.item_id, o.buyer_id
      FROM item_offers o
     WHERE (o.buyer_id = $1 OR o.seller_id = $1) ${scope}
    UNION
    SELECT o.item_id, o.buyer_id
      FROM offer_messages o JOIN items own ON own.id = o.item_id
     WHERE (o.buyer_id = $1 OR own.seller_id = $1) ${scope}
  )
  SELECT first.id, p.item_id, p.buyer_id,
         i.title AS item_title, i.price_cents AS item_price_cents, i.condition AS item_condition,
         i.status AS item_status, i.images[1] AS item_image,
         COALESCE(latest.currency, i.currency) AS currency,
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
    JOIN LATERAL (SELECT part.id, part.created_at FROM (
                     SELECT o.id, o.created_at FROM item_offers o
                      WHERE o.item_id = p.item_id AND o.buyer_id = p.buyer_id
                     UNION ALL
                     SELECT m.id, m.created_at FROM offer_messages m
                      WHERE m.item_id = p.item_id AND m.buyer_id = p.buyer_id) part
                   ORDER BY part.created_at, part.id LIMIT 1) first ON TRUE
    LEFT JOIN LATERAL (SELECT o.* FROM item_offers o
                   WHERE o.item_id = p.item_id AND o.buyer_id = p.buyer_id
                   ORDER BY o.created_at DESC, o.id DESC LIMIT 1) latest ON TRUE
    JOIN sellers b ON b.id = p.buyer_id
    JOIN sellers s ON s.id = COALESCE(latest.seller_id, i.seller_id)
    LEFT JOIN LATERAL (SELECT m.body, m.sender_role, m.created_at FROM offer_messages m
                        WHERE m.item_id = p.item_id AND m.buyer_id = p.buyer_id
                        ORDER BY m.created_at DESC, m.id DESC LIMIT 1) newest ON TRUE
    LEFT JOIN LATERAL (SELECT ord.id FROM orders ord
                        WHERE ord.item_id = p.item_id AND ord.buyer_id = p.buyer_id
                          AND ord.created_at >= COALESCE(latest.created_at, first.created_at)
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
    latest_offer:
      row.offer_id === null
        ? null
        : {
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

/** The viewer's chats, latest activity first; with `itemId`, only those about that item. */
export async function listOfferChats(
  viewerId: string,
  limit: number,
  itemId: string | null = null,
): Promise<OfferChatSummary[]> {
  const { rows } = await pool.query<ChatRow>(
    `SELECT * FROM (${chatsSql("AND ($3::uuid IS NULL OR o.item_id = $3)")}) chats
      ORDER BY last_activity_at DESC, id LIMIT $2`,
    [viewerId, limit, itemId],
  );
  return rows.map((row) => toSummary(row, viewerId));
}

type Pair = { item_id: string; buyer_id: string };

/** The pair behind the id of an offer or a message, only for its two parties. */
async function pairOfChat(db: PoolClient, chatId: string, viewerId: string): Promise<Pair> {
  const { rows } = await db.query<Pair>(
    `SELECT item_id, buyer_id FROM item_offers WHERE id = $1 AND (buyer_id = $2 OR seller_id = $2)
     UNION ALL
     SELECT m.item_id, m.buyer_id FROM offer_messages m JOIN items i ON i.id = m.item_id
      WHERE m.id = $1 AND (m.buyer_id = $2 OR i.seller_id = $2)`,
    [chatId, viewerId],
  );
  if (!rows[0]) throw NOT_FOUND();
  return rows[0];
}

/** One chat by any of its offers or messages. Reading it moves the viewer's marker unless `markRead` is false. */
export async function readOfferChat(p: {
  offerId: string;
  viewerId: string;
  markRead?: boolean;
}): Promise<OfferChat> {
  return readPair(p.viewerId, p.markRead ?? true, null, (db) => pairOfChat(db, p.offerId, p.viewerId));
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
    if (offers.rows.length === 0 && messages.rows.length === 0) throw NOT_FOUND();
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
      // The chat is open in front of them, so its message notices have done their job, and an email
      // still waiting is not needed. One being sent right now is locked: skipped, not waited for.
      await db.query(
        `WITH seen AS (
           UPDATE notifications SET read_at = now()
            WHERE recipient_id = $1 AND read_at IS NULL AND event_type LIKE '%.message_received'
              AND payload->>'chat_id' = $2
           RETURNING id
         )
         UPDATE email_outbox SET status = 'skipped', last_error = 'skipped:read'
          WHERE id IN (SELECT e.id FROM email_outbox e JOIN seen ON seen.id = e.notification_id
                        WHERE e.status = 'pending' FOR UPDATE OF e SKIP LOCKED)`,
        [viewerId, summary.rows[0].id],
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

/** Checked before any I/O; the hourly allowance is the one order messages use: one account, one budget. */
function admitMessage(senderId: string, body: string, limiter: RateLimiter): void {
  if (body.trim().length === 0 || body.length > MAX_MESSAGE_BODY_CHARS) {
    throw new OfferChatError("validation", `A message must be 1–${MAX_MESSAGE_BODY_CHARS} characters, not only whitespace.`);
  }
  if (!limiter.allow(`ordermsg:acct:${senderId}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/api/offer-chats" }, { sellerId: senderId });
    throw new OfferChatError("rate_limited", "Too many messages sent in the last hour. Try again later.");
  }
}

async function inTransaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const done = await work(db);
    await db.query("COMMIT");
    return done;
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
}

/** Takes the pair's own lock (createOffer takes it too), then reads the chat: null before it exists. */
async function lockChat(db: PoolClient, pair: Pair, viewerId: string): Promise<OfferChatSummary | null> {
  const key = [pair.item_id, pair.buyer_id];
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))", key);
  const { rows } = await db.query<ChatRow>(chatsSql("AND o.item_id = $2 AND o.buyer_id = $3"), [viewerId, ...key]);
  return rows[0] ? toSummary(rows[0], viewerId) : null;
}

/**
 * How the chat stood when the sender decided on this text: its `last_activity_at` in milliseconds,
 * or null for no chat. Given, the message goes only if nothing happened since, so it can't be sent
 * twice nor answer something the sender has not seen.
 */
type SeenChat = { lastActivityAt?: number | null };

function refuseIfChanged(chat: OfferChatSummary | null, { lastActivityAt }: SeenChat): void {
  if (lastActivityAt === undefined || (chat?.last_activity_at.getTime() ?? null) === lastActivityAt) return;
  throw new OfferChatError(
    "changed",
    "Something new happened in this chat, so this was not sent. Look at the chat before you answer.",
  );
}

/** The same check for an offer, to run inside its transaction once it holds the chat's lock. */
export function chatStillAsSeen(viewerId: string, lastActivityAt: number | null): StillAsSeen {
  return async (db, { item_id, buyer_id }) =>
    refuseIfChanged(await lockChat(db, { item_id, buyer_id }, viewerId), { lastActivityAt });
}

export async function sendOfferMessage(
  input: { offerId: string; senderId: string; body: string } & SeenChat,
  limiter: RateLimiter = orderMessageLimiter,
): Promise<OfferChatMessage> {
  admitMessage(input.senderId, input.body, limiter);
  return inTransaction(async (db) => {
    const pair = await pairOfChat(db, input.offerId, input.senderId);
    const chat = await lockChat(db, pair, input.senderId);
    if (!chat) throw NOT_FOUND();
    refuseIfChanged(chat, input);
    return addMessage(db, pair, chat, input);
  });
}

/** The seller offers a price in a chat they are part of, when no offer waits for an answer. */
export async function offerInChat(p: {
  chatId: string;
  sellerId: string;
  amountCents: number;
  stillAsSeen?: StillAsSeen;
}): Promise<OfferRow> {
  const pair = await inTransaction((db) => pairOfChat(db, p.chatId, p.sellerId));
  return offerFromSeller({
    itemId: pair.item_id,
    buyerId: pair.buyer_id,
    sellerId: p.sellerId,
    amountCents: p.amountCents,
    stillAsSeen: p.stillAsSeen,
  });
}

/**
 * A buyer writes about an item: the first message starts their chat with its seller, a later one
 * joins the chat they already have.
 */
export async function messageSeller(
  input: { itemId: string; buyerId: string; body: string } & SeenChat,
  limiter: RateLimiter = orderMessageLimiter,
): Promise<{ chat_id: string; message: OfferChatMessage }> {
  admitMessage(input.buyerId, input.body, limiter);
  return inTransaction(async (db) => {
    const { rows } = await db.query<{ seller_id: string; status: string }>(
      "SELECT seller_id, status FROM items WHERE id = $1",
      [input.itemId],
    );
    if (!rows[0]) throw new OfferChatError("not_found", "Item not found.");
    if (rows[0].seller_id === input.buyerId) throw OWN_LISTING();
    const pair = { item_id: input.itemId, buyer_id: input.buyerId };
    const chat = await lockChat(db, pair, input.buyerId);
    refuseIfChanged(chat, input);
    if (!chat) {
      if (rows[0].status !== "active") throw NOT_FOR_SALE();
      await countNewChat(db, input.buyerId);
    }
    const message = await addMessage(db, pair, chat, { senderId: input.buyerId, body: input.body });
    return { chat_id: chat?.id ?? message.id, message };
  });
}

/** The item a buyer has no chat about yet, and who would answer: only what its public page shows. */
export async function itemToAskAbout(
  itemId: string,
  buyerId: string,
): Promise<{
  to: string;
  item_id: string;
  item_title: string;
  item_image: string | null;
  price_cents: number;
  currency: string;
}> {
  const { rows } = await pool.query<{
    seller_id: string;
    status: string;
    title: string;
    image: string | null;
    price_cents: number;
    currency: string;
    display_name: string;
    email: string | null;
  }>(
    `SELECT i.seller_id, i.status, i.title, i.images[1] AS image, i.price_cents, i.currency,
            s.display_name, s.email
       FROM items i JOIN sellers s ON s.id = i.seller_id WHERE i.id = $1`,
    [itemId],
  );
  const item = rows[0];
  if (!item) throw new OfferChatError("not_found", "Item not found.");
  if (item.seller_id === buyerId) throw OWN_LISTING();
  if (item.status !== "active") throw NOT_FOR_SALE();
  return {
    to: partyDisplayName(item.display_name, item.email),
    item_id: itemId,
    item_title: item.title,
    item_image: item.image,
    price_cents: item.price_cents,
    currency: item.currency,
  };
}

/** The daily cap on new chats, kept beside the daily cap on offers: one atomic conditional upsert. */
async function countNewChat(db: PoolClient, buyerId: string): Promise<void> {
  const { rows } = await db.query(
    `INSERT INTO offer_buyer_quota (buyer_id, day, chats)
     VALUES ($1, CURRENT_DATE, 1)
     ON CONFLICT (buyer_id, day) DO UPDATE SET chats = offer_buyer_quota.chats + 1
     WHERE offer_buyer_quota.chats < $2
     RETURNING chats`,
    [buyerId, MAX_NEW_CHATS_PER_BUYER_PER_DAY],
  );
  if (!rows[0]) {
    throw new OfferChatError(
      "rate_limited",
      `Daily limit of new chats reached (${MAX_NEW_CHATS_PER_BUYER_PER_DAY} per day). Try again tomorrow.`,
    );
  }
}

/** Adds a message under the pair's lock. `chat` is null for the one that starts it. */
async function addMessage(
  db: PoolClient,
  pair: Pair,
  chat: OfferChatSummary | null,
  input: { senderId: string; body: string },
): Promise<OfferChatMessage> {
  if (chat && !chat.can_send) {
    throw new OfferChatError(
      "forbidden",
      chat.order_id
        ? "This chat continues in the order's messages."
        : "This listing is no longer available, so its chat is read-only.",
    );
  }
  const key = [pair.item_id, pair.buyer_id];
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
  const senderRole: Party = pair.buyer_id === input.senderId ? "buyer" : "seller";
  const { rows } = await db.query<OfferChatMessage>(
    // clock_timestamp: now() is when the transaction began, which can be before a rival's
    // committed message while this one waited for the lock.
    `INSERT INTO offer_messages (item_id, buyer_id, sender_id, sender_role, body, created_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp())
     RETURNING id, sender_role, body, created_at`,
    [...key, input.senderId, senderRole, input.body],
  );
  await notifyMessage(db, pair, senderRole, { chatId: chat?.id ?? rows[0].id, messageId: rows[0].id });
  return { ...rows[0], body: visibleBody(rows[0].body, false) };
}

/**
 * Tells the other party, once per run of messages: while an earlier one still waits for them, they
 * already have a notice. What they wrote or opened themselves ends the run. The notice never
 * carries the message, which could hold contact details.
 */
async function notifyMessage(
  db: PoolClient,
  pair: Pair,
  senderRole: Party,
  ids: { chatId: string; messageId: string },
): Promise<void> {
  const { rows } = await db.query<{ id: string; email: string | null; title: string; waiting: boolean }>(
    `SELECT r.id, r.email, i.title,
            EXISTS (SELECT 1 FROM offer_messages m
                     WHERE m.item_id = $1 AND m.buyer_id = $2 AND m.sender_role = $3 AND m.id <> $4
                       AND m.created_at > GREATEST(
                         '-infinity'::timestamptz,
                         (SELECT last_read_at FROM offer_chat_reads
                           WHERE item_id = $1 AND buyer_id = $2 AND reader_account_id = r.id),
                         (SELECT MAX(created_at) FROM offer_messages
                           WHERE item_id = $1 AND buyer_id = $2 AND sender_role <> $3))) AS waiting
       FROM items i
       JOIN sellers r ON r.id = CASE WHEN $3 = 'buyer' THEN i.seller_id ELSE $2 END
      WHERE i.id = $1`,
    [pair.item_id, pair.buyer_id, senderRole, ids.messageId],
  );
  const recipient = rows[0];
  if (!recipient || recipient.waiting) return;
  const role: Party = senderRole === "buyer" ? "seller" : "buyer";
  await planAccountNotification({
    recipientId: recipient.id,
    toEmail: recipient.email,
    eventType: `${role}.message_received`,
    role,
    subject: `New message about ${recipient.title.slice(0, 80)} — Thingery`,
    dedupeKey: `${role}.message_received:${ids.messageId}`,
    payload: { chat_id: ids.chatId, item_id: pair.item_id, item_title: recipient.title },
    emailDelayMinutes: MESSAGE_EMAIL_DELAY_MINUTES,
    client: db,
  });
}
