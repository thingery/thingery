// THI-3706 P2 spec §5.1 (P3-b): the EXPOSURE INVARIANT — the three PayPal
// settings columns are never projected to any public/buyer surface. The only
// render sites are the three order pay surfaces (later slices) and the
// seller's own settings screen (src/routes.ts).
//
// Two layers, because neither alone is sufficient:
// 1. STATIC grep over all of src/: the column names may only appear in the
//    spec-sanctioned render/reader files (the allowlist below). Any future
//    public projection that selects these columns fails here at CI time —
//    the invariant is enforced at the source, not per-surface.
// 2. HTTP payload snapshots against real surfaces (get_item / search_items /
//    get_seller_summary over anonymous /mcp, plus the public item page incl.
//    its JSON-LD block) with a seeded seller whose handle is set: every
//    payload is asserted NON-vacuous (it must contain the item/seller
//    identity) and must NOT contain the handle in any casing.
//
// Layer 2 is DB-backed (skips without Postgres — CI runs it); it seeds its
// own rows and deletes exactly those. No TRUNCATE.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import crypto from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import { mcpRoutes } from "../src/mcp-gate.js";
import { RateLimiter } from "../src/rate-limit.js";
import { itemPage } from "../src/web-pages.js";
import { asyncHandler } from "../src/oauth.js";
import { listenLocal } from "./listen-local.js";

const COLUMNS = ["paypal_me_username", "paypal_me_country", "paypal_commercial_attested_at"] as const;
// THI-3709 verdict Q3 (verified at review, pinned here): no `SELECT *` from
// sellers anywhere — every projection is an explicit column list, which is
// what keeps the exposure invariant enforceable at all.
const SELECT_STAR_SELLERS = /select\s+\*\s+from\s+sellers/i;

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...srcFiles(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

describe("PayPal settings exposure invariant (THI-3706 §5.1) — static grep", () => {
  it("the three columns appear ONLY where no projection can leak them", () => {
    const srcDir = join(__dirname, "..", "src");
    // The spec-sanctioned render/reader sites (THI-3706 §5.1 + §5.2):
    // routes.ts — the owner-only settings route (P3-b; the seller's own
    //   settings screen is a sanctioned render site).
    // paypal-direct.ts — column names only in DOC COMMENTS (the predicate's
    //   attestedAt input); the module is pure and performs no I/O at all.
    // P3-d pay-surface readers (§5.2): each SELECTs the columns only to feed
    //   the ONE predicate or the minted URL; every one destructures them OUT
    //   of whatever it returns, so no projection can leak:
    // order-flow.ts — create_order offer row + the getOrderView pay arm
    //   (get_order/create_order payloads); web-pages.ts — the capability
    //   page's widened query (username is URL-interpolated, never text);
    //   items.ts — getPublicItem's get_item join; tools.ts — itemToPublic
    //   destructures them out before emitting paypal_direct_available;
    //   db.ts — ItemRow type declarations only (no queries).
    const allowlist = [
      join(srcDir, "routes.ts"),
      join(srcDir, "paypal-direct.ts"),
      join(srcDir, "order-flow.ts"),
      join(srcDir, "web-pages.ts"),
      join(srcDir, "items.ts"),
      join(srcDir, "tools.ts"),
      join(srcDir, "db.ts"),
    ];
    for (const column of COLUMNS) {
      const offenders = srcFiles(srcDir).filter((f) => readFileSync(f, "utf8").includes(column));
      expect(offenders.filter((f) => !allowlist.includes(f)), `${column} must never be referenced outside the allowlist`).toEqual([]);
    }
    // Sanity: the migration itself names the columns (the grep list above is
    // not vacuous) and lives outside src/ by construction.
    const schema = readFileSync(join(__dirname, "..", "db", "schema.sql"), "utf8");
    for (const column of COLUMNS) expect(schema).toContain(column);
  });

  it("no `SELECT * FROM sellers` anywhere in src/ (explicit column lists only)", () => {
    const offenders = srcFiles(join(__dirname, "..", "src")).filter((f) => SELECT_STAR_SELLERS.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// HTTP payload snapshots (DB-backed).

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

const HANDLE = "ExposureProbe"; // stored form, mixed case on purpose
// The title must NOT contain the handle as a substring (it would make the
// handle-absence assertion vacuously false); the probe marker is independent.
const ITEM_TITLE = `Probe camera kit ${crypto.randomBytes(3).toString("hex")}`;

function rpc(method: string, params: Record<string, unknown>, id: number): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

/** Extracts the first JSON-RPC message from a (possibly SSE) response body. */
function rpcBody(text: string): any {
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice("data: ".length) : text);
}

describe.skipIf(!available)("PayPal settings exposure invariant — HTTP payload snapshots", () => {
  let server: Server;
  let baseUrl = "";
  let db: pg.Client;
  let sellerId = "";
  let itemId = "";
  const runTag = crypto.randomBytes(4).toString("hex");

  async function postMcp(tool: string, args: Record<string, unknown>): Promise<{ status: number; bodyText: string; body: any }> {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: rpc("tools/call", { name: tool, arguments: args }, 1),
    });
    const bodyText = await res.text();
    return { status: res.status, bodyText, body: rpcBody(bodyText) };
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    // Idempotent across crashed runs: clear leftovers by email before seeding.
    await db.query("DELETE FROM sellers WHERE email = $1", [`thi3706x-${runTag}@example.test`]);
    const seller = await db.query<{ id: string }>(
      `INSERT INTO sellers (display_name, email, paypal_me_username, paypal_me_country, paypal_commercial_attested_at)
       VALUES ('Exposure Probe Seller', $1, $2, 'IT', now()) RETURNING id`,
      [`thi3706x-${runTag}@example.test`, HANDLE],
    );
    sellerId = seller.rows[0].id;
    const item = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, description, category, condition, price_cents, currency, location, shipping_tier, photo_required, status)
       VALUES ($1, $2, 'A probe listing for the exposure invariant.', 'cameras', 'good', 12300, 'EUR', 'Dublin', 'parcel', false, 'active')
       RETURNING id`,
      [sellerId, ITEM_TITLE],
    );
    itemId = item.rows[0].id;

    const app = express();
    app.set("trust proxy", 1);
    app.use(mcpRoutes({ authedLimiter: new RateLimiter(1000, 60_000), anonLimiter: new RateLimiter(1000, 60_000) }));
    app.get("/item/:id", asyncHandler(itemPage));
    server = await listenLocal(app);
    const address = server.address();
    if (typeof address === "object" && address) baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    // Delete exactly what this suite seeded (item cascades from seller).
    await db.query("DELETE FROM sellers WHERE id = $1", [sellerId]);
    await db.end().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Non-vacuous + handle-absent: the payload must prove it carries the
   *  probed entity, then must not contain the handle in ANY casing. */
  function expectNoHandle(bodyText: string, marker: string, what: string): void {
    expect(bodyText.includes(marker), `${what} payload is non-vacuous (contains ${marker})`).toBe(true);
    expect(bodyText.toLowerCase().includes(HANDLE.toLowerCase()), `${what} payload must not contain the handle`).toBe(false);
  }

  it("anonymous get_seller_summary exposes no PayPal handle", async () => {
    const { status, bodyText } = await postMcp("get_seller_summary", { seller_id: sellerId });
    expect(status).toBe(200);
    expectNoHandle(bodyText, "Exposure Probe Seller", "get_seller_summary");
  });

  it("anonymous get_item exposes no PayPal handle", async () => {
    const { status, bodyText } = await postMcp("get_item", { id: itemId });
    expect(status).toBe(200);
    expectNoHandle(bodyText, ITEM_TITLE, "get_item");
  });

  it("anonymous search_items exposes no PayPal handle", async () => {
    const { status, bodyText } = await postMcp("search_items", { q: ITEM_TITLE });
    expect(status).toBe(200);
    // Keyword fallback finds the seeded row without embeddings; the item id
    // proves the payload actually carried the listing.
    expectNoHandle(bodyText, itemId, "search_items");
  });

  it("public item page (incl. its JSON-LD block) exposes no PayPal handle", async () => {
    const res = await fetch(`${baseUrl}/item/${itemId}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expectNoHandle(html, ITEM_TITLE, "item page HTML");
    const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    expect(ldMatch, "item page embeds a JSON-LD block").toBeTruthy();
    expect(ldMatch![1].toLowerCase().includes(HANDLE.toLowerCase())).toBe(false);
  });
});
