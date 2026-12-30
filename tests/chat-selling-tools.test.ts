// "Ask Thingery" for sellers: a price suggestion and the order of a listing's photos. The rules
// live in src/price-suggestion.ts and src/item-photos.ts, with their own tests. DB-backed.

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { executeTool } from "../src/chat.js";
import type { SellerRow } from "../src/db.js";
import { imageMutationLimiter } from "../src/item-photos.js";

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

describe.skipIf(!available)("chat selling tools (DB)", () => {
  let db: pg.Client;
  // Letters only: a word of digits would read as part of a model number.
  const word = `zq${[...crypto.randomBytes(8)].map((byte) => String.fromCharCode(97 + (byte % 26))).join("")}`;
  let seller: SellerRow;
  let other: SellerRow;

  const account = async (label: string) =>
    (
      await db.query<SellerRow>("INSERT INTO sellers (api_key_hash, display_name) VALUES ($1, $2) RETURNING *", [
        `thg_${word}-${label}`,
        label,
      ])
    ).rows[0];
  const list = async (owner: SellerRow, price: number, images: string[] = ["/img/items/a.jpg"]) =>
    (
      await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, currency, status, images)
         VALUES ($1, $2, $3, 'EUR', 'active', $4) RETURNING id`,
        [owner.id, `${word} camera`, price, images],
      )
    ).rows[0].id;
  const run = (name: string, args: Record<string, unknown>, as: SellerRow | null = seller) =>
    executeTool(name, args, as) as Promise<Record<string, any>>;

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));
    seller = await account("seller");
    other = await account("other");
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(() => imageMutationLimiter.reset());

  it("suggests a price from other people's listings, without links the chat can't show", async () => {
    expect((await run("suggest_price", { q: word })).suggestion).toBeNull();
    for (const price of [8000, 9000, 10000, 11000, 12000]) await list(other, price);
    await list(seller, 900000);

    const found = await run("suggest_price", { q: word });
    expect(found).toMatchObject({ comparables_count: 5, suggestion: { median_cents: 10000, currency: "EUR" } });
    expect(JSON.stringify(found)).not.toContain("http");
    expect((await run("suggest_price", { q: word }, null)).comparables_count).toBe(6);
  });

  it("refuses what the model got wrong before reading anything", async () => {
    for (const wrong of [{}, { q: "x" }, { q: word, condition: "mint" }, { q: word, currency: "euros" }]) {
      expect(await run("suggest_price", wrong)).toEqual({ error: expect.stringContaining("suggest_price:") });
    }
    expect((await run("suggest_price", { q: word, category: "no-such-category" })).error).toContain("unknown category");
  });

  it("puts the photos in another order by position", async () => {
    const id = await list(seller, 5000, ["/img/items/a.jpg", "/img/items/b.jpg", "/img/items/c.jpg"]);
    const images = async () => (await db.query("SELECT images FROM items WHERE id = $1", [id])).rows[0].images;

    expect(await run("reorder_item_images", { item_id: id, order: [3, 1, 2] })).toMatchObject({ reordered: true, photos: 3 });
    const cover = ["/img/items/c.jpg", "/img/items/a.jpg", "/img/items/b.jpg"];
    expect(await images()).toEqual(cover);

    for (const order of [[1, 2], [1, 1, 2], [0, 1, 2], [1, 2, 4], ["1", 2, 3], "3,1,2", undefined]) {
      expect((await run("reorder_item_images", { item_id: id, order })).error).toContain("3 photos");
    }
    expect((await run("reorder_item_images", { item_id: id, order: [2, 1, 3] }, other)).error).toBe("not found or not yours");
    await expect(run("reorder_item_images", { item_id: id, order: [2, 1, 3] }, null)).rejects.toThrow("not logged in");
    expect(await images()).toEqual(cover);
  });
});
