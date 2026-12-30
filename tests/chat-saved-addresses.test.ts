// Ordering to a saved address from the chat (docs/specs/saved-addresses.md): the model gets the
// label, city and country, never the name, street or postal code. DB-backed.

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/address-verification.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/address-verification.js")>();
  return { ...actual, verifyOrderAddress: vi.fn() };
});
import { verifyOrderAddress } from "../src/address-verification.js";
import { chatTurn, decodeOrderPayload, executeTool, normalizeOrderArgs, TOOLS } from "../src/chat.js";
import type { SellerRow } from "../src/db.js";
import { orderCreateLimiter } from "../src/order-flow.js";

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
const ID = "11111111-1111-4111-8111-111111111111";

describe("create_order's address_id in the chat", () => {
  it("is offered with the tool that lists the addresses", () => {
    const tool = (name: string) => TOOLS.find((entry) => entry.function.name === name)!.function;
    expect(tool("list_addresses")).toBeDefined();
    expect(tool("create_order").parameters.properties).toHaveProperty("address_id");
  });

  it("must be an id, and never comes with a typed address", () => {
    const typed = { name: "A", line1: "B", city: "C", postal_code: "D", country: "IT" };
    expect(normalizeOrderArgs("create_order", { item_id: ID, address_id: ID })).toEqual({
      ok: true,
      args: { item_id: ID, address_id: ID },
    });
    expect(normalizeOrderArgs("create_order", { item_id: ID, address_id: "Home" }).ok).toBe(false);
    expect(normalizeOrderArgs("create_order", { item_id: ID, address_id: ID, shipping_address: typed }).ok).toBe(false);
  });
});

describe.skipIf(!available)("ordering to a saved address (DB)", () => {
  let db: pg.Client;
  const tag = crypto.randomBytes(4).toString("hex");
  const secrets = ["Bee Secretname", "Via Nascosta 9", "Scala Z", "98765"];
  let n = 0;
  let seller: SellerRow;
  let buyer: SellerRow;
  let item = "";
  let home = "";
  /** Everything sent to the model in the test. */
  let sent = "";

  const account = async (label: string) =>
    (
      await db.query<SellerRow>("INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3) RETURNING *", [
        `thg_${tag}-${label}-${n}`,
        label,
        `${tag}-${label}-${n}@example.test`,
      ])
    ).rows[0];
  const saveAddress = async (owner: SellerRow, label: string) =>
    (
      await db.query<{ id: string }>(
        `INSERT INTO account_addresses (account_id, label, name, line1, line2, city, postal_code, country)
         VALUES ($1, $2, $3, $4, $5, 'Milano', $6, 'IT') RETURNING id`,
        [owner.id, label, ...secrets],
      )
    ).rows[0].id;
  const orders = async () =>
    (await db.query("SELECT id, shipping_address FROM orders WHERE item_id = $1", [item])).rows;
  /** One turn where the model asks for the order and then answers. */
  const askToOrder = (args: Record<string, unknown>) => {
    const script = [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "create_order", arguments: JSON.stringify(args) } }],
      },
      { role: "assistant", content: "Please confirm." },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        sent += init.body;
        return new Response(JSON.stringify({ choices: [{ message: script.shift() }] }), { status: 200 });
      }),
    );
    return chatTurn([], "Send it to my place", buyer);
  };
  const expectNoStreet = (text: string) => secrets.forEach((secret) => expect(text).not.toContain(secret));

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    vi.stubEnv("LLM_API_KEY", "test");
    orderCreateLimiter.reset();
    vi.mocked(verifyOrderAddress).mockReset().mockResolvedValue({ kind: "not_checked" });
    n += 1;
    sent = "";
    seller = await account("seller");
    buyer = await account("buyer");
    home = await saveAddress(buyer, "Home");
    item = (
      await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, currency, status, shipping_tier)
         VALUES ($1, 'Lamp', 5000, 300, 'EUR', 'active', 'parcel') RETURNING id`,
        [seller.id],
      )
    ).rows[0].id;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("lists only what the user recognizes an address by", async () => {
    const listed = await executeTool("list_addresses", {}, buyer);
    expect(listed).toMatchObject({ count: 1, addresses: [{ id: home, label: "Home", city: "Milano", country: "IT" }] });
    expectNoStreet(JSON.stringify(listed));
    expect(await executeTool("list_addresses", {}, seller)).toEqual({ count: 0, addresses: [] });
    await expect(executeTool("list_addresses", {}, null)).rejects.toThrow("not logged in");
  });

  it("names the address on the card and copies it into the order once confirmed", async () => {
    const turn = await askToOrder({ item_id: item, address_id: home });
    expect(turn.confirm!.summary).toContain("\nShip to Home (Milano, IT)");
    expect(decodeOrderPayload(turn.confirm!.op)).toEqual({ address_id: home });
    expect(await orders()).toEqual([]);

    const done = await chatTurn([], `chat-confirm ${turn.confirm!.token}`, buyer);
    expect(done.text).toContain("Order placed");
    const [order] = await orders();
    expect(order.shipping_address).toMatchObject({ name: secrets[0], line1: secrets[1], line2: secrets[2], postal_code: secrets[3] });
    const used = await db.query("SELECT last_used_at FROM account_addresses WHERE id = $1", [home]);
    expect(used.rows[0].last_used_at).not.toBeNull();
    const view = await executeTool("get_order", { order_id: order.id }, buyer);
    expectNoStreet(sent + turn.confirm!.summary + done.text + JSON.stringify(view));
  });

  it("says when the carrier suggests a correction, and confirming keeps the saved one", async () => {
    const suggestion = { name: secrets[0], line1: secrets[1], city: "Milano", postal_code: secrets[3], country: "IT" };
    vi.mocked(verifyOrderAddress).mockResolvedValue({ kind: "suggested", suggestion, checkedAt: new Date().toISOString() });
    const turn = await askToOrder({ item_id: item, address_id: home });
    expect(turn.confirm!.summary).toContain("confirming ships to it as saved");
    expect(decodeOrderPayload(turn.confirm!.op)).toEqual({ address_id: home, verification_choice: "keep_original" });

    // The check forgot the suggestion and made it again: nothing is ordered, and the reply has no street.
    const done = await chatTurn([], `chat-confirm ${turn.confirm!.token}`, buyer);
    expect(done.text).toContain("Nothing was ordered");
    expect(await orders()).toEqual([]);
    expectNoStreet(sent + turn.confirm!.summary + done.text);
  });

  it("refuses an address of someone else, or one deleted before confirming", async () => {
    const foreign = await saveAddress(seller, "Theirs");
    const refused = await askToOrder({ item_id: item, address_id: foreign });
    expect(refused.confirm).toBeUndefined();
    expect(sent).toContain("saved address was not found");

    const turn = await askToOrder({ item_id: item, address_id: home });
    await db.query("DELETE FROM account_addresses WHERE id = $1", [home]);
    const done = await chatTurn([], `chat-confirm ${turn.confirm!.token}`, buyer);
    expect(done.text).toContain("no longer exists");
    expect(await orders()).toEqual([]);
  });

  it("leaves the address out for local pickup, and can't turn a label into a link", async () => {
    await db.query("UPDATE account_addresses SET label = '[Home](https://evil.test)' WHERE id = $1", [home]);
    expect((await askToOrder({ item_id: item, address_id: home })).confirm!.summary).not.toMatch(/\]\(/);
    await db.query("UPDATE items SET shipping_tier = 'local' WHERE id = $1", [item]);
    expect((await askToOrder({ item_id: item, address_id: home })).confirm!.summary).not.toContain("Ship to");
  });
});
