// The MCP tools for the chat about an item (docs/specs/offer-chats.md). The rules live in
// src/offer-chats.ts and are tested in tests/offer-chats.test.ts; here: who may call the tools,
// what they return, and that refusals keep their codes. DB-backed, fixtures unique to the run.

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { orderMessageLimiter } from "../src/order-messages.js";
import { PROTECTED_TOOLS, registerTools } from "../src/tools.js";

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

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function captureTools(accountId: string | null) {
  const tools = new Map<string, { description: string; handler: Handler }>();
  registerTools(
    {
      registerTool(name: string, config: { description: string }, handler: Handler) {
        tools.set(name, { description: config.description, handler });
      },
    } as never,
    { seller: accountId ? ({ id: accountId } as never) : null },
  );
  return tools;
}

async function call(accountId: string | null, name: string, args: Record<string, unknown> = {}) {
  const result = (await captureTools(accountId).get(name)!.handler(args)) as {
    isError?: boolean;
    content: { text: string }[];
  };
  return { refused: result.isError === true, body: JSON.parse(result.content[0].text) };
}

const CHAT_TOOLS = ["my_chats", "get_chat", "send_chat_message", "offer_to_buyer"];

describe("chat tools", () => {
  it("need an account", async () => {
    for (const name of CHAT_TOOLS) {
      expect(PROTECTED_TOOLS.has(name)).toBe(true);
      expect(await call(null, name)).toMatchObject({ refused: true, body: { code: "unauthorized" } });
    }
  });
});

describe("get_payout_setup's description", () => {
  const KEYS = ["CARD_ONLY_MODE", "SELL_BEFORE_PAYOUT", "SELLER_MANUAL_PAYOUTS", "STRIPE_SELLER_COUNTRIES"];
  const saved = new Map(KEYS.map((key) => [key, process.env[key]]));
  beforeEach(() => KEYS.forEach((key) => delete process.env[key]));
  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const described = () => captureTools(null).get("get_payout_setup")!.description;

  it.each([undefined, "1"])("says what the deployment does without setup (manual payouts: %s)", (manual) => {
    if (manual) process.env.SELLER_MANUAL_PAYOUTS = manual;
    expect(described()).toContain("items stay buyable as off-platform orders without it");

    process.env.CARD_ONLY_MODE = "true";
    expect(described()).toContain("items cannot be ordered until it is done");
    expect(described()).not.toContain("off-platform");

    process.env.SELL_BEFORE_PAYOUT = "true";
    expect(described()).toContain("a few first sales before it");
    expect(described()).not.toContain("cannot be ordered");
  });
});

describe.skipIf(!available)("chat tools (DB)", () => {
  let db: pg.Client;
  const tag = crypto.randomBytes(4).toString("hex");
  let n = 0;
  let seller = "";
  let buyer = "";
  let stranger = "";
  let item = "";

  const account = async (label: string) =>
    (
      await db.query<{ id: string }>(
        "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3) RETURNING id",
        [`thg_${tag}-${label}-${n}`, `${label} ${tag}`, `${tag}-${label}-${n}@example.test`],
      )
    ).rows[0].id;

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
    n += 1;
    seller = await account("seller");
    buyer = await account("buyer");
    stranger = await account("stranger");
    item = (
      await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
         VALUES ($1, $2, 10000, 'EUR', 'active', 'local') RETURNING id`,
        [seller, `Chat item ${tag}`],
      )
    ).rows[0].id;
  });

  const ask = async (body = "Is it still available?") =>
    (await call(buyer, "send_chat_message", { item_id: item, body })).body.chat_id as string;

  it("carry a question and its answer, with contact details masked", async () => {
    const chat_id = await ask("Is it still available? Call me on +39 333 123 4567");

    const inbox = await call(seller, "my_chats", { limit: 20 });
    expect(inbox.body).toMatchObject({
      count: 1,
      chats: [{ id: chat_id, role: "seller", unread: 1, can_send: true, latest_offer: null }],
    });
    // Only the text: a random id can hold the same digits.
    expect(inbox.body.chats[0].last_message.preview).toMatch(/Call me on •••$/);

    expect((await call(seller, "send_chat_message", { chat_id, body: "Yes, it is." })).refused).toBe(false);
    const { body } = await call(buyer, "get_chat", { chat_id, mark_read: true });
    expect(body.messages.map((m: { sender_role: string }) => m.sender_role)).toEqual(["buyer", "seller"]);
    expect(body.messages[1].body).toBe("Yes, it is.");
    expect(body.messages[0].body).toMatch(/Call me on •••$/);
    // A second question joins the same chat.
    expect(await ask("And the size?")).toBe(chat_id);
  });

  it("leave the chat unread when asked to", async () => {
    const chat_id = await ask();
    const unread = async () => (await call(seller, "my_chats", { limit: 20 })).body.chats[0].unread;
    await call(seller, "get_chat", { chat_id, mark_read: false });
    expect(await unread()).toBe(1);
    await call(seller, "get_chat", { chat_id, mark_read: true });
    expect(await unread()).toBe(0);
  });

  it("take an item or a chat, never both or neither", async () => {
    const chat_id = await ask();
    for (const args of [{ body: "hi" }, { item_id: item, chat_id, body: "hi" }]) {
      expect(await call(buyer, "send_chat_message", args)).toMatchObject({
        refused: true,
        body: { code: "invalid_request" },
      });
    }
  });

  it("are only for the chat's two parties", async () => {
    const chat_id = await ask();
    const refused = { refused: true, body: { code: "not_found" } };
    expect(await call(stranger, "get_chat", { chat_id, mark_read: true })).toMatchObject(refused);
    expect(await call(stranger, "send_chat_message", { chat_id, body: "hi" })).toMatchObject(refused);
    expect(await call(stranger, "offer_to_buyer", { chat_id, amount_cents: 9000 })).toMatchObject(refused);
    expect((await call(stranger, "my_chats", { limit: 20 })).body.count).toBe(0);
    // The seller cannot start one about their own listing.
    expect(await call(seller, "send_chat_message", { item_id: item, body: "hi" })).toMatchObject({
      refused: true,
      body: { code: "forbidden" },
    });
  });

  it("let the seller name a price again after declining, and the buyer see it", async () => {
    const made = await call(buyer, "make_offer", { item_id: item, amount_cents: 8000 });
    const chat_id = made.body.offer.id as string;
    const price = (amount_cents: number, who = seller) => call(who, "offer_to_buyer", { chat_id, amount_cents });

    expect(await price(9000)).toMatchObject({ refused: true, body: { code: "offer_limit_open" } });
    await call(seller, "respond_to_offer", { offer_id: chat_id, action: "reject" });
    expect(await price(9000, buyer)).toMatchObject({ refused: true, body: { code: "not_recipient" } });
    expect(await price(10001)).toMatchObject({ refused: true, body: { code: "bad_amount" } });

    expect(await price(9000)).toMatchObject({
      refused: false,
      body: { offer: { amount_cents: 9000, status: "pending" } },
    });
    const { body } = await call(buyer, "get_chat", { chat_id, mark_read: true });
    expect(body.offers.map((o: { amount_cents: number }) => o.amount_cents)).toEqual([8000, 9000]);
    expect(body.chat.latest_offer).toMatchObject({ amount_cents: 9000, created_by: "seller" });
  });
});
