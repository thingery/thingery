// "Ask Thingery" for sellers: a price suggestion and the order of a listing's photos. The rules
// live in src/price-suggestion.ts and src/item-photos.ts, with their own tests. DB-backed.

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chatTurn, executeTool } from "../src/chat.js";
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

  describe("showing and deleting photos", () => {
    const A = "/img/items/a.jpg";
    const B = "https://photos.example/b.jpg";
    const C = "/img/items/c.jpg";
    let sent = "";
    const images = async (id: string) => (await db.query("SELECT images FROM items WHERE id = $1", [id])).rows[0].images;
    /** One turn where the model calls these tools and then answers. */
    const turn = (calls: [string, Record<string, unknown>][], as: SellerRow | null = seller) => {
      const script = [
        {
          role: "assistant",
          content: null,
          tool_calls: calls.map(([name, args], i) => ({
            id: `c${i}`,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          })),
        },
        { role: "assistant", content: "Here." },
      ];
      sent = "";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: { body: string }) => {
          sent += init.body;
          return new Response(JSON.stringify({ choices: [{ message: script.shift() }] }), { status: 200 });
        }),
      );
      return chatTurn([], "the photos of my camera", as);
    };
    const confirm = (token: string, as = seller) => chatTurn([], `chat-confirm ${token}`, as);

    beforeEach(() => vi.stubEnv("LLM_API_KEY", "test"));
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it("shows them to the owner, and the model gets only how many", async () => {
      const id = await list(seller, 5000, [A, B, C]);
      expect((await turn([["show_item_photos", { item_id: id }]])).photos).toEqual([A, B, C]);
      expect(sent).toContain('\\"photos\\":3');
      expect(sent).not.toContain("photos.example");
      expect((await turn([["reorder_item_images", { item_id: id, order: [3, 2, 1] }]])).photos).toEqual([C, B, A]);

      expect(await turn([["show_item_photos", { item_id: id }]], other)).not.toHaveProperty("photos");
      expect(await turn([["show_item_photos", { item_id: id }]], null)).not.toHaveProperty("photos");
      expect(await turn([["show_item_photos", { item_id: "camera" }]])).not.toHaveProperty("photos");
    });

    it("deletes the photo on the card, even if the order changed meanwhile", async () => {
      const id = await list(seller, 5000, [A, B, C]);
      const held = await turn([["show_item_photos", { item_id: id }], ["remove_item_image", { item_id: id, position: 2 }]]);
      expect(held.confirm).toMatchObject({ photo: { url: B, position: 2, count: 3, hides_listing: false } });
      expect(held.confirm!.summary).toContain("Delete photo 2 of 3");
      expect(held).not.toHaveProperty("photos");
      expect(await images(id)).toEqual([A, B, C]);

      await run("reorder_item_images", { item_id: id, order: [2, 1, 3] });
      expect(await confirm(held.confirm!.token)).toMatchObject({ text: expect.stringContaining("Photo deleted"), photos: [A, C] });
      expect(await images(id)).toEqual([A, C]);
      // The card can't be used twice, nor by someone else.
      expect((await confirm(held.confirm!.token)).text).toContain("nothing was deleted");
      const next = await turn([["remove_item_image", { item_id: id, position: 1 }]]);
      expect((await confirm(next.confirm!.token, other)).text).toContain("nothing was deleted");
      expect(await images(id)).toEqual([A, C]);
    });

    it("warns when the listing would leave search", async () => {
      const id = await list(seller, 5000, [A]);
      await db.query("UPDATE items SET photo_required = true WHERE id = $1", [id]);
      const held = await turn([["remove_item_image", { item_id: id, position: 1 }]]);
      expect(held.confirm!.photo).toMatchObject({ count: 1, hides_listing: true });
      expect(held.confirm!.summary).toContain("hidden from search");
      const done = await confirm(held.confirm!.token);
      expect(done.text).toContain("hidden from search");
      expect(done).not.toHaveProperty("photos");
    });

    it("never makes a card for a wrong position or another seller's listing", async () => {
      const id = await list(seller, 5000, [A, C]);
      for (const position of [0, 3, 1.5, "1", undefined]) {
        expect((await turn([["remove_item_image", { item_id: id, position }]])).confirm).toBeUndefined();
      }
      expect((await turn([["remove_item_image", { item_id: id, position: 1 }]], other)).confirm).toBeUndefined();
      expect((await turn([["remove_item_image", { item_id: id, position: 1 }]], null)).confirm).toBeUndefined();
      expect((await run("remove_item_image", { item_id: id, position: 1 })).error).toContain("confirmation card");
      expect(await images(id)).toEqual([A, C]);
    });

    it("counts toward the hourly limit of photo changes", async () => {
      const id = await list(seller, 5000, [A, C]);
      const held = await turn([["remove_item_image", { item_id: id, position: 1 }]]);
      for (let i = 0; i < 60; i++) imageMutationLimiter.allow(`seller:${seller.id}`);
      expect((await confirm(held.confirm!.token)).text).toContain("Too many photo changes");
      expect(await images(id)).toEqual([A, C]);
    });
  });
});
