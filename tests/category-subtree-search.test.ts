// THI-612 PR-2 — subtree-scoped category filters + rolled-up counts:
// searchItems/searchWanted match a slug's full subtree (self ∪ descendants,
// depth-independent: the sanctioned depth-3 edge fashion → shoes → sneakers
// must be reachable from 'fashion'), leaf filters stay exactly-self, unknown
// slugs match nothing (tool layer keeps the typed unknown_category error —
// covered in tests/categories.test.ts), filters compose with q and
// attributes, and listCategories reports rolled-up active-listing counts on
// parents (own + subtree) and own counts on leaves with a stable order.
// DB-backed; skips when no Postgres is reachable so bare `npm test` stays
// green locally (same convention as categories/category-tree tests).

import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { embedText } = vi.hoisted(() => ({ embedText: vi.fn() }));
vi.mock("../src/embed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/embed.js")>()),
  embedText,
}));

import { listCategories, searchItems } from "../src/items.js";
import { createWanted, searchWanted } from "../src/wanted.js";

delete process.env.EMBED_API_KEY; // keyword-leg parity: no embeddings in these tests

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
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

describe.skipIf(!available)("subtree category filters + rolled-up counts (THI-612 PR-2)", () => {
  let client: pg.Client;
  let sellerId: string;
  let buyerId: string;
  const EMAIL = `subtree-pr2-${randomUUID()}@t.dev`;
  // Synthetic two-hop subtree for exact rolled-up counts (fresh slugs → no
  // interference from other fixtures on the shared database).
  const SYNTHETIC = ["sub2root", "sub2mid", "sub2leaf"];

  /** Feed-visible active item in `category` (title doubles as the search handle). */
  async function seedItem(title: string, category: string, attributes: Record<string, unknown> = {}) {
    await client.query(
      `INSERT INTO items (seller_id, title, price_cents, category, attributes, images, status)
       VALUES ($1, $2, 1000, $3, $4::jsonb, ARRAY['https://img.example.com/subtree.jpg'], 'active')`,
      [sellerId, title, category, JSON.stringify(attributes)],
    );
  }

  const titles = async (filters: Parameters<typeof searchItems>[0]) =>
    (await searchItems({ limit: 50, ...filters })).map((r) => r.title).sort();

  beforeAll(async () => {
    client = new pg.Client({ connectionString });
    await client.connect();
    embedText.mockResolvedValue(null); // keyword-leg parity: no embeddings in these tests
    // Converge the registry to the canonical seed tree (idempotent; also
    // guarantees sneakers sits under shoes for the depth-3 assertions,
    // regardless of which test file ran before this one).
    await client.query(readFileSync(schemaPath, "utf8"));
    await client.query("TRUNCATE intent_matches, buyer_intents, items RESTART IDENTITY CASCADE");
    ({ rows: [{ id: sellerId }] } = await client.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email)
       VALUES ('thg_subtree_pr2', 'subtree-pr2', $1) RETURNING id`,
      [EMAIL],
    ));
    buyerId = sellerId; // wanted posts just need a valid sellers.id as buyer

    // Real seed tree: fashion → shoes → sneakers (depth 3), clothing is
    // fashion's other child, electronics is a different tree entirely.
    await seedItem("sub2 dept item", "fashion");
    await seedItem("sub2 shoes item", "shoes");
    await seedItem("sub2 sneakers item", "sneakers", { size_eu: 43 });
    await seedItem("sub2 clothing item", "clothing");
    await seedItem("sub2 outside item", "electronics");

    // Synthetic subtree: 1 dept-assigned + 2 mid + 3 leaf items, so the
    // rolled-up expectations are exact: root 6, mid 5, leaf 3.
    await client.query(
      `INSERT INTO categories (name, description, attribute_definitions, parent) VALUES
         ('sub2root', 'PR2 test subtree root', '[]', NULL),
         ('sub2mid', 'PR2 test subtree mid', '[]', 'sub2root'),
         ('sub2leaf', 'PR2 test subtree leaf', '[]', 'sub2mid')
       ON CONFLICT (name) DO NOTHING`,
    );
    await seedItem("sub2 root own", "sub2root");
    await seedItem("sub2 mid a", "sub2mid");
    await seedItem("sub2 mid b", "sub2mid");
    await seedItem("sub2 leaf a", "sub2leaf");
    await seedItem("sub2 leaf b", "sub2leaf");
    await seedItem("sub2 leaf c", "sub2leaf");
  });

  afterAll(async () => {
    // Remove fixtures and converge the registry for later files (same
    // leave-it-converged convention as categories/category-tree tests).
    await client.query(`DELETE FROM sellers WHERE email = $1`, [EMAIL]);
    await client.query(`DELETE FROM wanted_items WHERE buyer_id = $1`, [buyerId]);
    await client.query(`DELETE FROM categories WHERE name = ANY($1::text[])`, [SYNTHETIC]);
    await client.query(readFileSync(schemaPath, "utf8"));
    await client.end();
  });

  // --- search filters: subtree semantics -----------------------------------

  it("parent filter includes descendants at every depth (depth-3 edge reachable)", async () => {
    expect(await titles({ category: "fashion" })).toEqual([
      "sub2 clothing item",
      "sub2 dept item",
      "sub2 shoes item",
      "sub2 sneakers item", // the sanctioned fashion → shoes → sneakers edge
    ]);
    expect(await titles({ category: "shoes" })).toEqual(["sub2 shoes item", "sub2 sneakers item"]);
  });

  it("dept-assigned items still match their own slug; alias resolves to the same subtree", async () => {
    expect(await titles({ category: "electronics" })).toEqual(["sub2 outside item"]);
    expect(await titles({ category: "trainers" })).toEqual(await titles({ category: "sneakers" }));
  });

  it("leaf filter is unchanged: exactly itself, never siblings or the parent's other branches", async () => {
    expect(await titles({ category: "sneakers" })).toEqual(["sub2 sneakers item"]);
    expect(await titles({ category: "clothing" })).toEqual(["sub2 clothing item"]);
  });

  it("unknown slug matches nothing (tool layer rejects it with typed unknown_category)", async () => {
    expect(await titles({ category: "no-such-cat" })).toEqual([]);
  });

  it("composes with q (keyword leg stays inside the subtree) and attribute filters", async () => {
    // q alone would keyword-match nothing outside fashion here, so assert the
    // intersection both ways with an attribute only the sneakers item has.
    expect(await titles({ category: "fashion", attributes: { size_eu: 43 } })).toEqual([
      "sub2 sneakers item",
    ]);
    expect(await titles({ category: "sneakers", q: "sneakers" })).toEqual(["sub2 sneakers item"]);
    // q + subtree + attributes jointly: q narrows, attributes narrow further.
    expect(await titles({ category: "fashion", q: "item", attributes: { size_eu: 43 } })).toEqual([
      "sub2 sneakers item",
    ]);
    // A q that only matches outside the subtree yields an empty intersection.
    expect(await titles({ category: "fashion", q: "outside" })).toEqual([]);
  });

  it("search_wanted parity: fashion reaches a depth-3 sneakers post; leaf stays itself", async () => {
    const sneakersWanted = await createWanted(buyerId, {
      title: "wanted depth3 post",
      category: "sneakers",
    });
    const outsideWanted = await createWanted(buyerId, {
      title: "wanted outside post",
      category: "electronics",
    });
    const idsFor = async (category?: string) =>
      (await searchWanted({ category })).map((r) => r.id).sort();

    expect(await idsFor("fashion")).toEqual([sneakersWanted.id]);
    expect(await idsFor("shoes")).toEqual([sneakersWanted.id]);
    expect(await idsFor("sneakers")).toEqual([sneakersWanted.id]);
    expect(await idsFor("clothing")).toEqual([]);
    expect(await idsFor("electronics")).toEqual([outsideWanted.id]);
  });

  // --- listCategories: rolled-up counts ------------------------------------

  it("parents roll up their subtree, leaves report own counts, ordering rule unchanged", async () => {
    const counts = new Map((await listCategories()).map((c) => [c.name, c.listing_count]));
    expect(counts.get("sub2root")).toBe(6); // 1 own + 2 mid + 3 leaf
    expect(counts.get("sub2mid")).toBe(5); // 2 own + 3 leaf
    expect(counts.get("sub2leaf")).toBe(3); // own only
    expect(counts.get("fashion")).toBe(4); // dept + shoes + sneakers + clothing
    expect(counts.get("sneakers")).toBe(1);
    expect(counts.get("clothing")).toBe(1);
    expect(counts.get("electronics")).toBe(1);

    // Ordering stays (listing_count DESC, name ASC) over the whole list.
    const rows = await listCategories();
    for (let i = 1; i < rows.length; i++) {
      const [prev, curr] = [rows[i - 1], rows[i]];
      expect(prev.listing_count).toBeGreaterThanOrEqual(curr.listing_count);
      if (prev.listing_count === curr.listing_count) {
        expect(prev.name < curr.name).toBe(true);
      }
    }
  });
});
