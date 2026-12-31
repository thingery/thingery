// "Ask Thingery" and the chats with buyers and sellers: read them, and write in one.
//
// The rules live in offer-chats.ts. What is added here is the assistant's side: how much of a chat
// the model reads, and the card a message waits on. The other party's words can never send
// anything, because only the user's tap on that card does.

import { maskContactInfo } from "./contact-scrub.js";
import {
  itemToAskAbout,
  listOfferChats,
  messageSeller,
  OfferChatError,
  readOfferChat,
  sendOfferMessage,
  type OfferChatSummary,
} from "./offer-chats.js";
import { MAX_MESSAGE_BODY_CHARS } from "./order-messages.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Chats read before the ones waiting for an answer are picked. */
const CHATS_READ = 100;
const CHATS_FOR_MODEL = 15;
export const MAX_REPLY_CHATS = 5;
/** Message text the model gets from one chat, newest first: a tool result is cut at 12,000. */
const CHAT_TEXT_FOR_MODEL = 6_000;

/** The message on a card, as the other party will read it. */
export interface ChatMessageCard {
  to: string;
  body: string;
  item_title: string;
  item_image: string | null;
  price_cents: number;
  currency: string;
  /** A phone number, email or link in it stays covered until there is an order. */
  hides_contacts: boolean;
}

/** What the signed card binds: the text, and how the chat stood when the user read it. */
interface HeldMessage {
  body: string;
  /** `last_activity_at` in milliseconds; null for a message that starts the chat. */
  at: number | null;
}

export type ChatMessageGate =
  | { outcome: "gate"; op: string; subjectId: string; itemId: string; summary: string; message: ChatMessageCard }
  | { outcome: "error"; error: string };

/** The other party made the last move and it is the viewer's turn. */
export function waitsForViewer(chat: OfferChatSummary, nowMs = Date.now()): boolean {
  if (!chat.can_send) return false;
  const { latest_offer: offer, last_message: message } = chat;
  if (offer?.status === "pending" && offer.expires_at.getTime() > nowMs) return offer.created_by !== chat.role;
  if (!message || message.sender_role === chat.role) return false;
  return !offer || message.created_at > offer.created_at;
}

const forModel = (chat: OfferChatSummary) => ({
  chat_id: chat.id,
  item_id: chat.item_id,
  item_title: chat.item_title,
  item_price_cents: chat.item_price_cents,
  currency: chat.currency,
  your_role: chat.role,
  other_party: chat.counterpart_name,
  last_message: chat.last_message,
  latest_offer: chat.latest_offer,
  unread: chat.unread,
  waiting_for_you: waitsForViewer(chat),
  can_send: chat.can_send,
  order_id: chat.order_id,
});

/** The viewer's chats: what the model reads, and the first ones for the reply to show. */
export async function chatsForAssistant(viewerId: string, args: Record<string, unknown>) {
  if (args.item_id !== undefined && !(typeof args.item_id === "string" && UUID.test(args.item_id))) {
    return { result: { error: "my_chats: item_id must be a listing id" }, shown: [] };
  }
  const all = await listOfferChats(viewerId, CHATS_READ, (args.item_id as string | undefined) ?? null);
  const chats = args.waiting_only === true ? all.filter((chat) => waitsForViewer(chat)) : all;
  return {
    result: { count: chats.length, chats: chats.slice(0, CHATS_FOR_MODEL).map(forModel) },
    shown: chats.slice(0, MAX_REPLY_CHATS),
  };
}

/** One chat for the model: its offers and its latest messages, oldest first. Marks it read. */
export async function chatForAssistant(viewerId: string, chatId: unknown) {
  if (typeof chatId !== "string" || !UUID.test(chatId)) return { error: "Chat not found." };
  try {
    const { chat, offers, messages } = await readOfferChat({ offerId: chatId, viewerId });
    let room = CHAT_TEXT_FOR_MODEL;
    const latest = [...messages].reverse();
    const cut = latest.findIndex(({ body }) => (room -= body.length) < 0);
    const kept = (cut === -1 ? latest : latest.slice(0, Math.max(cut, 1))).reverse();
    return {
      chat: forModel(chat),
      offers: offers.slice(-10).map(({ id, amount_cents, status, created_by, created_at, expires_at }) => ({
        id,
        amount_cents,
        status,
        created_by,
        created_at,
        expires_at,
      })),
      earlier_messages_left_out: messages.length - kept.length,
      messages: kept.map(({ sender_role, body, created_at }) => ({
        from: sender_role === chat.role ? "you" : "other_party",
        body,
        created_at,
      })),
    };
  } catch (err) {
    if (err instanceof OfferChatError) return { error: err.message };
    throw err;
  }
}

/** Every message waits for the card, which shows all of it. Nothing is sent or marked read here. */
export async function chatMessageGate(args: Record<string, unknown>, viewerId: string): Promise<ChatMessageGate> {
  const { chat_id: chatId, item_id: itemId, body } = args;
  if ((chatId === undefined) === (itemId === undefined)) {
    return { outcome: "error", error: "send_chat_message: give either chat_id or item_id, not both" };
  }
  const id = chatId ?? itemId;
  if (typeof id !== "string" || !UUID.test(id)) {
    return { outcome: "error", error: "send_chat_message: that id is not valid. Take it from my_chats or a listing" };
  }
  if (typeof body !== "string" || !body.trim() || body.length > MAX_MESSAGE_BODY_CHARS) {
    return { outcome: "error", error: `send_chat_message: body must be 1-${MAX_MESSAGE_BODY_CHARS} characters` };
  }
  try {
    const chat =
      chatId !== undefined
        ? (await readOfferChat({ offerId: id, viewerId, markRead: false })).chat
        : (await listOfferChats(viewerId, 1, id)).find(({ role }) => role === "buyer");
    if (chat && !chat.can_send) {
      return {
        outcome: "error",
        error: chat.order_id
          ? `This chat goes on in the messages of order ${chat.order_id}: use send_order_message.`
          : "This item is no longer for sale, so its chat is closed.",
      };
    }
    const about = chat
      ? {
          to: chat.counterpart_name,
          item_id: chat.item_id,
          item_title: chat.item_title,
          item_image: chat.item_image,
          price_cents: chat.item_price_cents,
          currency: chat.currency,
        }
      : await itemToAskAbout(id, viewerId);
    const { item_id, ...shown } = about;
    const held: HeldMessage = { body, at: chat ? chat.last_activity_at.getTime() : null };
    const visible = maskContactInfo(body);
    return {
      outcome: "gate",
      op: `${chat ? "chat" : "ask"}=${Buffer.from(JSON.stringify(held), "utf8").toString("base64url")}`,
      subjectId: chat ? chat.id : item_id,
      itemId: item_id,
      summary: `Send this to ${shown.to} about "${shown.item_title}": ${visible}`,
      message: { ...shown, body: visible, hides_contacts: visible !== body },
    };
  } catch (err) {
    if (err instanceof OfferChatError) return { outcome: "error", error: err.message };
    return { outcome: "error", error: "The chat could not be read, so nothing was sent. Tell the user to try again in a moment." };
  }
}

export const isChatMessageOp = (op: string): boolean => /^(chat|ask)=/.test(op);

/** Sends exactly what the card showed, once: any later move in the chat voids the card. */
export async function sendConfirmedChatMessage(
  subjectId: string,
  op: string,
  senderId: string,
): Promise<{ text: string; sent?: { chat_id: string } }> {
  const { body, at } = JSON.parse(
    Buffer.from(op.slice(op.indexOf("=") + 1), "base64url").toString("utf8"),
  ) as HeldMessage;
  try {
    if (op.startsWith("ask=")) {
      const { chat_id } = await messageSeller({ itemId: subjectId, buyerId: senderId, body, lastActivityAt: at });
      return { text: "✅ Message sent.", sent: { chat_id } };
    }
    await sendOfferMessage({ offerId: subjectId, senderId, body, lastActivityAt: at });
    return { text: "✅ Message sent.", sent: { chat_id: subjectId } };
  } catch (err) {
    if (err instanceof OfferChatError) return { text: `⚠️ ${err.message}` };
    console.error("[chat] a confirmed chat message failed:", err);
    // The commit itself can fail to report back, so this can't promise that nothing was sent.
    return { text: "⚠️ Something went wrong on our side. Open the chat to check whether the message was sent." };
  }
}
