// THI-4798 (spec THI-4797 §"Required change"): the MCP `search_items` bounded
// external read — the same read, gating and degradation semantics as the web
// chat wiring (THI-4763 §D5), asserted through the registered MCP tool:
// (a) unfiltered q returns external rows from a seeded fixture;
// (b) condition/price (and the MCP-only attributes/shipping_tier/conditions
//     filters) ⇒ NO `external` key (F2: external rows carry no condition
//     grade, no FX-normalized price, no attributes, no shipping profile);
// (c) injected DB failure ⇒ first-party-only response, no throw (F5);
// (d) bounded projection — never source_url/external_id/description/images;
// plus the load-bearing key order (`results` serializes before `external`)
// and the tool-description contract (cap documented, filter honesty stated).

import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const { embedText } = vi.hoisted(() => ({ embedText: vi.fn() }));
vi.mock("../src/embed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/embed.js")>()),
  embedText,
}));

import { pool } from "../src/db.js";
import { registerTools } from "../src/tools.js";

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

interface Captured {
  config: { description?: string; inputSchema: z.ZodRawShape };
  handler: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
}

function searchTool(): Captured {
  const registered = new Map<string, Captured>();
  registerTools(
    {
      registerTool(name: string, config: Captured["config"], handler: Captured["handler"]) {
        registered.set(name, { config, handler });
      },
    },
    { seller: null },
  );
  return registered.get("search_items") as Captured;
}

const tool = searchTool();
const inputSchema = z.object(tool.config.inputSchema);

async function callSearch(args: Record<string, unknown>): Promise<{ res: { isError?: boolean }; payload: Record<string, unknown>; text: string }> {
  // The real MCP flow applies the schema defaults (currency "EUR", limit 10)
  // at validation time; direct handler calls must pass them explicitly (same
  // convention as tests/search-items-conditions.test.ts).
  const res = await tool.handler({ currency: "EUR", limit: 10, ...args });
  const text = res.content[0].text;
  return { res, payload: JSON.parse(text) as Record<string, unknown>, text };
}

const FUZZ_IDS = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
];

async function insertListing(db: pg.Client, id: string, title: string, observedAt: string, status: string, description?: string): Promise<void> {
  await db.query(
    `INSERT INTO external_listings (id, source_id, external_id, source_url, title, description, price_cents, currency, observed_at, status, category)
     VALUES ($1::uuid, 'ebay', $1::text, 'https://www.ebay.example/itm/' || $1::text, $2, $5, 4500, 'EUR', $3, $4, 'search-external-test')`,
    [id, title, observedAt, status, description ?? null],
  );
}

describe.skipIf(!available)("search_items external read (DB)", () => {
  let db: pg.Client;

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(new URL("../db/schema.sql", import.meta.url).pathname, "utf8"));
    await db.query("TRUNCATE external_listings CASCADE");
    // Category-scoped fixture row set: the MCP handler rejects unknown
    // categories with a typed error before searchItems, so the category
    // test below needs a real one.
    await db.query(
      `INSERT INTO categories (name, description, attribute_definitions)
       VALUES ('search-external-test', 'search external test category', '[]') ON CONFLICT (name) DO NOTHING`,
    );
    // Four active "fuzz" rows: proves the server-side cap (CHAT_EXTERNAL_LIMIT
    // = 3, fixed inside external/chat-read.ts — reused, never widened here).
    await insertListing(db, FUZZ_IDS[0], "Fuzz Pedal", "2026-12-20T10:00:00Z", "active");
    await insertListing(db, FUZZ_IDS[1], "Vintage Fuzz", "2026-12-19T10:00:00Z", "active");
    await insertListing(db, FUZZ_IDS[2], "Fuzz Face", "2026-12-18T10:00:00Z", "active");
    await insertListing(db, FUZZ_IDS[3], "Fuzz four", "2026-12-17T10:00:00Z", "active");
    await insertListing(db, "55555555-5555-4555-8555-555555555555", "Fuzz removed", "2026-12-16T10:00:00Z", "removed");
    await insertListing(
      db,
      "66666666-6666-4666-8666-666666666666",
      "Guitar pedal",
      "2026-12-20T11:00:00Z",
      "active",
      "classic fuzz circuit, silicon transistors",
    );
  });

  afterAll(async () => {
    // Leave the shared test database as we found it — later files assert
    // exact row counts on external_listings.
    await db.query("TRUNCATE external_listings CASCADE");
    await db.query("DELETE FROM categories WHERE name = 'search-external-test'");
    await db.end();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    embedText.mockReset();
  });

  it("(a) an unfiltered q search carries external rows from the fixture, capped at 3", async () => {
    embedText.mockResolvedValue(null);
    const { res, payload } = await callSearch({ q: "fuzz" });
    expect(res.isError).toBeFalsy();
    expect(Array.isArray(payload.results)).toBe(true);
    const external = payload.external as Array<Record<string, unknown>>;
    expect(Array.isArray(external)).toBe(true);
    expect(external.length).toBe(3); // CHAT_EXTERNAL_LIMIT — four active rows seeded
    expect(external.every((r) => typeof r.id === "string" && r.source_id === "ebay")).toBe(true);
    expect(external.every((r) => typeof r.price_cents === "number")).toBe(true);
  });

  it("(a) an unfiltered category search carries external rows too", async () => {
    embedText.mockResolvedValue(null);
    const { res, payload } = await callSearch({ category: "search-external-test" });
    expect(res.isError).toBeFalsy();
    expect(Array.isArray(payload.external)).toBe(true);
    expect((payload.external as unknown[]).length).toBeGreaterThan(0);
  });

  it("(d) the external projection is bounded — never source_url/external_id/description/images", async () => {
    embedText.mockResolvedValue(null);
    const { payload } = await callSearch({ q: "fuzz" });
    const external = payload.external as Array<Record<string, unknown>>;
    expect(external.length).toBeGreaterThan(0);
    const allowed = new Set(["id", "source_id", "title", "price_cents", "currency", "observed_at", "location", "condition"]);
    for (const row of external) {
      for (const key of Object.keys(row)) expect(allowed.has(key)).toBe(true);
      expect(row).not.toHaveProperty("source_url");
      expect(row).not.toHaveProperty("external_id");
      expect(row).not.toHaveProperty("description");
      expect(row).not.toHaveProperty("images");
    }
  });

  it("(d) description-only matches surface without the description ever entering the result (F3)", async () => {
    embedText.mockResolvedValue(null);
    const { payload } = await callSearch({ q: "silicon transistors" });
    const external = payload.external as Array<Record<string, unknown>>;
    expect(external.map((r) => r.id)).toEqual(["66666666-6666-4666-8666-666666666666"]);
    for (const row of external) expect(row).not.toHaveProperty("description");
  });

  it("key order is load-bearing: `results` serializes before `external` in the raw text", async () => {
    embedText.mockResolvedValue(null);
    const { text } = await callSearch({ q: "fuzz" });
    expect(text.indexOf('"results"')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('"external"')).toBeGreaterThan(text.indexOf('"results"'));
  });

  it.each([
    ["condition", { condition: "new" }],
    ["conditions", { conditions: ["good"] }],
    ["min_price_cents", { min_price_cents: 100 }],
    ["max_price_cents", { max_price_cents: 900 }],
    ["attributes", { attributes: { size: 43 } }],
    ["shipping_tier", { shipping_tier: "parcel" }],
  ] as Array<[string, Record<string, unknown>]>)("(b) a %s filter ⇒ NO external key (first-party only, F2)", async (_label, extra) => {
    embedText.mockResolvedValue(null);
    const { res, payload } = await callSearch({ q: "fuzz", ...extra });
    expect(res.isError).toBeFalsy();
    expect(payload).not.toHaveProperty("external");
    expect(Array.isArray(payload.results)).toBe(true);
  });

  it("(b) a filter-only search (no q/category) never reads external either", async () => {
    embedText.mockResolvedValue(null);
    const { payload } = await callSearch({ condition: "new" });
    expect(payload).not.toHaveProperty("external");
  });

  it("(c) an injected external-read DB failure degrades to first-party-only — HTTP-shape result, no error (F5)", async () => {
    embedText.mockResolvedValue(null);
    const realQuery = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation(((text: unknown, params?: unknown) => {
      if (typeof text === "string" && text.includes("FROM external_listings")) {
        return Promise.reject(new Error("injected external-read failure"));
      }
      return realQuery(text as string, params as never) as never;
    }) as typeof pool.query);
    const { res, payload } = await callSearch({ q: "fuzz" });
    spy.mockRestore();
    expect(res.isError).toBeFalsy(); // degraded read, never an error
    expect(payload).not.toHaveProperty("external");
    expect(Array.isArray(payload.results)).toBe(true);
  });

  it("the description documents the external array, the 3-row cap, and the filter honesty rule", () => {
    expect(tool.config.description).toContain("`external`");
    expect(tool.config.description).toContain("up to 3");
    expect(tool.config.description).toContain("no source URLs");
    expect(tool.config.description).toContain("return first-party results only");
  });

  it("the input schema is unchanged — external is output-only, existing callers unaffected", () => {
    expect(Object.keys(inputSchema.shape)).toEqual([
      "q", "category", "condition", "conditions", "min_price_cents", "max_price_cents",
      "currency", "shipping_tier", "attributes", "limit", "offset",
    ]);
  });
});
