// External listings — DDL guard regression (THI-4574 Phase 1 spec rev 2 §4,
// Security verdict THI-4575 T3; rollout PR 1). Proves the external schema
// loads on a live database (twice — the migration block must be idempotent
// under double migrate), every new CHECK fires on its illegal shape, every
// legal state-machine state is accepted, and the FK postures behave as the
// spec states (click rows CASCADE on listing delete — the THI-4575 F1
// regression: SET NULL would fail the required-NOT-NULL CHECK on the
// FK-action's own UPDATE and make parent deletion impossible). DB-backed,
// skip-guarded without Postgres (CI runs it); applies db/schema.sql itself
// — all statements are idempotent CREATE ... IF NOT EXISTS / guarded DO
// blocks.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

describe.skipIf(!available)("external listings schema — DDL guards (THI-4574 spec rev 2 §4, THI-4575 T3)", () => {
  let db: pg.Client;
  const runTag = Math.random().toString(36).slice(2, 10);
  let sellerId = "";
  let itemId = "";

  // Minimal legal listing row; tests override fields per case.
  async function insertListing(over: Record<string, unknown> = {}): Promise<pg.QueryResult> {
    const row = {
      source_id: "reverb",
      external_id: "ext-1",
      source_url: "https://reverb.com/item/12345",
      title: "Fender Stratocaster 1998",
      price_cents: 54900,
      currency: "EUR",
      condition: "good",
      price_basis: "fixed",
      ends_at: null as Date | null,
      observed_at: new Date(),
      status: "active",
      ...over,
    };
    return db.query(
      `INSERT INTO external_listings
         (source_id, external_id, source_url, title, price_cents, currency, condition, price_basis, ends_at, observed_at, status, blocked_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [row.source_id, row.external_id, row.source_url, row.title, row.price_cents,
       row.currency, row.condition, row.price_basis, row.ends_at, row.observed_at,
       row.status, row.blocked_reason ?? null],
    );
  }

  async function insertClick(over: Record<string, unknown> = {}): Promise<void> {
    const row = {
      type: "external_click_out",
      external_listing_id: null as string | null,
      item_id: null as string | null,
      query_id: null as string | null,
      reason: null as string | null,
      ...over,
    };
    await db.query(
      `INSERT INTO tracking_events (type, external_listing_id, item_id, query_id, reason)
       VALUES ($1,$2,$3,$4,$5)`,
      [row.type, row.external_listing_id, row.item_id, row.query_id, row.reason],
    );
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    const schema = readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8");
    await db.query(schema);
    // Idempotency (THI-4575 T3): the file must apply cleanly twice — the
    // type/reason widenings and the named-guard additions are guarded DO
    // blocks, so a second pass over an already-widened database is a no-op.
    await db.query(schema);
    // First-party fixture: impression/click_out rows legally require a real
    // item_id, so the symmetry-guard cases fire external_id_null_check rather
    // than the pre-existing click_item_check (CHECK evaluation order).
    const s = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', $2) RETURNING id`,
      [`thi4574-${runTag}@example.test`, "External Schema Test Shop"]);
    sellerId = s.rows[0].id;
    const i = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents) VALUES ($1, $2, 100) RETURNING id`,
      [sellerId, `External schema fixture ${runTag}`]);
    itemId = i.rows[0].id;
  });

  afterAll(async () => {
    // Listing deletes cascade their click rows; delete in FK-safe order regardless.
    await db.query(`DELETE FROM tracking_events WHERE external_listing_id IS NOT NULL
                      AND external_listing_id IN (SELECT id FROM external_listings WHERE source_id LIKE 'thi4574%')`);
    await db.query(`DELETE FROM external_listings WHERE source_id LIKE 'thi4574%'`);
    await db.query(`DELETE FROM external_sync_runs WHERE source_id LIKE 'thi4574%'`);
    await db.query(`DELETE FROM tracking_events WHERE item_id = $1`, [itemId]);
    await db.query(`DELETE FROM items WHERE id = $1`, [itemId]);
    await db.query(`DELETE FROM sellers WHERE id = $1`, [sellerId]);
    await db.end();
  });

  it("accepts every legal listing shape across the state machine", async () => {
    for (const [status, blocked_reason] of [
      ["active", null],
      ["stale", null],
      ["removed", null],
      ["blocked", "prohibited_item"],
    ] as const) {
      const r = await insertListing({
        source_id: "thi4574-states",
        external_id: `ext-${status}`,
        status,
        blocked_reason: blocked_reason ?? null,
      });
      expect(r.rows).toHaveLength(1);
    }
  });

  it("keeps first-party tracking shapes working unchanged", async () => {
    // existing 404 reasons still accepted, incl. the widened external_missing.
    await insertClick({ type: "click_out_404", reason: "item_missing" });
    await db.query(`DELETE FROM tracking_events WHERE type = 'click_out_404' AND reason = 'item_missing'
                      AND external_listing_id IS NULL AND item_id IS NULL AND query_id IS NULL`);
    await insertClick({ type: "click_out_404", reason: "external_missing" });
    await db.query(`DELETE FROM tracking_events WHERE type = 'click_out_404' AND reason = 'external_missing'`);
    // reason stays 404-only (existing rule intact; item_id set so the
    // pre-existing click_item_check is satisfied and reason_null_check fires).
    await expect(insertClick({ type: "click_out", reason: "item_missing", item_id: itemId }))
      .rejects.toThrow(/reason_null/);
  });

  it.each([
    ["external_click_out without a listing", { external_listing_id: null }],
    ["external_click_out carrying an item", { item_id: "00000000-0000-0000-0000-000000000000" }],
    ["external_click_out carrying a query", { query_id: "00000000-0000-0000-0000-000000000000" }],
  ])("rejects %s", async (_label, over) => {
    // No real listing row is needed: the NOT NULL / no-item guards fire
    // before FK resolution would.
    await expect(insertClick(over)).rejects.toThrow(/external_(id_required|no_item)_check/);
  });

  it("rejects an external_listing_id on a non-external type (symmetry guard, THI-4575 F2)", async () => {
    const l = await insertListing({ source_id: "thi4574-guard", external_id: "ext-guard" });
    const listingId = l.rows[0].id;
    await expect(insertClick({ type: "query", external_listing_id: listingId })).rejects.toThrow(/external_id_null_check/);
    await expect(insertClick({ type: "impression", item_id: itemId, external_listing_id: listingId }))
      .rejects.toThrow(/external_id_null_check/);
    await expect(insertClick({ type: "click_out", item_id: itemId, external_listing_id: listingId }))
      .rejects.toThrow(/external_id_null_check/);
    await expect(insertClick({ type: "click_out_404", reason: "item_missing", external_listing_id: listingId }))
      .rejects.toThrow(/external_id_null_check/);
    // A legal external_click_out against the real row passes, then cascade-cleans.
    await insertClick({ external_listing_id: listingId });
    const left = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM tracking_events WHERE external_listing_id = $1`, [listingId]);
    expect(left.rows[0].n).toBe("1");
    await db.query(`DELETE FROM external_listings WHERE id = $1`, [listingId]);
    const after = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM tracking_events WHERE external_listing_id = $1`, [listingId]);
    expect(after.rows[0].n).toBe("0");
  });

  it("cascades click rows on listing delete instead of erroring (THI-4575 F1/T3)", async () => {
    const l = await insertListing({ source_id: "thi4574-cascade", external_id: "ext-cascade" });
    const listingId = l.rows[0].id;
    await insertClick({ external_listing_id: listingId });
    await insertClick({ external_listing_id: listingId });
    // The F1 regression: this DELETE must succeed — SET NULL would fail the
    // external_id_required_check on the FK action's own UPDATE.
    await db.query(`DELETE FROM external_listings WHERE id = $1`, [listingId]);
    const gone = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM tracking_events WHERE external_listing_id = $1`, [listingId]);
    expect(gone.rows[0].n).toBe("0");
  });

  it.each([
    ["blocked without blocked_reason", { status: "blocked", blocked_reason: null }],
    ["blocked_reason on a non-blocked row", { status: "active", blocked_reason: "oops" }],
    ["unknown status value", { status: "archived", blocked_reason: null }],
    ["unknown condition value", { condition: "acceptable" }],
  ])("external_listings rejects %s", async (_label, over) => {
    await expect(insertListing({ source_id: "thi4574-reject", external_id: `x-${Math.random()}`, ...over })).rejects.toThrow();
  });

  it("accepts auction/big-int shapes the old INTEGER would cap", async () => {
    const r = await insertListing({
      source_id: "thi4574-big", external_id: "ext-big",
      price_cents: 21_500_000_000, price_basis: "auction", ends_at: new Date(),
    });
    expect(r.rows).toHaveLength(1);
  });

  it("enforces the (source_id, external_id) uniqueness gate", async () => {
    await insertListing({ source_id: "thi4574-uniq", external_id: "ext-uniq" });
    await expect(insertListing({ source_id: "thi4574-uniq", external_id: "ext-uniq" })).rejects.toThrow(/source_external_uniq/);
  });

  it("external_sync_runs: outcome nullable while running, trigger enum enforced", async () => {
    const r = await db.query<{ id: string }>(
      `INSERT INTO external_sync_runs (source_id, trigger) VALUES ('thi4574-run','manual') RETURNING id`);
    expect(r.rows).toHaveLength(1);
    await expect(db.query(
      `INSERT INTO external_sync_runs (source_id, trigger) VALUES ('thi4574-run','cron')`)).rejects.toThrow();
    await expect(db.query(
      `INSERT INTO external_sync_runs (source_id, trigger, outcome) VALUES ('thi4574-run','manual','ok-nope')`)).rejects.toThrow();
  });
});
