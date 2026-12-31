// "Ask Thingery" and price offers: make one, accept, decline or withdraw it, always from a card.
//
// The rules live in offers.ts and offers-lifecycle.ts. What is added here is the card: it says what
// the user's tap will do, and the tap does that once, only if nothing happened in the chat since.

import { defaultAddress, orderAddressFrom } from "./addresses.js";
import { orderFlowConfig } from "./config.js";
import { pool } from "./db.js";
import { formatMoney } from "./notify/templates.js";
import {
  chatStillAsSeen,
  itemToAskAbout,
  listOfferChats,
  offerInChat,
  OfferChatError,
  readOfferChat,
  type OfferChatSummary,
} from "./offer-chats.js";
import { acceptOffer, cancelOffer, counterOffer, rejectOffer } from "./offers-lifecycle.js";
import {
  createOffer,
  MAX_MONEY_CENTS,
  MIN_OFFER_RATIO,
  OFFER_PAYMENT_WINDOW_HOURS,
  OFFER_PENDING_HOURS,
  OfferError,
  quoteOfferFee,
} from "./offers.js";
import { OrderFlowError } from "./order-flow.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANSWERS = ["accept", "decline", "withdraw"] as const;

type Party = "buyer" | "seller";

/** What the card says before the user decides. */
export interface ChatOfferCard {
  action: "offer" | (typeof ANSWERS)[number];
  /** The user's side. */
  role: Party;
  to: string;
  amount_cents: number;
  /** The other party's offer that this price answers. */
  their_offer_cents: number | null;
  /** What a card order at this price adds for the buyer; null when it is not known to apply. */
  buyer_protection_fee_cents: number | null;
  delivery: "pickup" | "free_shipping" | "paid_shipping";
  /** For a buyer: the saved address an order would ship to, without its street. Null when missing. */
  ship_to: string | null;
  answer_hours: number;
  pay_hours: number;
  item_title: string;
  item_image: string | null;
  price_cents: number;
  currency: string;
}

/** What the signed card binds. */
interface HeldOffer {
  action: ChatOfferCard["action"];
  role: Party;
  cents: number;
  /** The pending offer it answers, accepts, declines or withdraws. */
  offer?: string;
  /** The chat's `last_activity_at` in milliseconds; null when the offer starts the chat. */
  at: number | null;
  /** Nothing ships, so no address matters. */
  pickup?: boolean;
  /** The buyer's address, and how the card named it. */
  ship?: { id: string; name: string };
}

export type ChatOfferGate =
  | { outcome: "gate"; op: string; subjectId: string; itemId: string; summary: string; offer: ChatOfferCard }
  | { outcome: "error"; error: string };

const refuse = (error: string): ChatOfferGate => ({ outcome: "error", error });

const addressName = (saved: { label: string; city: string; country: string }) =>
  `${saved.label} (${saved.city}, ${saved.country})`;

/** The offer waiting for an answer, if there is one. */
function openOffer(chat: OfferChatSummary | undefined) {
  const offer = chat?.latest_offer;
  return offer?.status === "pending" && offer.expires_at.getTime() > Date.now() ? offer : null;
}

/** Holds an offer, a counteroffer or an answer on a card. Nothing is sent or marked read here. */
export async function chatOfferGate(
  name: "send_offer" | "answer_offer",
  args: Record<string, unknown>,
  viewerId: string,
): Promise<ChatOfferGate> {
  try {
    return name === "send_offer" ? await gateOffer(args, viewerId) : await gateAnswer(args, viewerId);
  } catch (err) {
    if (err instanceof OfferChatError) return refuse(err.message);
    console.error("[chat] an offer card failed:", err);
    return refuse("The offer could not be prepared, so nothing was sent. Tell the user to try again in a moment.");
  }
}

async function gateOffer(args: Record<string, unknown>, viewerId: string): Promise<ChatOfferGate> {
  const { chat_id: chatId, item_id: itemId, amount_cents: cents } = args;
  if ((chatId === undefined) === (itemId === undefined)) {
    return refuse("send_offer: give either chat_id or item_id, not both");
  }
  const id = chatId ?? itemId;
  if (typeof id !== "string" || !UUID.test(id)) {
    return refuse("send_offer: that id is not valid. Take it from my_chats or a listing on Thingery");
  }
  if (typeof cents !== "number" || !Number.isInteger(cents) || cents < 1 || cents > MAX_MONEY_CENTS) {
    return refuse("send_offer: amount_cents must be a positive whole number of cents");
  }
  const chat =
    chatId !== undefined
      ? (await readOfferChat({ offerId: id, viewerId, markRead: false })).chat
      : (await listOfferChats(viewerId, 1, id)).find(({ role }) => role === "buyer");
  if (chat && !chat.can_send) return closed(chat);
  const open = openOffer(chat);
  if (open && open.created_by === chat!.role) {
    return refuse("The user already has an offer waiting for an answer in this chat. It has to be withdrawn before making another.");
  }
  const about = chat ? aboutChat(chat) : await itemToAskAbout(id, viewerId);
  const role = chat?.role ?? "buyer";
  const lowest = Math.max(1, Math.floor(about.price_cents * MIN_OFFER_RATIO));
  if (role === "buyer" && cents < lowest) {
    return refuse(`The lowest offer allowed is ${formatMoney(lowest, about.currency)}, half of the listed price.`);
  }
  if (role === "seller" && !open && cents > about.price_cents) {
    return refuse("The offer can't be above the listed price.");
  }
  return card({ chat, about, role, viewerId, action: "offer", cents, open });
}

async function gateAnswer(args: Record<string, unknown>, viewerId: string): Promise<ChatOfferGate> {
  const { chat_id: chatId, action } = args;
  if (typeof chatId !== "string" || !UUID.test(chatId)) {
    return refuse("answer_offer: that chat_id is not valid. Take it from my_chats");
  }
  const answer = ANSWERS.find((known) => known === action);
  if (!answer) return refuse("answer_offer: action must be accept, decline or withdraw");
  const { chat } = await readOfferChat({ offerId: chatId, viewerId, markRead: false });
  const open = openOffer(chat);
  if (!open) return chat.can_send ? refuse("No offer is waiting for an answer in this chat.") : closed(chat);
  const own = open.created_by === chat.role;
  if (own !== (answer === "withdraw")) {
    return refuse(
      own
        ? "The offer waiting in this chat is the user's own: it can only be withdrawn."
        : "The offer waiting in this chat is the other party's: it can be accepted, declined or answered with another price.",
    );
  }
  return card({ chat, about: aboutChat(chat), role: chat.role, viewerId, action: answer, cents: open.amount_cents, open });
}

const closed = (chat: OfferChatSummary) =>
  refuse(
    chat.order_id
      ? `This chat already led to order ${chat.order_id}, so there is no offer to make or answer.`
      : "This item is no longer for sale, so its chat is closed.",
  );

const aboutChat = (chat: OfferChatSummary) => ({
  to: chat.counterpart_name,
  item_id: chat.item_id,
  item_title: chat.item_title,
  item_image: chat.item_image,
  price_cents: chat.item_price_cents,
  currency: chat.currency,
});

async function card(p: {
  chat: OfferChatSummary | undefined;
  about: ReturnType<typeof aboutChat>;
  role: Party;
  viewerId: string;
  action: ChatOfferCard["action"];
  cents: number;
  open: ReturnType<typeof openOffer>;
}): Promise<ChatOfferGate> {
  const { chat, role, action, cents, open } = p;
  const { item_id, ...shown } = p.about;
  const spends = action === "offer" || action === "accept";
  const terms = spends ? await orderTerms(item_id, cents, role, p.viewerId, open?.id) : null;
  if (action === "accept" && terms?.refusal) return refuse(terms.refusal);
  const held: HeldOffer = {
    action,
    role,
    cents,
    at: chat ? chat.last_activity_at.getTime() : null,
    ...(open ? { offer: open.id } : {}),
    ...(terms?.delivery === "pickup" ? { pickup: true } : {}),
    ...(terms?.address ? { ship: { id: terms.address.id, name: addressName(terms.address) } } : {}),
  };
  const amount = formatMoney(cents, shown.currency);
  const words = {
    offer: `Offer ${amount} to ${shown.to}`,
    accept: `Accept ${amount} ${role === "seller" ? "from" : "asked by"} ${shown.to}`,
    decline: `Decline the ${amount} offer from ${shown.to}`,
    withdraw: `Withdraw your ${amount} offer to ${shown.to}`,
  };
  return {
    outcome: "gate",
    op: `offer=${Buffer.from(JSON.stringify(held), "utf8").toString("base64url")}`,
    subjectId: chat ? chat.id : item_id,
    itemId: item_id,
    summary: `${words[action]} for "${shown.item_title}"`,
    offer: {
      action,
      role,
      amount_cents: cents,
      their_offer_cents: action === "offer" && open ? open.amount_cents : null,
      buyer_protection_fee_cents: terms?.fee ?? null,
      delivery: terms?.delivery ?? "pickup",
      ship_to: terms?.address ? addressName(terms.address) : null,
      answer_hours: OFFER_PENDING_HOURS,
      pay_hours: OFFER_PAYMENT_WINDOW_HOURS,
      ...shown,
    },
  };
}

/** What an order at this price would mean, and why accepting would fail right now, if it would. */
async function orderTerms(itemId: string, cents: number, role: Party, viewerId: string, offerId?: string) {
  const cfg = orderFlowConfig();
  const { rows } = await pool.query<{ shipping_tier: string; shipping_price_cents: number; buyer_id: string | null }>(
    `SELECT shipping_tier, shipping_price_cents, (SELECT buyer_id FROM item_offers WHERE id = $2) AS buyer_id
       FROM items WHERE id = $1`,
    [itemId, offerId ?? null],
  );
  const item = rows[0];
  const pickup = item.shipping_tier === "local";
  // A carrier quote can replace the listing's own shipping price: "free" is only said without quotes.
  const free = item.shipping_price_cents === 0 && !cfg.shippingEnabled;
  const delivery: ChatOfferCard["delivery"] = pickup ? "pickup" : free ? "free_shipping" : "paid_shipping";
  const fee = (await quoteOfferFee(itemId, cents))?.buyer_protection_fee_cents ?? null;
  // An order from an offer ships to the buyer's default address (acceptOffer's callers all use it).
  const buyerId = role === "buyer" ? viewerId : item.buyer_id;
  const address = pickup || !buyerId ? null : await defaultAddress(buyerId);
  return {
    fee,
    delivery,
    // Where the buyer lives is not the seller's to see, not even the city.
    address: role === "buyer" ? address : null,
    refusal: refusalToAccept({ role, payable: !cfg.cardOnlyMode || cfg.paypalDirectEnabled || fee !== null, reachable: pickup || address !== null }),
  };
}

function refusalToAccept({ role, payable, reachable }: { role: Party; payable: boolean; reachable: boolean }): string | null {
  if (!payable) {
    return role === "seller"
      ? "This can't be accepted yet: the user first has to finish setting up payouts, so the buyer can pay."
      : "This can't be accepted yet: the seller has to finish setting up payouts before anyone can pay.";
  }
  if (reachable) return null;
  return role === "seller"
    ? "This can't be accepted yet: the buyer has no saved address to ship to. The user can ask them in the chat to add one."
    : "This can't be accepted yet: the user needs a default delivery address in their saved addresses.";
}

export const isChatOfferOp = (op: string): boolean => op.startsWith("offer=");

type Done = { text: string; sent?: { chat_id: string; order_id?: string } };

/** Does exactly what the card said, once: any later move in the chat voids the card. */
export async function runConfirmedChatOffer(subjectId: string, op: string, viewerId: string): Promise<Done> {
  const held = JSON.parse(Buffer.from(op.slice("offer=".length), "base64url").toString("utf8")) as HeldOffer;
  try {
    return await run(subjectId, held, viewerId);
  } catch (err) {
    if (err instanceof OfferChatError || err instanceof OfferError || err instanceof OrderFlowError) {
      return { text: `⚠️ ${err.message}` };
    }
    console.error("[chat] a confirmed offer failed:", err);
    // The commit itself can fail to report back, so this can't promise that nothing happened.
    return { text: "⚠️ Something went wrong on our side. Open the chat to check how the offer stands." };
  }
}

async function run(subjectId: string, held: HeldOffer, viewerId: string): Promise<Done> {
  const { action, role, cents, at } = held;
  const stillAsSeen = chatStillAsSeen(viewerId, at);
  if (at === null || (action === "offer" && !held.offer)) {
    if (role === "seller") {
      await offerInChat({ chatId: subjectId, sellerId: viewerId, amountCents: cents, stillAsSeen });
      return { text: "✅ Offer sent.", sent: { chat_id: subjectId } };
    }
    const itemId = at === null ? subjectId : (await readOfferChat({ offerId: subjectId, viewerId, markRead: false })).chat.item_id;
    const made = await createOffer({ itemId, buyerId: viewerId, amountCents: cents, shippingAddress: await heldAddress(held, viewerId), stillAsSeen });
    return offerOutcome(at === null ? made.offer.id : subjectId, made);
  }
  const offerId = held.offer!;
  if (action === "offer") {
    const made = await counterOffer(offerId, viewerId, cents, { shippingAddress: await heldAddress(held, viewerId), stillAsSeen });
    return offerOutcome(subjectId, made);
  }
  if (action === "accept") {
    const shippingAddress = role === "buyer" ? await heldAddress(held, viewerId) : await addressOfBuyer(offerId);
    const { orderId } = await acceptOffer(offerId, viewerId, { shippingAddress, stillAsSeen });
    const next = role === "buyer" ? "You have" : "The item is reserved, and the buyer has";
    return { text: `✅ Offer accepted. ${next} ${OFFER_PAYMENT_WINDOW_HOURS} hours to pay.`, sent: { chat_id: subjectId, order_id: orderId } };
  }
  if (action === "decline") {
    await rejectOffer(offerId, viewerId, { stillAsSeen });
    return { text: "✅ Offer declined.", sent: { chat_id: subjectId } };
  }
  await cancelOffer(offerId, viewerId, { stillAsSeen });
  return { text: "✅ Offer withdrawn.", sent: { chat_id: subjectId } };
}

/** The seller's standing rules can answer an offer the moment it arrives. */
function offerOutcome(chatId: string, made: { autoRejected: boolean; autoAccepted?: boolean; orderId?: string }): Done {
  if (made.autoRejected) {
    return { text: "The seller doesn't take offers this low, so it was declined automatically. You can offer more.", sent: { chat_id: chatId } };
  }
  if (made.autoAccepted && made.orderId) {
    return {
      text: `✅ Your offer was accepted right away. You have ${OFFER_PAYMENT_WINDOW_HOURS} hours to pay.`,
      sent: { chat_id: chatId, order_id: made.orderId },
    };
  }
  return { text: "✅ Offer sent.", sent: { chat_id: chatId } };
}

/** The address the card named, as long as it is still the default and still reads the same. */
async function heldAddress({ ship, role, pickup }: HeldOffer, viewerId: string) {
  if (role !== "buyer" || pickup) return undefined;
  const saved = await defaultAddress(viewerId);
  if (ship ? saved?.id === ship.id && addressName(saved) === ship.name : !saved) {
    return saved ? orderAddressFrom(saved) : undefined;
  }
  throw new OfferChatError("changed", "Your delivery address changed after the card appeared, so nothing was sent. Ask again to see the new one.");
}

async function addressOfBuyer(offerId: string) {
  const { rows } = await pool.query<{ buyer_id: string; shipping_tier: string }>(
    "SELECT o.buyer_id, i.shipping_tier FROM item_offers o JOIN items i ON i.id = o.item_id WHERE o.id = $1",
    [offerId],
  );
  if (!rows[0] || rows[0].shipping_tier === "local") return undefined;
  const saved = await defaultAddress(rows[0].buyer_id);
  return saved ? orderAddressFrom(saved) : undefined;
}
