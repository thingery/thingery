// Finding and showing listings from other marketplaces: src/external/search.ts, chat-read.ts and
// the get_external_listing tool. DB part self-skips without a test database.

import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CHAT_EXTERNAL_LIMIT, EXTERNAL_DESCRIPTION_MAX, readExternalListing, searchExternalForChat, searchExternalPage,
  sourceConditionWords,
} from "../src/external/chat-read.js";
import { searchWords } from "../src/external/search.js";
import { registerTools } from "../src/tools.js";

describe("searchWords", () => {
  it.each([
    ["Nike shoes", ["nike", "shoes"]],
    ["a case for the iPhone", ["case", "iphone"]],
    ["guitar guitar", ["guitar"]],
    ["fuzz%_\\\\ (.*)", ["fuzz"]],
    ["the", ["the"]],
    ["%", []],
  ])("%s", (q, words) => expect(searchWords(q)).toEqual(words));

  it("is bounded", () => {
    expect(searchWords(Array.from({ length: 50 }, (_, i) => `w${i}`).join(" "))).toHaveLength(8);
  });
});

describe("sourceConditionWords", () => {
  it.each([
    ["ebay", "3000", "Used"],
    ["ebay", "7000", "For parts or not working"],
    ["ebay", "9999", undefined],
    ["reverb", "3000", undefined],
    ["reverb", "very-good", "very-good"],
    ["ebay", null, undefined],
  ])("%s %s", (source, raw, words) => expect(sourceConditionWords(source, raw)).toBe(words));

  it("knows every eBay code we import", () => {
    const registry = readFileSync(new URL("../src/external/registry.json", import.meta.url), "utf8");
    const codes = [...registry.matchAll(/"(\d{4})": "(?:new|like_new|very_good|good|fair|poor)"/g)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) expect(sourceConditionWords("ebay", code), code).toBeDefined();
  });
});

const connectionString = 
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";
const available = await (async () => {
  const probe = new pg.Client({ connectionString, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
    return true;
  } catch {
    return false;
  } finally {
    await probe.end().catch(() => {});
  }
})();

describe.skipIf(!available)("external listings (DB)", () => {
  let db: pg.Client;
  let next = 0;

  async function insert(title: string, extra: Record<string, unknown> = {}): Promise<string> {
    next += 1;
    const row: Record<string, unknown> = {
      source_id: "ebay",
      external_id: `x${next}`,
      source_url: `https://www.ebay.example/itm/${next}`,
      title,
      price_cents: 10_000,
      // Later rows are newer, so only relevance can put an earlier one first.
      observed_at: new Date(Date.UTC(2026, 11, 1, 0, next)).toISOString(),
      ...extra,
    };
    const columns = Object.keys(row);
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO external_listings (${columns.join(", ")})
       VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
      Object.values(row),
    );
    return rows[0].id;
  }
  const titles = async (input: Parameters<typeof searchExternalForChat>[0]) =>
    (await searchExternalForChat(input)).map((row) => row.title);

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(new URL("../db/schema.sql", import.meta.url).pathname, "utf8"));
    await db.query("TRUNCATE external_listings CASCADE");
  });
  afterAll(async () => {
    await db.query("TRUNCATE external_listings CASCADE");
    await db.end();
  });

  it("matches the words in any order, not the exact phrase", async () => {
    await insert("Trek Road Racing Bike 54cm");
    expect(await titles({ q: "bike road" })).toEqual(["Trek Road Racing Bike 54cm"]);
    expect(await titles({ q: "bike mountain" })).toEqual([]);
  });

  it("puts the item before parts and accessories for it, in several languages", async () => {
    await insert("Apple iPhone 12 128 GB");
    await insert("Batteria per iPhone 12");
    await insert("Schutzhülle für iPhone 12");
    await insert("Funda iPhone 12");
    expect((await titles({ q: "iphone 12" }))[0]).toBe("Apple iPhone 12 128 GB");
  });

  it("keeps accessories first come when they are what was asked for", async () => {
    expect((await titles({ q: "funda iphone" }))[0]).toBe("Funda iPhone 12");
  });

  it("puts a title that names the item before one that only holds the letters", async () => {
    await insert("Lamp, brass, 1960s");
    await insert("Clamp-on monitor arm");
    expect(await titles({ q: "lamp" })).toEqual(["Lamp, brass, 1960s", "Clamp-on monitor arm"]);
  });

  it("does not match inside a word of the description", async () => {
    await insert("Drum rack", { description: "with two clamps" });
    expect(await titles({ q: "lamp" })).not.toContain("Drum rack");
    expect(await titles({ q: "clamps" })).toContain("Drum rack");
  });

  it("lets a word name the category", async () => {
    await insert("Nike Air Zoom 42", { category: "shoes" });
    await insert("Nike wall clock", { category: "other" });
    expect(await titles({ q: "nike shoes" })).toEqual(["Nike Air Zoom 42"]);
  });

  it("puts the category that a word names first", async () => {
    await insert("Vintage film cameras lot", { category: "cameras" });
    await insert("Camera module", { category: "phones" });
    expect((await titles({ q: "cameras" }))[0]).toBe("Vintage film cameras lot");
    expect(await titles({ q: "camera" })).toEqual(["Vintage film cameras lot", "Camera module"]);
  });

  it("honors condition and price, only in the currency asked for", async () => {
    await insert("Walkman cheap", { price_cents: 2_000, condition: "fair" });
    await insert("Walkman dear", { price_cents: 90_000, condition: "new" });
    await insert("Walkman dollars", { price_cents: 2_000, currency: "USD" });
    expect(await titles({ q: "walkman", max_price_cents: 5_000 })).toEqual(["Walkman cheap"]);
    expect(await titles({ q: "walkman", max_price_cents: 5_000, currency: "usd" })).toEqual(["Walkman dollars"]);
    expect(await titles({ q: "walkman", min_price_cents: 5_000 })).toEqual(["Walkman dear"]);
    expect(await titles({ q: "walkman", conditions: ["new", "like_new"] })).toEqual(["Walkman dear"]);
  });

  it("pages without repeating and says when there is no more", async () => {
    for (let i = 0; i < CHAT_EXTERNAL_LIMIT + 2; i += 1) await insert(`Gramophone ${i}`);
    const first = await searchExternalPage({ q: "gramophone" });
    const second = await searchExternalPage({ q: "gramophone", offset: CHAT_EXTERNAL_LIMIT });
    expect([first.listings.length, first.hasMore]).toEqual([CHAT_EXTERNAL_LIMIT, true]);
    expect([second.listings.length, second.hasMore]).toEqual([2, false]);
    expect(new Set([...first.listings, ...second.listings].map((row) => row.id)).size).toBe(CHAT_EXTERNAL_LIMIT + 2);
  });

  describe("get_external_listing", () => {
    type Handler = (args: { id: string }) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
    const tools = new Map<string, Handler>();
    registerTools(
      { registerTool: (name: string, _config: unknown, handler: Handler) => tools.set(name, handler) } as unknown as McpServer,
      { seller: null },
    );
    const show = async (id: string) => {
      const res = await tools.get("get_external_listing")!({ id });
      return { isError: res.isError, text: res.content[0].text, body: JSON.parse(res.content[0].text) };
    };

    it("shows photos and a bounded description without an account, and never the source URL", async () => {
      const id = await insert("Typewriter", {
        description: "é".repeat(EXTERNAL_DESCRIPTION_MAX + 5),
        images: ["https://img.example/1.jpg", "http://img.example/2.jpg", "javascript:alert(1)"],
        source_condition: "3000",
      });
      const { isError, text, body } = await show(id);
      expect(isError).toBeFalsy();
      expect(body.listing).toMatchObject({
        id, title: "Typewriter", price_cents: 10_000, currency: "EUR", condition: "good", source_condition: "Used",
        images: ["https://img.example/1.jpg"], description_truncated: true, content_provenance: "external_marketplace",
      });
      expect([...body.listing.description]).toHaveLength(EXTERNAL_DESCRIPTION_MAX);
      expect(body.listing.go_url).toMatch(new RegExp(`/go/${id}$`));
      expect(body.listing.page_url).toMatch(new RegExp(`/external/${id}$`));
      expect(text).not.toContain("ebay.example");
      expect(text).not.toContain("source_url");
      expect(text).not.toContain("external_id");
    });

    it("hides removed and blocked listings, and unknown ids", async () => {
      const removed = await insert("Gone", { status: "removed" });
      const blocked = await insert("Blocked", { status: "blocked", blocked_reason: "secret reason" });
      for (const id of [removed, blocked, "99999999-9999-4999-8999-999999999999"]) {
        const { isError, body } = await show(id);
        expect(isError).toBe(true);
        expect(body.code).toBe("not_found");
        expect(await readExternalListing(id)).toBeNull();
      }
    });
  });
});
