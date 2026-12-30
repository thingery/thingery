// What a push notification says, per event: who and which item, never what was written. It covers
// messages, offers and orders only. Events a person causes themselves are left out, and so is
// anything about payouts or the account, which email and the site's own list carry.

export const PUSH_LOCALES = ["en", "it"] as const;
export type PushLocale = (typeof PUSH_LOCALES)[number];

export interface PushEvent {
  eventType: string;
  orderId: string | null;
  payload: Record<string, unknown>;
  /** The other party's public name. */
  counterpartName: string;
}

/** What the browser's service worker receives. */
export interface PushMessage {
  title: string;
  body: string;
  /** Path on the site that a tap opens. */
  path: string;
  /** A newer notification with the same tag replaces the older one. */
  tag: string;
}

type Copy = { title: string; note?: string };
type Localized = Record<PushLocale, Copy>;

const say = (en: string, it: string): Localized => ({ en: { title: en }, it: { title: it } });

// The hours are src/offers.ts's OFFER_PENDING_HOURS and OFFER_PAYMENT_WINDOW_HOURS. Importing them
// would be a cycle, so a test compares them instead.
const offered: Localized = {
  en: { title: "{name} offers {amount}", note: "Answer within 72 h." },
  it: { title: "{name} offre {amount}", note: "Rispondi entro 72 ore." },
};
// Either party may have accepted, and both are told.
const agreed = say("{name} and you agreed on {amount}", "Tu e {name} siete d’accordo su {amount}");
const agreedBuyer: Localized = {
  en: { ...agreed.en, note: "Pay within 24 h." },
  it: { ...agreed.it, note: "Paga entro 24 ore." },
};
const offerDeclined = say("Your offer of {amount} was declined", "La tua offerta di {amount} è stata rifiutata");
const offerExpired = say("The offer of {amount} expired", "L’offerta di {amount} è scaduta");
const offerWithdrawn = say("{name} withdrew the offer", "{name} ha ritirato l’offerta");
const disputeClosed = say("The dispute has a decision", "C’è una decisione sulla contestazione");

const COPY: Record<string, Localized> = {
  "seller.message_received": say("{name} wrote to you", "{name} ti ha scritto"),
  "buyer.message_received": say("{name} answered you", "{name} ti ha risposto"),
  "buyer.wanted_answered": say("Someone has what you want", "Qualcuno ha quello che cerchi"),

  "seller.offer_received": offered,
  "seller.offer_countered": offered,
  "buyer.offer_received": offered,
  "buyer.offer_countered": offered,
  "seller.offer_accepted": agreed,
  "seller.offer_auto_accepted": agreed,
  "buyer.offer_accepted": agreedBuyer,
  "buyer.offer_auto_accepted": agreedBuyer,
  "seller.offer_rejected": offerDeclined,
  "buyer.offer_rejected": offerDeclined,
  "seller.offer_expired": offerExpired,
  "buyer.offer_expired": offerExpired,
  "seller.offer_cancelled": offerWithdrawn,
  "buyer.offer_cancelled": offerWithdrawn,
  "seller.offer_payment_timeout": say("{name} did not pay in time", "{name} non ha pagato in tempo"),
  "buyer.offer_payment_timeout": say("The time to pay ran out", "Il tempo per pagare è scaduto"),

  "buyer.payment_deadline_reminder": say("Pay soon to keep your order", "Paga presto per non perdere l’ordine"),
  "buyer.order_cancelled": say("Your order was cancelled", "Il tuo ordine è stato annullato"),
  "buyer.item_shipped": say("Your order is on its way", "Il tuo ordine è in viaggio"),
  "buyer.order_delivered": say("Your order was delivered", "Il tuo ordine è stato consegnato"),
  "buyer.refund_initiated": say("Your refund is on its way", "Il tuo rimborso è in arrivo"),
  "buyer.refund_confirmed": say("Your refund is complete", "Il tuo rimborso è completo"),
  "buyer.dispute_outcome": disputeClosed,
  "seller.off_platform_order": say("{name} ordered your item", "{name} ha ordinato il tuo articolo"),
  "seller.item_sold": say("{name} bought your item", "{name} ha comprato il tuo articolo"),
  "seller.order_delivered": say("{name} has your item", "{name} ha ricevuto il tuo articolo"),
  "seller.order_cancelled_by_buyer": say("{name} cancelled the order", "{name} ha annullato l’ordine"),
  "seller.dispute_opened": say("{name} opened a dispute", "{name} ha aperto una contestazione"),
  "seller.chargeback": say("The payment is disputed", "Il pagamento è contestato"),
  "seller.dispute_resolved": disputeClosed,
  "seller.stale_sale_warning": say("Send your item soon", "Spedisci presto il tuo articolo"),
  "seller.stale_label_warning": say("Send your item soon", "Spedisci presto il tuo articolo"),
  "seller.stuck_transit_warning": say("A parcel has stopped moving", "Un pacco è fermo"),
};

const ITEM_GONE = say("This item is no longer available", "Questo articolo non è più disponibile");
const SELF_CAUSED = new Set(["you_cancelled", "you_requested_refund"]);

function copyFor(eventType: string, payload: Record<string, unknown>): Localized | null {
  if (!Object.hasOwn(COPY, eventType) || SELF_CAUSED.has(String(payload.reason))) return null;
  // Offers closed because the item was sold or taken down: news to the buyer only.
  if (payload.reason === "item_unavailable") return eventType.startsWith("buyer.") ? ITEM_GONE : null;
  return COPY[eventType];
}

/** Whether an event is worth a push notification at all. */
export function pushesEvent(eventType: string, payload: Record<string, unknown>): boolean {
  return copyFor(eventType, payload) !== null;
}

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === "string" ? value : "";
}

function money(payload: Record<string, unknown>, locale: PushLocale): string {
  const cents = Number(payload.amount_cents);
  return new Intl.NumberFormat(locale === "it" ? "it-IT" : "en-IE", {
    style: "currency",
    currency: text(payload, "currency") || "EUR",
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format(cents / 100);
}

const MAX_NAME = 40;
const MAX_TITLE = 100;
const clip = (value: string, max: number) => {
  const chars = Array.from(value);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : value;
};

function destination(event: PushEvent): { path: string; tag: string } {
  if (event.eventType === "buyer.wanted_answered") {
    const itemId = text(event.payload, "item_id");
    return { path: `/item/${itemId}`, tag: `item-${itemId}` };
  }
  const orderId = event.orderId ?? text(event.payload, "order_id");
  if (orderId) return { path: `/order/${orderId}`, tag: `order-${orderId}` };
  const chatId = text(event.payload, "chat_id") || text(event.payload, "offer_id");
  return chatId
    ? { path: `/account/offers/${chatId}`, tag: `chat-${chatId}` }
    : { path: "/account/notifications", tag: event.eventType };
}

export function pushMessage(event: PushEvent, locale: PushLocale): PushMessage | null {
  const copy = copyFor(event.eventType, event.payload)?.[locale];
  if (!copy) return null;
  const title = copy.title.replace(/\{(name|amount)\}/g, (_, field: string) =>
    field === "name" ? clip(event.counterpartName, MAX_NAME) : money(event.payload, locale),
  );
  const item = clip(text(event.payload, "item_title"), MAX_TITLE);
  return {
    title,
    body: copy.note ? `${item}. ${copy.note}` : item,
    ...destination(event),
  };
}
