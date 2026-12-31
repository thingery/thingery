// "Ask Thingery" and price offers: what each card says, and that a tap does it once. The offer
// rules themselves are tested in offers*.test.ts. DB-backed.

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chatTurn, executeTool } from "../src/chat.js";
import type { SellerRow } from "../src/db.js";
import { messageSeller, sendOfferMessage } from "../src/offer-chats.js";
import { createOffer } from "../src/offers.js";
import { orderMessageLimiter } from "../src/order-messages.js";

const connectionString = process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

const available = await (async () => {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
})();

describe.skipIf(!available)("offers in the assistant (DB)", () => {
  let db: pg.Client;
  const word = crypto.randomBytes(6).toString("hex");
  let round = 0;
  let seller: SellerRow;
  let buyer: SellerRow;
  let stranger: SellerRow;

  const account = async (name: string) =>
    (
      await db.query<SellerRow>("INSERT INTO sellers (api_key_hash, display_name) VALUES ($1, $2) RETURNING *", [
        `thg_offers_${word}-${name}`,
        name,
      ])
    ).rows[0];
  const list = async (tier = "parcel") =>
    (
      await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier, shipping_price_cents)
         VALUES ($1, 'Olympus Trip 35', 9500, 'EUR', 'active', $2, 500) RETURNING id`,
        [seller.id, tier],
      )
    ).rows[0].id;
  const saveAddress = (owner: SellerRow, city = "Milano") =>
    db.query(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country, is_default)
       VALUES ($1, 'Home', 'Luca Test', 'Via Segreta 1', $2, '20100', 'IT', true)`,
      [owner.id, city],
    );
  const offers = async (itemId: string) =>
    (
      await db.query<{ status: string; amount_cents: number; created_by: string; order_id: string | null }>(
        "SELECT status, amount_cents, created_by, order_id FROM item_offers WHERE item_id = $1 ORDER BY created_at",
        [itemId],
      )
    ).rows;

  /** One turn where the model calls one tool and then answers. */
  const ask = (name: string, args: Record<string, unknown>, as: SellerRow | null) => {
    const script: unknown[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c", type: "function", function: { name, arguments: JSON.stringify(args) } }],
      },
      { role: "assistant", content: "Here." },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: script.shift() }] }), { status: 200 })),
    );
    return chatTurn([], "hello", as);
  };
  const confirm = (token: string, as: SellerRow | null) => chatTurn([], `chat-confirm ${token}`, as);
  /** The buyer's offer, already waiting for the seller. */
  const waiting = async (amountCents = 7000, tier = "parcel") => {
    const itemId = await list(tier);
    const { offer } = await createOffer({ itemId, buyerId: buyer.id, amountCents });
    return { itemId, chatId: offer.id };
  };

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    orderMessageLimiter.reset();
    vi.stubEnv("LLM_API_KEY", "test");
    round += 1;
    seller = await account(`Marta${round}`);
    buyer = await account(`Luca${round}`);
    stranger = await account(`Other${round}`);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("makes a buyer's offer once, and names the address without its street", async () => {
    await saveAddress(buyer);
    const itemId = await list();
    const held = await ask("send_offer", { item_id: itemId, amount_cents: 8000 }, buyer);
    expect(held.confirm!.offer).toMatchObject({
      action: "offer", role: "buyer", to: seller.display_name, amount_cents: 8000, their_offer_cents: null,
      delivery: "paid_shipping", ship_to: "Home (Milano, IT)", answer_hours: 72, pay_hours: 24,
      item_title: "Olympus Trip 35", price_cents: 9500, currency: "EUR",
    });
    expect(JSON.stringify(held)).not.toContain("Segreta");
    expect(await offers(itemId)).toEqual([]);

    expect(await confirm(held.confirm!.token, stranger)).not.toHaveProperty("sent");
    expect((await confirm(held.confirm!.token, null)).text).toContain("no longer logged in");
    const results = await Promise.all([confirm(held.confirm!.token, buyer), confirm(held.confirm!.token, buyer)]);
    expect(results.filter(({ sent }) => sent)).toHaveLength(1);
    expect(await offers(itemId)).toHaveLength(1);
    expect(await confirm(held.confirm!.token, buyer)).not.toHaveProperty("sent");
  });

  it("does not repeat an offer that the seller's rules declined on arrival", async () => {
    await db.query("UPDATE sellers SET offer_floor_cents = 9000, offer_rules_currency = 'EUR' WHERE id = $1", [seller.id]);
    const itemId = await list();
    const { confirm: card } = await ask("send_offer", { item_id: itemId, amount_cents: 8000 }, buyer);
    const done = await confirm(card!.token, buyer);
    expect(done.text).toContain("declined automatically");
    expect(done.text).not.toContain("90");
    await confirm(card!.token, buyer);
    expect(await offers(itemId)).toHaveLength(1);
  });

  it("buys at once when the seller's rules accept the offer", async () => {
    await db.query("UPDATE sellers SET offer_auto_accept_cents = 8000, offer_rules_currency = 'EUR' WHERE id = $1", [seller.id]);
    await saveAddress(buyer);
    const itemId = await list();
    const { confirm: card } = await ask("send_offer", { item_id: itemId, amount_cents: 8000 }, buyer);
    const done = await confirm(card!.token, buyer);
    expect(done.sent!.order_id).toBe((await offers(itemId))[0].order_id);
    expect(done.text).toContain("24 hours to pay");
  });

  it("does nothing when the address on the card is no longer the one it would ship to", async () => {
    await saveAddress(buyer);
    const itemId = await list();
    const { confirm: card } = await ask("send_offer", { item_id: itemId, amount_cents: 8000 }, buyer);
    await db.query("UPDATE account_addresses SET city = 'Roma' WHERE account_id = $1", [buyer.id]);
    expect((await confirm(card!.token, buyer)).text).toContain("address changed");
    expect(await offers(itemId)).toEqual([]);
  });

  it("accepts for the seller at the offered price, and keeps the buyer's city to itself", async () => {
    await saveAddress(buyer);
    const { itemId, chatId } = await waiting();
    const held = await ask("answer_offer", { chat_id: chatId, action: "accept" }, seller);
    expect(held.confirm!.offer).toMatchObject({ action: "accept", role: "seller", to: buyer.display_name, amount_cents: 7000, ship_to: null });
    expect(JSON.stringify(held)).not.toContain("Milano");
    const done = await confirm(held.confirm!.token, seller);
    const [offer] = await offers(itemId);
    expect(offer).toMatchObject({ status: "accepted", amount_cents: 7000 });
    expect(done.sent).toEqual({ chat_id: chatId, order_id: offer.order_id });
    expect(await confirm(held.confirm!.token, seller)).not.toHaveProperty("sent");
  });

  it("answers the waiting offer with the seller's price, which the buyer can then accept", async () => {
    await saveAddress(buyer);
    const { itemId, chatId } = await waiting();
    const counter = await ask("send_offer", { chat_id: chatId, amount_cents: 8000 }, seller);
    expect(counter.confirm!.offer).toMatchObject({ action: "offer", role: "seller", amount_cents: 8000, their_offer_cents: 7000 });
    expect((await confirm(counter.confirm!.token, seller)).sent).toEqual({ chat_id: chatId });

    const accept = await ask("answer_offer", { chat_id: chatId, action: "accept" }, buyer);
    expect(accept.confirm!.offer).toMatchObject({ action: "accept", role: "buyer", amount_cents: 8000, ship_to: "Home (Milano, IT)" });
    expect((await confirm(accept.confirm!.token, buyer)).sent!.order_id).toBeTruthy();
    expect((await offers(itemId)).map(({ status }) => status)).toEqual(["countered", "accepted"]);
  });

  it("offers the seller's price to a buyer who only asked something", async () => {
    const itemId = await list();
    const { chat_id } = await messageSeller({ itemId, buyerId: buyer.id, body: "Is it tested?" });
    const { confirm: card } = await ask("send_offer", { chat_id, amount_cents: 9000 }, seller);
    expect(card!.offer).toMatchObject({ role: "seller", their_offer_cents: null });
    expect((await confirm(card!.token, seller)).sent).toEqual({ chat_id });
    expect(await offers(itemId)).toMatchObject([{ status: "pending", created_by: "seller", amount_cents: 9000 }]);
  });

  it.each([
    ["decline", "rejected", () => seller],
    ["withdraw", "cancelled", () => buyer],
  ] as const)("can %s the waiting offer", async (action, status, who) => {
    const { itemId, chatId } = await waiting();
    const { confirm: card } = await ask("answer_offer", { chat_id: chatId, action }, who());
    expect(card!.offer).toMatchObject({ action, amount_cents: 7000 });
    expect((await confirm(card!.token, who())).sent).toEqual({ chat_id: chatId });
    expect((await offers(itemId))[0].status).toBe(status);
  });

  it.each(["accept", "decline"])("voids the card to %s when the buyer writes meanwhile", async (action) => {
    await saveAddress(buyer);
    const { itemId, chatId } = await waiting();
    const { confirm: card } = await ask("answer_offer", { chat_id: chatId, action }, seller);
    await sendOfferMessage({ offerId: chatId, senderId: buyer.id, body: "Wait, does it work?" });
    expect((await confirm(card!.token, seller)).text).toContain("Something new happened");
    expect((await offers(itemId))[0].status).toBe("pending");
  });

  it("says before the card why an offer can't be accepted yet", async () => {
    const { chatId } = await waiting();
    let told = "";
    const refused = async (as: SellerRow) => {
      const result = await ask("answer_offer", { chat_id: chatId, action: "accept" }, as);
      const calls = vi.mocked(fetch).mock.calls;
      told = String((calls.at(-1)![1] as { body: string }).body);
      return result.confirm === undefined;
    };
    expect(await refused(seller)).toBe(true);
    expect(told).toContain("no saved address");
    await saveAddress(buyer);
    vi.stubEnv("CARD_ONLY_MODE", "true");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offers");
    expect(await refused(seller)).toBe(true);
    expect(told).toContain("finish setting up payouts");
  });

  it("needs no address for a pickup", async () => {
    const { chatId } = await waiting(7000, "local");
    const { confirm: card } = await ask("answer_offer", { chat_id: chatId, action: "accept" }, seller);
    expect(card!.offer!.delivery).toBe("pickup");
    expect((await confirm(card!.token, seller)).sent!.order_id).toBeTruthy();
  });

  it("offers and buys for a pickup when the buyer has a saved address", async () => {
    await saveAddress(buyer);
    const itemId = await list("local");
    const offer = await ask("send_offer", { item_id: itemId, amount_cents: 7000 }, buyer);
    expect(offer.confirm!.offer).toMatchObject({ delivery: "pickup", ship_to: null });
    const { chat_id } = (await confirm(offer.confirm!.token, buyer)).sent!;
    const counter = await ask("send_offer", { chat_id, amount_cents: 8000 }, seller);
    await confirm(counter.confirm!.token, seller);
    const accept = await ask("answer_offer", { chat_id, action: "accept" }, buyer);
    expect((await confirm(accept.confirm!.token, buyer)).sent!.order_id).toBeTruthy();
  });

  it("makes no card for a wrong request", async () => {
    const { itemId, chatId } = await waiting();
    const wrong: [string, Record<string, unknown>, SellerRow | null][] = [
      ["send_offer", { chat_id: chatId, item_id: itemId, amount_cents: 8000 }, seller],
      ["send_offer", { amount_cents: 8000 }, seller],
      ["send_offer", { chat_id: chatId, amount_cents: 80.5 }, seller],
      ["send_offer", { chat_id: chatId, amount_cents: "8000" }, seller],
      ["send_offer", { chat_id: chatId, amount_cents: 0 }, seller],
      ["send_offer", { chat_id: chatId, amount_cents: 8000 }, buyer], // their own offer is waiting
      ["send_offer", { chat_id: chatId, amount_cents: 8000 }, stranger],
      ["send_offer", { item_id: await list(), amount_cents: 4000 }, buyer], // under half
      ["send_offer", { item_id: itemId, amount_cents: 8000 }, seller], // own listing
      ["answer_offer", { chat_id: chatId, action: "accept" }, buyer],
      ["answer_offer", { chat_id: chatId, action: "withdraw" }, seller],
      ["answer_offer", { chat_id: chatId, action: "pay" }, seller],
      ["answer_offer", { chat_id: chatId, action: "decline" }, stranger],
      ["answer_offer", { chat_id: chatId, action: "decline" }, null],
    ];
    for (const [name, args, as] of wrong) {
      expect((await ask(name, args, as)).confirm, `${name} ${JSON.stringify(args)}`).toBeUndefined();
    }
    await expect(executeTool("send_offer", { chat_id: chatId, amount_cents: 8000 }, seller)).resolves.toHaveProperty("error");
    expect(await offers(itemId)).toHaveLength(1);
  });
});
