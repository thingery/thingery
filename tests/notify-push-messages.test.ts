import { describe, expect, it } from "vitest";
import { pushesEvent, pushMessage } from "../src/notify/push-messages.js";
import { OFFER_PAYMENT_WINDOW_HOURS, OFFER_PENDING_HOURS } from "../src/offers.js";

const event = (eventType: string, payload: Record<string, unknown> = {}, orderId: string | null = null) => ({
  eventType,
  orderId,
  payload: { item_title: "Puma top, size M", amount_cents: 2600, currency: "EUR", ...payload },
  counterpartName: "Ana",
});

describe("what a push notification says", () => {
  it("says who and which item, in the device's language", () => {
    const message = event("buyer.message_received", { chat_id: "c1" });
    expect(pushMessage(message, "en")).toEqual({
      title: "Ana answered you",
      body: "Puma top, size M",
      path: "/account/offers/c1",
      tag: "chat-c1",
    });
    expect(pushMessage(message, "it")?.title).toBe("Ana ti ha risposto");
  });

  it("gives an offer's amount and the time left to answer it", () => {
    const message = pushMessage(event("seller.offer_received", { offer_id: "o1" }), "en");
    expect(message).toMatchObject({
      title: "Ana offers €26",
      body: `Puma top, size M. Answer within ${OFFER_PENDING_HOURS} h.`,
      path: "/account/offers/o1",
    });
    expect(pushMessage(event("seller.offer_received", { amount_cents: 2650 }), "en")?.title).toBe("Ana offers €26.50");
  });

  it("leads to the order once there is one", () => {
    const agreed = pushMessage(event("buyer.offer_accepted", { offer_id: "o1", order_id: "r1" }), "en");
    expect(agreed).toMatchObject({ path: "/order/r1", tag: "order-r1" });
    expect(agreed?.body).toContain(`Pay within ${OFFER_PAYMENT_WINDOW_HOURS} h.`);
    expect(pushMessage(event("buyer.item_shipped", {}, "r2"), "en")).toMatchObject({
      title: "Your order is on its way",
      path: "/order/r2",
    });
  });

  it("leads to the listing that answers a wanted post", () => {
    const message = event("buyer.wanted_answered", { item_id: "i1", wanted_id: "w1" });
    expect(pushMessage(message, "en")).toEqual({
      title: "Someone has what you want",
      body: "Puma top, size M",
      path: "/item/i1",
      tag: "item-i1",
    });
    expect(pushMessage(message, "it")?.title).toBe("Qualcuno ha quello che cerchi");
  });

  it("keeps an odd name or title short, and never reads a name as a pattern", () => {
    const long = { ...event("seller.message_received", { item_title: "x".repeat(300) }), counterpartName: "$&".repeat(60) };
    const message = pushMessage(long, "en")!;
    expect(message.title.startsWith("$&$&")).toBe(true);
    expect(message.title.length).toBeLessThan(60);
    expect(message.body.length).toBeLessThanOrEqual(100);
  });
});

describe("which events send one", () => {
  it("leaves out payouts, account notices and what the person did themselves", () => {
    expect(pushesEvent("seller.payouts_enabled", {})).toBe(false);
    expect(pushesEvent("seller.item_taken_down", {})).toBe(false);
    expect(pushesEvent("buyer.order_placed", {})).toBe(false);
    expect(pushesEvent("toString", {})).toBe(false);
    expect(pushesEvent("buyer.order_cancelled", { reason: "you_cancelled" })).toBe(false);
    expect(pushesEvent("buyer.order_cancelled", { reason: "seller_cancelled" })).toBe(true);
  });

  it("tells only the buyer when the item is gone", () => {
    const gone = { reason: "item_unavailable" };
    expect(pushesEvent("seller.offer_rejected", gone)).toBe(false);
    expect(pushMessage(event("buyer.offer_rejected", gone), "en")?.title).toBe("This item is no longer available");
  });
});
