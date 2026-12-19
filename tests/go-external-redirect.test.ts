// THI-4574 Phase 1 PR 6 — the external branch of `/go/:id` (spec rev 2 §5;
// THI-4575 T2/F3 binding). DB-backed + real HTTP (same harness as the
// THI-3117 redirect tests), skipped without Postgres or before PR 1's
// external_listings DDL lands. Item-first precedence itself is pinned by
// the existing THI-3117 matrix (tests/tracking.test.ts) — this file proves
// the ADDED branch and the F3 reason matrix.
//
// T2 pins covered here:
//   - external active|stale → 302 to source_url VERBATIM (no utm params,
//     target never stored/logged — only external_click_out rows land);
//   - removed|blocked → 404 + click_out_404/external_missing;
//   - click-time THI-3146 discipline: http://, wrong-host, userinfo and
//     registry-less-source URLs all fail closed with external_missing;
//   - id unknown to BOTH tables → item_missing (shape unchanged);
//   - external_missing never feeds the availability watermark (item_id NULL
//     ⇒ the watermark's item_id IS NOT NULL filter excludes it, and the
//     reason is in NON_AVAILABILITY_404_REASONS).
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import express, { type Server } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";

import { asyncHandler } from "../src/oauth.js";
import { goRedirect, goRateLimit, resetGoLimiter } from "../src/go-redirect.js";
import { NON_AVAILABILITY_404_REASONS } from "../src/tracking-events.js";

const connectionString = process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

// Presence of BOTH the DB and PR 1's external DDL — module scope (skipIf
// evaluates at collection time).
const available = await (async () => {
  try {
    const pgmod = await import("pg");
    const probe = new pgmod.Client({ connectionString });
    await probe.connect();
    const r = await probe.query("SELECT to_regclass('external_listings') IS NOT NULL AS present");
    await probe.end();
    return r.rows[0]!.present === true;
  } catch {
    return false;
  }
})();

describe.skipIf(!available)("/go external branch (THI-4574 §5, T2/F3)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  let n = 0;
  const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

  /** Seed one external listing; returns its row id. */
  async function seedListing(opts: { status?: string; sourceUrl?: string; sourceId?: string } = {}): Promise<string> {
    const status = opts.status ?? "active";
    const res = await db.query(
      `INSERT INTO external_listings (source_id, external_id, source_url, title, price_cents, currency, observed_at, status, blocked_reason)
       VALUES ($1, $2, $3, $4, 10000, 'USD', now(), $5, $6) RETURNING id`,
      [
        opts.sourceId ?? "reverb",
        `fx-${++n}`,
        opts.sourceUrl ?? `https://reverb.com/item/${n}?utm_spam=1`,
        `External ${n}`,
        status,
        status === "blocked" ? "tos_hold" : null, // schema: set iff blocked
      ],
    );
    return res.rows[0]!.id as string;
  }

  async function latestEvent(type: string): Promise<pg.QueryResult> {
    return db.query(`SELECT * FROM tracking_events WHERE type = $1 ORDER BY ts DESC LIMIT 1`, [type]);
  }

  beforeAll(async () => {
    const pgmod = await import("pg");
    db = new pgmod.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(new URL("../db/schema.sql", import.meta.url).pathname, "utf8"));
    const app = express();
    app.get("/go/:itemId", goRateLimit, asyncHandler(goRedirect));
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    const addr = server.address() as { port: number };
    base = `http://127.0.0.1:${addr.port}`;
  });

  beforeEach(async () => {
    // Repo reset pattern (orders.test.ts): TRUNCATE with CASCADE — plain
    // DELETE hits leftover orders FK rows from other files on a shared dev
    // DB. Serial execution (THI-1005 lock) means files never interleave.
    await db.query(
      "TRUNCATE tracking_events, items, sellers, external_listings, external_sync_runs RESTART IDENTITY CASCADE",
    );
    resetGoLimiter();
    process.env.GO_RATE_LIMIT_PER_MIN = "5000";
  });

  afterAll(async () => {
    consoleLog.mockRestore();
    await db.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("active external listing → 302 to source_url verbatim (no utm params) + external_click_out row", async () => {
    const id = await seedListing({ sourceUrl: "https://reverb.com/item/42?utm_spam=1" });
    const res = await fetch(`${base}/go/${id}?query_id=${randomUUID()}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    // Verbatim target — no attribution params appended on the external branch.
    expect(res.headers.get("location")).toBe("https://reverb.com/item/42?utm_spam=1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const ev = await latestEvent("external_click_out");
    expect(ev.rows).toHaveLength(1);
    // F2: the click row carries ONLY the external listing — no item, seller
    // or query refs, even when a query_id was supplied on the request.
    expect(ev.rows[0]!.external_listing_id).toBe(id);
    expect(ev.rows[0]!.item_id).toBeNull();
    expect(ev.rows[0]!.seller_id).toBeNull();
    expect(ev.rows[0]!.query_id).toBeNull();
    expect(ev.rows[0]!.reason).toBeNull();
  });

  it("stale external listing still 302s (T2: active|stale only)", async () => {
    const id = await seedListing({ status: "stale" });
    const res = await fetch(`${base}/go/${id}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`https://reverb.com/item/${n}?utm_spam=1`);
  });

  it.each(["removed", "blocked"])("%s external listing → 404 + external_missing, no redirect", async (status) => {
    const id = await seedListing({ status });
    const res = await fetch(`${base}/go/${id}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    const ev = await db.query(
      `SELECT * FROM tracking_events WHERE type = 'click_out_404' ORDER BY ts DESC LIMIT 1`,
    );
    expect(ev.rows[0]!.reason).toBe("external_missing");
    // F3: item/seller NULL (no first-party parties); the schema keeps
    // external_listing_id NULL on 404 rows — the reason class is the record.
    expect(ev.rows[0]!.item_id).toBeNull();
    expect(ev.rows[0]!.seller_id).toBeNull();
    expect(ev.rows[0]!.external_listing_id).toBeNull();
    expect(await latestEvent("external_click_out")).toHaveProperty("rows.length", 0);
  });

  it.each([
    ["http://reverb.com/item/1", "not https"],
    ["https://evil.example/item/1", "host outside the registry allow-list"],
    ["https://user:pass@reverb.com/item/1", "userinfo"],
    ["https://reverb.com/" + "a".repeat(2100), "> 2048 chars"],
  ])("click-time THI-3146: %s (%s) → 404 external_missing, never a redirect", async (url) => {
    const id = await seedListing({ sourceUrl: url });
    const res = await fetch(`${base}/go/${id}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    const ev = await db.query(
      `SELECT reason FROM tracking_events WHERE type = 'click_out_404' ORDER BY ts DESC LIMIT 1`,
    );
    expect(ev.rows[0]!.reason).toBe("external_missing");
  });

  it("registry-less source_id fails closed (external_missing)", async () => {
    const id = await seedListing({ sourceId: "gone-from-registry" });
    const res = await fetch(`${base}/go/${id}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    const ev = await db.query(
      `SELECT reason FROM tracking_events WHERE type = 'click_out_404' ORDER BY ts DESC LIMIT 1`,
    );
    expect(ev.rows[0]!.reason).toBe("external_missing");
  });

  it("id unknown to BOTH tables → item_missing (F3: shape unchanged)", async () => {
    const res = await fetch(`${base}/go/${randomUUID()}`, { redirect: "manual" });
    expect(res.status).toBe(404);
    const ev = await db.query(
      `SELECT * FROM tracking_events WHERE type = 'click_out_404' ORDER BY ts DESC LIMIT 1`,
    );
    expect(ev.rows[0]!.reason).toBe("item_missing");
    expect(ev.rows[0]!.item_id).toBeNull();
    expect(ev.rows[0]!.seller_id).toBeNull();
  });

  it("item-first precedence: an items hit never consults the external branch", async () => {
    // Seed a first-party item with a valid shop deep link; the /go flow must
    // behave exactly as in the THI-3117 matrix (302 + attribution params).
    const seller = await db.query(
      `INSERT INTO sellers (api_key_hash, display_name, email, profile) VALUES ($1,$2,$3,$4::jsonb) RETURNING id`,
      ["thg_go1", "go1", "go1@t.dev", JSON.stringify({ shop: { url: "https://shop.example", name: "S" } })],
    );
    const item = await db.query(
      `INSERT INTO items (seller_id, title, price_cents, status, attributes) VALUES ($1,$2,1000,'active',$3::jsonb) RETURNING id`,
      [seller.rows[0]!.id, "First-party", JSON.stringify({ external_url: "https://shop.example/p/1" })],
    );
    const itemId = item.rows[0]!.id as string;
    const res = await fetch(`${base}/go/${itemId}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("https://shop.example/p/1");
    expect(res.headers.get("location")).toContain("utm_source=thingery.dev");
    const ev = await latestEvent("click_out");
    expect(ev.rows[0]!.item_id).toBe(itemId);
    expect(await latestEvent("external_click_out")).toHaveProperty("rows.length", 0);
  });

  it("T3/F3: external_missing never feeds the availability watermark", async () => {
    // The watermark (src/sync/click404.ts) filters type='click_out_404' AND
    // reason IN (item_missing, item_not_live, no_external_url,
    // external_url_invalid) AND item_id IS NOT NULL. Assert the emitter-side
    // pin AND the row shape the filter relies on.
    expect(NON_AVAILABILITY_404_REASONS).toContain("external_missing");
    const id = await seedListing({ status: "removed" });
    await fetch(`${base}/go/${id}`, { redirect: "manual" });
    const feedable = await db.query(
      `SELECT count(*)::int AS n FROM tracking_events
       WHERE type = 'click_out_404' AND reason = 'external_missing' AND item_id IS NOT NULL`,
    );
    expect(feedable.rows[0]!.n).toBe(0);
  });

  it("T4: /go never stores or logs the target URL", async () => {
    const url = "https://reverb.com/item/777?utm_spam=1";
    const id = await seedListing({ sourceUrl: url });
    consoleLog.mockClear();
    await fetch(`${base}/go/${id}`, { redirect: "manual" });
    // No log line carries the target; no table row carries it.
    for (const call of consoleLog.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("reverb.com/item/777");
    }
    const ev = await db.query(
      `SELECT count(*)::int AS n FROM tracking_events
       WHERE external_listing_id = $1 AND details::text LIKE '%reverb.com%'`,
      [id],
    );
    expect(ev.rows[0]!.n).toBe(0);
  });
});
