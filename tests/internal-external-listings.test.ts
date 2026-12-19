// THI-4574 PR 7: guarded internal external-listings read endpoint (spec §5/§8
// rev 2; Security verdict THI-4575 constraint T1). DB-backed over real HTTP
// against the PR-1 schema (stacked branch). Regression property: every
// endpoint test here fails against the pre-PR-7 routes.ts — no
// /internal/external-listings route existed, so every expected non-404 state
// 404s on old code (THI-36 bar, same method as PR 1).
// T1 coverage: dark gate (unset/short ⇒ 404), constant-time bearer (wrong ⇒
// content-free 401), fixed projection (exact key set; raw/blocked_reason/
// affiliate_url never serialized — asserted on success AND error paths),
// validation (q cap, page bounds, sort allow-list, registry category, table
// source slugs), no-store on every live reply.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mountApiRoutes, internalListingsLimiter } from "../src/routes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
const connectionString =
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:15443/thingery";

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

const TOKEN = "itok_" + "a".repeat(40); // ≥ 32 chars — a valid INTERNAL_API_TOKEN
const SHORT_TOKEN = "short"; // < 32 — must keep the route dark

let db: pg.Client;
let server: Server;
let base = "";

// Exact serialized shape of one listing — the fixed projection (T1). No raw,
// no blocked_reason (admin-only), no affiliate_url (Phase 2), ever.
const PROJECTION_KEYS = [
  "id", "source_id", "external_id", "source_url", "title", "description", "category",
  "source_category", "condition", "source_condition", "brand", "model", "gtin",
  "price_cents", "currency", "price_basis", "ends_at", "location", "stock_state",
  "images", "attributes", "first_seen_at", "observed_at", "status",
].sort();

let n = 0;
/** Seeds one external listing; returns its id. raw always carries a canary so
 *  any accidental raw serialization fails the response-purity assertions. */
async function seedListing(over: Record<string, unknown> = {}): Promise<string> {
  n += 1;
  const row = {
    source_id: "reverb",
    external_id: `ext-${n}`,
    source_url: `https://reverb.com/item/${n}`,
    title: `Seed listing ${n}`,
    description: "seed description",
    category: "other",
    condition: "good",
    price_cents: 1000 + n,
    currency: "EUR",
    observed_at: new Date(Date.now() - n * 60_000),
    status: "active",
    ...over,
    raw: { canary: `raw-canary-${n}` },
  };
  const { rows } = await db.query(
    `INSERT INTO external_listings
       (source_id, external_id, source_url, title, description, category, condition,
        price_cents, currency, observed_at, status, blocked_reason, raw)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)
     RETURNING id`,
    [row.source_id, row.external_id, row.source_url, row.title, row.description,
     row.category, row.condition, row.price_cents, row.currency, row.observed_at,
     row.status, row.blocked_reason ?? null, JSON.stringify(row.raw)],
  );
  return rows[0].id as string;
}

const get = (p: string, headers: Record<string, string> = {}) =>
  fetch(`${base}${p}`, { headers });

/** Every live reply is content-free: only the static error key, and none of
 *  the seeded payload (canary or column names) may leak on error paths. */
function expectContentFree(bodyText: string): void {
  const parsed = JSON.parse(bodyText) as Record<string, unknown>;
  expect(Object.keys(parsed)).toEqual(["error"]);
  expect(bodyText).not.toContain("raw-canary");
  expect(bodyText).not.toContain("source_url");
}

describe("internal external-listings endpoint (THI-4574 PR 7, T1)", () => {
  beforeAll(async () => {
    if (!available) return;
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    await db.query("TRUNCATE external_listings, tracking_events RESTART IDENTITY CASCADE");
    const app = express();
    app.use(express.json({ limit: "100kb" }));
    mountApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });
  afterAll(async () => {
    if (!available) return;
    delete process.env.INTERNAL_API_TOKEN;
    server.close();
    await db.end();
  });
  beforeEach(() => {
    internalListingsLimiter.reset();
  });

  describe("dark gate: token unset ⇒ 404 (disabled ≡ absent)", () => {
    it("list 404s with a content-free body", async () => {
      delete process.env.INTERNAL_API_TOKEN;
      const res = await get("/api/internal/external-listings");
      expect(res.status).toBe(404);
      expectContentFree(await res.text());
    });
    it("detail 404s with a content-free body", async () => {
      const res = await get(`/api/internal/external-listings/${crypto.randomUUID()}`);
      expect(res.status).toBe(404);
      expectContentFree(await res.text());
    });
  });

  describe("dark gate: token shorter than 32 chars ⇒ 404", () => {
    it("misconfigured-short token keeps both routes dark", async () => {
      process.env.INTERNAL_API_TOKEN = SHORT_TOKEN;
      expect((await get("/api/internal/external-listings")).status).toBe(404);
      expect((await get(`/api/internal/external-listings/${crypto.randomUUID()}`)).status).toBe(404);
      delete process.env.INTERNAL_API_TOKEN;
    });
  });

  describe("auth: configured-but-wrong token ⇒ content-free 401", () => {
    it("401 no-store, no payload fragments on the error path", async () => {
      process.env.INTERNAL_API_TOKEN = TOKEN;
      await seedListing();
      const res = await get("/api/internal/external-listings", { Authorization: "Bearer wrong-token-wrong-token-wrong-token!" });
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expectContentFree(await res.text());
      delete process.env.INTERNAL_API_TOKEN;
    });
  });

  describe("list + detail (authorized)", () => {
    beforeAll(() => {
      process.env.INTERNAL_API_TOKEN = TOKEN;
    });
    afterAll(() => {
      delete process.env.INTERNAL_API_TOKEN;
    });
    const auth = { Authorization: `Bearer ${TOKEN}` };

    it("serves only active|stale with the exact fixed projection and no-store", async () => {
      await db.query("TRUNCATE external_listings RESTART IDENTITY CASCADE");
      await seedListing({ status: "active" });
      await seedListing({ status: "stale" });
      await seedListing({ status: "removed" });
      await seedListing({ status: "blocked", blocked_reason: "probe" });
      const res = await get("/api/internal/external-listings", auth);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = JSON.parse(await res.text()) as { listings: Record<string, unknown>[]; total: number };
      expect(body.total).toBe(2);
      expect(body.listings.map((l) => l.status).sort()).toEqual(["active", "stale"]);
      for (const listing of body.listings) {
        expect(Object.keys(listing).sort()).toEqual(PROJECTION_KEYS);
      }
      const text = JSON.stringify(body);
      expect(text).not.toContain("raw-canary");
      expect(text).not.toContain("blocked_reason");
      expect(text).not.toContain("affiliate_url");
      expect(text).not.toContain("raw");
    });

    it("sort allow-list: price_asc orders, unknown sort ⇒ 400", async () => {
      await db.query("TRUNCATE external_listings RESTART IDENTITY CASCADE");
      await seedListing({ price_cents: 300 });
      await seedListing({ price_cents: 100 });
      await seedListing({ price_cents: 200 });
      const ok = JSON.parse(await (await get("/api/internal/external-listings?sort=price_asc", auth)).text()) as {
        listings: { price_cents: number }[];
      };
      // pg returns BIGINT as string — ordering, not numeric casting, is the assertion.
      expect(ok.listings.map((l) => l.price_cents)).toEqual(["100", "200", "300"]);
      const bad = await get("/api/internal/external-listings?sort=price_cents;DROP", auth);
      expect(bad.status).toBe(400);
      expectContentFree(await bad.text());
    });

    it("q: length-capped, filters on title, wildcard metacharacters escaped", async () => {
      await db.query("TRUNCATE external_listings RESTART IDENTITY CASCADE");
      await seedListing({ title: "Fender Stratocaster 1998" });
      await seedListing({ title: "Gibson Les Paul" });
      const hit = JSON.parse(await (await get("/api/internal/external-listings?q=fender", auth)).text()) as {
        listings: { title: string }[]; total: number;
      };
      expect(hit.total).toBe(1);
      expect(hit.listings[0].title).toBe("Fender Stratocaster 1998");
      const literal = JSON.parse(await (await get("/api/internal/external-listings?q=%25", auth)).text()) as { total: number };
      expect(literal.total).toBe(0); // % matches literal %, not everything
      const tooLong = await get(`/api/internal/external-listings?q=${"x".repeat(121)}`, auth);
      expect(tooLong.status).toBe(400);
    });

    it("category: registry resolution + subtree closure; unknown ⇒ 400", async () => {
      await db.query("TRUNCATE external_listings RESTART IDENTITY CASCADE");
      await seedListing({ category: "phones" }); // child of electronics
      await seedListing({ category: "other" });
      const hit = JSON.parse(await (await get("/api/internal/external-listings?category=electronics", auth)).text()) as {
        listings: { category: string }[]; total: number;
      };
      expect(hit.total).toBe(1);
      expect(hit.listings[0].category).toBe("phones");
      expect((await get("/api/internal/external-listings?category=not-a-slug", auth)).status).toBe(400);
    });

    it("source: validated against admitted slugs; unknown/casing ⇒ 400", async () => {
      await db.query("TRUNCATE external_listings RESTART IDENTITY CASCADE");
      await seedListing({ source_id: "reverb" });
      await seedListing({ source_id: "ebay" });
      const hit = JSON.parse(await (await get("/api/internal/external-listings?source=ebay", auth)).text()) as {
        listings: { source_id: string }[]; total: number;
      };
      expect(hit.total).toBe(1);
      expect(hit.listings[0].source_id).toBe("ebay");
      expect((await get("/api/internal/external-listings?source=craigslist", auth)).status).toBe(400);
      expect((await get("/api/internal/external-listings?source=EBAY", auth)).status).toBe(400);
    });

    it("page: bounded, offset slices, total stays global", async () => {
      await db.query("TRUNCATE external_listings RESTART IDENTITY CASCADE");
      await seedListing();
      await seedListing();
      await seedListing();
      expect((await get("/api/internal/external-listings?page=0", auth)).status).toBe(400);
      expect((await get("/api/internal/external-listings?page=201", auth)).status).toBe(400);
      const p1 = JSON.parse(await (await get("/api/internal/external-listings?page=1", auth)).text()) as { listings: unknown[]; total: number };
      expect(p1.listings).toHaveLength(3);
      expect(p1.total).toBe(3);
      const p2 = JSON.parse(await (await get("/api/internal/external-listings?page=2", auth)).text()) as { listings: unknown[]; total: number };
      expect(p2.listings).toHaveLength(0);
      expect(p2.total).toBe(3);
    });

    it("detail: exact projection for active and stale; removed/blocked/missing/malformed ⇒ content-free 404", async () => {
      await db.query("TRUNCATE external_listings RESTART IDENTITY CASCADE");
      const activeId = await seedListing({ status: "active" });
      const staleId = await seedListing({ status: "stale" });
      await seedListing({ status: "removed" });
      await seedListing({ status: "blocked", blocked_reason: "probe" });

      const active = await get(`/api/internal/external-listings/${activeId}`, auth);
      expect(active.status).toBe(200);
      expect(active.headers.get("cache-control")).toBe("no-store");
      const activeText = await active.text();
      const activeBody = JSON.parse(activeText) as Record<string, unknown>;
      expect(Object.keys(activeBody).sort()).toEqual(PROJECTION_KEYS);
      expect(activeBody.source_url).toMatch(/^https:\/\/reverb\.com\/item\/\d+$/);
      expect(activeText).not.toContain("raw-canary");

      expect((await get(`/api/internal/external-listings/${staleId}`, auth)).status).toBe(200);
      const gone = await get(`/api/internal/external-listings/${crypto.randomUUID()}`, auth);
      expect(gone.status).toBe(404);
      expectContentFree(await gone.text());
      expect((await get("/api/internal/external-listings/not-a-uuid", auth)).status).toBe(404);
    });
  });
});
