// "Ask Thingery" and the chats with buyers and sellers: what it reads, and the card every message
// waits on. The chat's own rules are tested in offer-chats.test.ts. DB-backed.

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chatTurn, executeTool } from "../src/chat.js";
import { waitsForViewer } from "../src/chat-conversations.js";
import type { SellerRow } from "../src/db.js";
import { messageSeller, sendOfferMessage, type OfferChatSummary } from "../src/offer-chats.js";
import { orderMessageLimiter } from "../src/order-messages.js";

const connectionString =
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

async function dbAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => {});
    return false;
  }
}

const available = await dbAvailable();

describe("whose turn it is", () => {
  const now = Date.parse("2026-12-31T12:00:00Z");
  const at = (hours: number) => new Date(now + hours * 3_600_000);
  const message = (sender_role: "buyer" | "seller", hours: number) => ({ preview: "Hi", sender_role, created_at: at(hours) });
  const offer = (created_by: "buyer" | "seller", hours: number, status = "pending", expires = 24) => ({
    id: "o",
    amount_cents: 7000,
    status,
    created_by,
    created_at: at(hours),
    expires_at: at(expires),
  });
  const waits = (last_message: unknown, latest_offer: unknown, can_send = true) =>
    waitsForViewer({ role: "seller", can_send, last_message, latest_offer } as OfferChatSummary, now);

  it("is the viewer's after the other party's last move only", () => {
    expect(waits(message("buyer", -1), null)).toBe(true);
    expect(waits(message("seller", -1), null)).toBe(false);
    expect(waits(null, offer("buyer", -1))).toBe(true);
    expect(waits(message("buyer", -1), offer("seller", -2))).toBe(false);
    expect(waits(message("buyer", -3), offer("buyer", -2, "rejected"))).toBe(false);
    expect(waits(message("buyer", -1), offer("buyer", -2, "rejected"))).toBe(true);
    expect(waits(null, offer("buyer", -90, "pending", -1))).toBe(false);
    expect(waits(message("buyer", -1), null, false)).toBe(false);
  });
});

describe.skipIf(!available)("chats in the assistant (DB)", () => {
  let db: pg.Client;
  const word = crypto.randomBytes(6).toString("hex");
  let seller: SellerRow;
  let buyer: SellerRow;
  let stranger: SellerRow;
  let sent = "";

  const account = async (name: string) =>
    (
      await db.query<SellerRow>("INSERT INTO sellers (api_key_hash, display_name) VALUES ($1, $2) RETURNING *", [
        `thg_${word}-${name}`,
        name,
      ])
    ).rows[0];
  const list = async (status = "active") =>
    (
      await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, currency, status, images)
         VALUES ($1, 'Canon AE-1', 14000, 'EUR', $2, '{/img/items/a.jpg}') RETURNING id`,
        [seller.id, status],
      )
    ).rows[0].id;
  const startChat = async (body = "Does the strap come with it?") => {
    const itemId = await list();
    return { itemId, chatId: (await messageSeller({ itemId, buyerId: buyer.id, body })).chat_id };
  };
  const bodies = async (itemId: string) =>
    (await db.query("SELECT body FROM offer_messages WHERE item_id = $1 ORDER BY created_at", [itemId])).rows.map((r) => r.body);

  /** One turn where the model calls these tools, each in its own round, and then answers. */
  const turn = (calls: [string, Record<string, unknown>][], as: SellerRow | null = seller) => {
    const script: unknown[] = calls.map(([name, args], i) => ({
      role: "assistant",
      content: null,
      tool_calls: [{ id: `c${i}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    }));
    script.push({ role: "assistant", content: "Here." });
    sent = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        sent = init.body;
        return new Response(JSON.stringify({ choices: [{ message: script.shift() }] }), { status: 200 });
      }),
    );
    return chatTurn([], "hello", as);
  };
  const confirm = (token: string, as: SellerRow | null = seller) => chatTurn([], `chat-confirm ${token}`, as);

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));
  });
  afterAll(async () => {
    await db.end();
  });
  let round = 0;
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

  it("lists who waits for an answer, and shows those chats", async () => {
    const { chatId } = await startChat();
    const answered = await startChat("Is it still for sale?");
    await sendOfferMessage({ offerId: answered.chatId, senderId: seller.id, body: "Yes" });

    const waiting = await turn([["my_chats", { waiting_only: true }]]);
    expect(waiting.chats).toMatchObject([{ id: chatId, counterpart_name: buyer.display_name, item_title: "Canon AE-1" }]);
    expect(sent).toContain("Does the strap come with it?");
    expect((await turn([["my_chats", {}]])).chats).toHaveLength(2);
    expect(await turn([["my_chats", {}]], stranger)).not.toHaveProperty("chats");
    expect(await turn([["my_chats", {}]], null)).not.toHaveProperty("chats");
    expect(await turn([["my_chats", { item_id: "camera" }]])).not.toHaveProperty("chats");
    // Reading one of them, the turn is about that chat and no longer about the list.
    expect(await turn([["my_chats", {}], ["get_chat", { chat_id: chatId }]])).not.toHaveProperty("chats");
  });

  it("reads one chat, marks it read and keeps contacts covered", async () => {
    const { chatId } = await startChat("Call me on +39 333 123 4567");
    const read = (await executeTool("get_chat", { chat_id: chatId }, seller)) as Record<string, any>;
    expect(read.messages).toMatchObject([{ from: "other_party" }]);
    expect(JSON.stringify(read)).not.toContain("123 4567");
    const [unread] = ((await executeTool("my_chats", {}, seller)) as Record<string, any>).chats;
    expect(unread.unread).toBe(0);
    for (const id of [chatId, "nope", undefined]) {
      expect(await executeTool("get_chat", { chat_id: id }, stranger)).toEqual({ error: "Chat not found." });
    }
    await expect(executeTool("get_chat", { chat_id: chatId }, null)).rejects.toThrow("not logged in");
  });

  it("gives the model the newest messages of a long chat", async () => {
    const { chatId } = await startChat("first");
    for (let i = 0; i < 5; i++) {
      await sendOfferMessage({ offerId: chatId, senderId: buyer.id, body: `${i} ${"x".repeat(1900)}` });
    }
    const read = (await executeTool("get_chat", { chat_id: chatId }, seller)) as Record<string, any>;
    expect(read.earlier_messages_left_out).toBe(3);
    expect(read.messages.map(({ body }: { body: string }) => body[0])).toEqual(["2", "3", "4"]);
  });

  it("sends the text on the card, once, and only for who asked", async () => {
    const { itemId, chatId } = await startChat();
    const body = "Yes, the strap is included. I can ship it tomorrow.";
    const held = await turn([["my_chats", {}], ["send_chat_message", { chat_id: chatId, body }]]);
    expect(held.confirm).toMatchObject({
      message: { to: buyer.display_name, body, item_title: "Canon AE-1", price_cents: 14000, currency: "EUR", hides_contacts: false },
    });
    expect(held.confirm!.summary).toContain(body);
    expect(held).not.toHaveProperty("chats");
    expect(await bodies(itemId)).toHaveLength(1);

    expect(await confirm(held.confirm!.token, stranger)).not.toHaveProperty("sent");
    expect((await confirm(held.confirm!.token, null)).text).toContain("no longer logged in");
    expect(await confirm(held.confirm!.token)).toMatchObject({ sent: { chat_id: chatId } });
    const again = await confirm(held.confirm!.token);
    expect(again.text).toContain("this was not sent");
    expect(again).not.toHaveProperty("sent");
    expect(await bodies(itemId)).toEqual(["Does the strap come with it?", body]);
  });

  it("sends once when the card is confirmed twice at the same moment", async () => {
    const { itemId, chatId } = await startChat();
    const { confirm: card } = await turn([["send_chat_message", { chat_id: chatId, body: "Yes" }]]);
    const results = await Promise.all([confirm(card!.token), confirm(card!.token)]);
    expect(results.filter((result) => result.sent)).toHaveLength(1);
    expect(await bodies(itemId)).toHaveLength(2);
  });

  it("does not send when the other party wrote again or the item was sold", async () => {
    const { itemId, chatId } = await startChat();
    const first = await turn([["send_chat_message", { chat_id: chatId, body: "Yes" }]]);
    await sendOfferMessage({ offerId: chatId, senderId: buyer.id, body: "And is it scratched?" });
    expect((await confirm(first.confirm!.token)).text).toContain("Something new happened");

    const second = await turn([["send_chat_message", { chat_id: chatId, body: "Yes" }]]);
    await db.query("UPDATE items SET status = 'sold' WHERE id = $1", [itemId]);
    expect((await confirm(second.confirm!.token)).text).toContain("no longer available");
    expect(await bodies(itemId)).toHaveLength(2);
    expect((await turn([["send_chat_message", { chat_id: chatId, body: "Yes" }]])).confirm).toBeUndefined();
  });

  it("asks a seller about a listing, and joins the chat the buyer already has", async () => {
    const itemId = await list();
    const held = await turn([["send_chat_message", { item_id: itemId, body: "Is it tested?" }]], buyer);
    expect(held.confirm!.message).toMatchObject({ to: seller.display_name, item_title: "Canon AE-1", body: "Is it tested?" });
    const done = await confirm(held.confirm!.token, buyer);
    expect(done.sent!.chat_id).toBeTruthy();
    expect(await confirm(held.confirm!.token, buyer)).not.toHaveProperty("sent");

    const next = await turn([["send_chat_message", { item_id: itemId, body: "And the meter?" }]], buyer);
    expect((await confirm(next.confirm!.token, buyer)).sent).toEqual(done.sent);
    expect(await bodies(itemId)).toEqual(["Is it tested?", "And the meter?"]);
  });

  it("shows covered contacts on the card as the other party will read them", async () => {
    const { chatId } = await startChat();
    const { confirm: card } = await turn([["send_chat_message", { chat_id: chatId, body: "Write to marta@example.com" }]]);
    expect(card!.message!.hides_contacts).toBe(true);
    expect(card!.message!.body).not.toContain("marta@example.com");
    expect(card!.summary).not.toContain("marta@example.com");
  });

  it("makes no card for a wrong request", async () => {
    const { itemId, chatId } = await startChat();
    const wrong: [Record<string, unknown>, SellerRow | null][] = [
      [{ chat_id: chatId, item_id: itemId, body: "Hi" }, seller],
      [{ body: "Hi" }, seller],
      [{ chat_id: "nope", body: "Hi" }, seller],
      [{ chat_id: chatId, body: "  " }, seller],
      [{ chat_id: chatId, body: "x".repeat(2001) }, seller],
      [{ chat_id: chatId }, seller],
      [{ chat_id: chatId, body: "Hi" }, stranger],
      [{ chat_id: chatId, body: "Hi" }, null],
      [{ item_id: itemId, body: "Hi" }, seller],
      [{ item_id: await list("sold"), body: "Hi" }, buyer],
      [{ item_id: crypto.randomUUID(), body: "Hi" }, buyer],
    ];
    for (const [args, as] of wrong) {
      expect((await turn([["send_chat_message", args]], as)).confirm, JSON.stringify(args)).toBeUndefined();
    }
    expect(await executeTool("send_chat_message", { chat_id: chatId, body: "Hi" }, seller)).toHaveProperty("error");
    expect(await bodies(itemId)).toHaveLength(1);
  });
});
