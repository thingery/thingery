// suggest_price: the range similar items ask for. DB-backed; self-skips without a test database.

import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { searchExternalForChat } from "../src/external/chat-read.js";
import { MIN_COMPARABLES, suggestPrice } from "../src/price-suggestion.js";
import { registerTools } from "../src/tools.js";

const connectionString =
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";
const available = await (async () => {
  const probe = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
  try {
    await probe.connect();
    return true;
  } catch {
    return false;
  } finally {
    await probe.end().catch(() => {});
  }
})();

describe.skipIf(!available)("suggest_price (DB)", () => {
  let db: pg.Client;
  let next = 0;

  async function external(title: string, euros: number, extra: Record<string, unknown> = {}) {
    next += 1;
    const row: Record<string, unknown> = {
      source_id: "ebay",
      external_id: `p${next}`,
      source_url: `https://www.ebay.example/itm/${next}`,
      title,
      price_cents: euros * 100,
      observed_at: "2026-12-20T10:00:00Z",
      ...extra,
    };
    const columns = Object.keys(row);
    await db.query(
      `INSERT INTO external_listings (${columns.join(", ")})
       VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
      Object.values(row),
    );
  }
  const phones = async () => {
    for (const euros of [100, 150, 200, 250, 300]) await external("Apple iPhone 12 64GB", euros);
  };
  const ask = (extra: Partial<Parameters<typeof suggestPrice>[0]> = {}) =>
    suggestPrice({ q: "iphone 12", currency: "EUR", ...extra });

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(new URL("../db/schema.sql", import.meta.url).pathname, "utf8"));
  });
  beforeEach(async () => {
    await db.query("TRUNCATE external_listings, items, sellers RESTART IDENTITY CASCADE");
  });
  afterAll(async () => {
    await db.query("TRUNCATE external_listings, items, sellers RESTART IDENTITY CASCADE");
    await db.end();
  });

  it("gives the middle half, the median and examples", async () => {
    await phones();
    const result = await ask();
    expect(result).toMatchObject({
      suggestion: { min_cents: 15_000, max_cents: 25_000, median_cents: 20_000, currency: "EUR" },
      comparables_count: 5,
      basis: "asking_prices",
    });
    expect(result!.examples[0]).toMatchObject({ title: "Apple iPhone 12 64GB", price_cents: 20_000 });
    expect(result!.examples[0].url).toMatch(/\/external\/[0-9a-f-]{36}$/);
    expect(result!.note).toContain("not sold ones");
    expect(JSON.stringify(result)).not.toContain("ebay.example");
  });

  it("counts only the same thing: no accessories, other models, auctions, other currencies or removed ones", async () => {
    await phones();
    await external("Funda iPhone 12", 5);
    await external("Schutzhülle für iPhone 12", 6);
    await external("Apple iPhone 11 128GB", 90);
    await external("Apple iPhone 12 64GB", 1, { price_basis: "auction" });
    await external("Apple iPhone 12 64GB", 1, { currency: "USD" });
    await external("Apple iPhone 12 64GB", 1, { status: "removed" });
    await external("Phone", 1, { description: "better than an iphone 12" });
    expect((await ask())!.comparables_count).toBe(5);
  });

  it("suggests nothing with too few, and says so", async () => {
    for (let i = 1; i < MIN_COMPARABLES; i += 1) await external("Apple iPhone 12", 200);
    const result = await ask();
    expect(result).toMatchObject({ suggestion: null, comparables_count: MIN_COMPARABLES - 1 });
    expect(result!.note).toContain("Too few");
    expect(await ask({ q: "%%" })).toMatchObject({ suggestion: null, comparables_count: 0 });
  });

  it("gives no price for an accessory: the titles are phones sold with one", async () => {
    for (let i = 0; i < 6; i += 1) await external("Apple iPhone 12 + funda", 200);
    const result = await ask({ q: "funda iphone 12" });
    expect(result).toMatchObject({ suggestion: null, comparables_count: 0, examples: [] });
    expect(result!.note).toContain("accessories");
  });

  it("says when the range is too wide to mean one item", async () => {
    for (const euros of [10, 20, 200, 800, 900]) await external("Apple iPhone 12", euros);
    expect((await ask())!.note).toContain("wide");
  });

  it("compares the condition with the grades next to it, and the category", async () => {
    await phones();
    for (let i = 0; i < 5; i += 1) await external("Apple iPhone 12", 900, { condition: "new", category: "phones" });
    expect((await ask({ condition: "good" }))!.comparables_count).toBe(5);
    expect((await ask({ category: "phones" }))!.suggestion?.median_cents).toBe(90_000);
    expect(await ask({ category: "no-such-category" })).toBeNull();
  });

  it("counts our own visible listings, but not the caller's or hidden ones", async () => {
    await phones();
    const seller = async (name: string) =>
      (
        await db.query<{ id: string }>(
          "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3) RETURNING id",
          [`hash-${name}`, name, `${name}@t.dev`],
        )
      ).rows[0].id;
    const me = await seller("me");
    const other = await seller("other");
    const photo = ["https://cdn.example/1.jpg"];
    const item = (sellerId: string, images: string[], status = "active") =>
      db.query(
        "INSERT INTO items (seller_id, title, price_cents, images, status) VALUES ($1, 'iPhone 12', 20000, $2, $3)",
        [sellerId, images, status],
      );
    await item(other, photo);
    await item(other, []);
    await item(other, photo, "sold");
    await item(me, photo);
    expect((await ask())!.comparables_count).toBe(7);
    const mine = await ask({ sellerId: me });
    expect(mine!.comparables_count).toBe(6);
    expect(mine!.examples.some((example) => example.url.includes("/item/"))).toBe(true);
  });

  it("answers through the tool without an account", async () => {
    await phones();
    type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
    const tools = new Map<string, Handler>();
    registerTools(
      { registerTool: (name: string, _config: unknown, handler: Handler) => tools.set(name, handler) } as unknown as McpServer,
      { seller: null },
    );
    const call = async (args: Record<string, unknown>) =>
      JSON.parse((await tools.get("suggest_price")!(args)).content[0].text);
    expect((await call({ q: "iphone 12", currency: "EUR" })).suggestion.median_cents).toBe(20_000);
    expect((await call({ q: "iphone 12", currency: "EUR", category: "nope" })).code).toBe("unknown_category");
  });

  it("the search also reads a number as whole: iPhone 12 before iPhone 11 128 GB", async () => {
    await external("Apple iPhone 11 128GB", 90);
    await external("Mobile Apple iPhone 12", 200, { observed_at: "2026-12-01T10:00:00Z" });
    expect((await searchExternalForChat({ q: "iphone 12" }))[0].title).toBe("Mobile Apple iPhone 12");
  });
});
