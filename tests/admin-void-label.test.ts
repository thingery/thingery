// D5 admin void-label route tests (label-void spec rev 10 §7 R6 + §10 PR5,
// THI-4124). DB-backed over real HTTP; Shippo faked via a fetch stub (same
// discipline as tests/label-void.test.ts). Covers: the §3.6 gate chain
// (unbooted 404, per-IP limiter 429, auth 401, zod 400), the admin happy
// path (order_event actor admin, refund-id/status-only body, R1 column
// clears), and the service refusals through the admin path (scanned label,
// double void, manual-tracking order, unknown order).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mountApiRoutes, adminAttemptLimiter } from "../src/routes.js";
import { applyTransition, type OrderRow } from "../src/orders.js";
import { buyShippingLabel } from "../src/fulfillment.js";
import { pool } from "../src/db.js";
import { __resetVoidLimiterForTests } from "../src/label-void.js";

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

const RATE = { object_id: "rate_av", provider: "USPS", servicelevel: { name: "Priority" }, amount: "7.20", currency: "EUR" };
let txSeq = 0;

/** Shippo stub (trimmed from tests/label-void.test.ts): purchase + tracker +
 *  refund + track-poll endpoints; counts calls so refusals can be asserted
 *  call-free. opts.trackStatus drives the guard-3 live poll. */
function shippoStub(opts: { trackStatus?: string; refund?: { id?: string; status?: string } } = {}) {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (!u.includes("api.goshippo.com")) return realFetch(url, init); // local test server passes through
    const method = init?.method ?? "GET";
    calls.push(`${method} ${u}`);
    if (u.endsWith("/shipments") && method === "POST") {
      return new Response(JSON.stringify({ object_id: "shp_av", status: "SUCCESS", rates: [RATE] }), { status: 200 });
    }
    if (/\/rates\/[^/]+$/.test(u) && method === "GET") {
      return new Response(JSON.stringify(RATE), { status: 200 });
    }
    if (u.endsWith("/transactions") && method === "POST") {
      txSeq += 1;
      return new Response(
        JSON.stringify({ object_id: `tx_av_${txSeq}`, status: "SUCCESS", label_url: "https://shippo.test/labels/av.pdf", tracking_number: `AV${String(txSeq).padStart(4, "0")}` }),
        { status: 200 },
      );
    }
    if (u.endsWith("/tracks") && method === "POST") throw new Error("tracker registration down");
    if (u.endsWith("/refunds") && method === "POST") {
      return new Response(JSON.stringify({ object_id: opts.refund?.id ?? "re_av", status: opts.refund?.status ?? "queued" }), { status: 200 });
    }
    if (/\/tracks\/[^/]+\/[^/]+$/.test(u) && method === "GET") {
      if (opts.trackStatus === undefined) throw new Error("track poll down");
      return new Response(JSON.stringify({ tracking_status: { status: opts.trackStatus } }), { status: 200 });
    }
    throw new Error(`admin-void stub: unhandled ${method} ${u}`);
  }) as unknown as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}

describe.skipIf(!available)("admin void-label route (D5, DB + HTTP)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  let n = 0;
  const KEY = "a".repeat(40);
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  let stub = { calls: [] as string[], restore: () => {} };

  /** Seeds a stripe-mode order walked to label_issued with a bought Shippo
   *  label (the happy-path precondition). */
  async function seedLabeledOrder(): Promise<OrderRow> {
    n += 1;
    const s = `av${n}`, b = `ab${n}`;
    await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3), ($4,$5,$6)",
      [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
    );
    const sellerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`${s}@t.dev`])).rows[0].id;
    const buyerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`${b}@t.dev`])).rows[0].id;
    const item = await db.query<{ id: string }>(
      "INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier, weight_grams) VALUES ($1,$2,10000,500,'parcel',800) RETURNING id",
      [sellerId, `AV item ${n}`],
    );
    const order = await db.query<{ id: string }>(
      "INSERT INTO orders (item_id, seller_id, buyer_id, payment_mode, price_cents, shipping_price_cents, currency, fulfillment, shipping_address) VALUES ($1,$2,$3,'stripe',10000,500,'eur','shipping',$4::jsonb) RETURNING id",
      [item.rows[0].id, sellerId, buyerId, JSON.stringify({ name: "B", line1: "1 St", city: "C", postal_code: "00", country: "IT" })],
    );
    const orderId = order.rows[0].id;
    await applyTransition({ orderId, trigger: "stripe_payment", actor: { type: "stripe" }, sets: { payment_intent_id: `pi_av_${n}` } });
    process.env.SHIPPING_PROVIDER = "shippo";
    process.env.SHIPPO_API_KEY = "shippo_test_KEY";
    process.env.LABEL_ALLOW_OPERATOR_FUNDED = "true";
    const result = await buyShippingLabel(orderId, sellerId, {
      fromAddress: { name: "Seller", line1: "Corso Buenos Aires 2", city: "Milan", postalCode: "20122", country: "IT" },
    });
    expect(result.order.status).toBe("label_issued");
    return (await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
  }

  /** Seeds a manual-tracking label_issued order (record_tracking #5, NULL
   *  label_purchase) — the R8 zero-provider-calls precondition. */
  async function seedManualTrackingOrder(): Promise<string> {
    n += 1;
    const s = `am${n}`, b = `an${n}`;
    await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3), ($4,$5,$6)",
      [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
    );
    const sellerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`${s}@t.dev`])).rows[0].id;
    const buyerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`${b}@t.dev`])).rows[0].id;
    const item = await db.query<{ id: string }>(
      "INSERT INTO items (seller_id, title, price_cents, shipping_price_cents) VALUES ($1,$2,10000,500) RETURNING id",
      [sellerId, `AM item ${n}`],
    );
    const order = await db.query<{ id: string }>(
      "INSERT INTO orders (item_id, seller_id, buyer_id, payment_mode, price_cents, shipping_price_cents, currency, fulfillment) VALUES ($1,$2,$3,'stripe',10000,500,'eur','shipping') RETURNING id",
      [item.rows[0].id, sellerId, buyerId],
    );
    await applyTransition({ orderId: order.rows[0].id, trigger: "stripe_payment", actor: { type: "stripe" }, sets: { payment_intent_id: `pi_am_${n}` } });
    await applyTransition({ orderId: order.rows[0].id, trigger: "record_tracking", actor: { type: "seller", id: sellerId }, sets: { carrier: "DHL", tracking_code: `AM${n}`, tracker_id: `trk_am_${n}` } });
    return order.rows[0].id;
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    process.env.ADMIN_API_KEY = KEY;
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
    consoleError.mockRestore();
    delete process.env.ADMIN_API_KEY;
    server.close();
    await db.end();
  });
  beforeEach(async () => {
    stub.restore();
    stub = shippoStub();
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers, seller_label_quota RESTART IDENTITY CASCADE");
    delete process.env.EASYPOST_API_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.SHIPPING_PROVIDER;
    delete process.env.SHIPPO_API_KEY;
    delete process.env.LABEL_ALLOW_OPERATOR_FUNDED;
    delete process.env.LABEL_VOID_DAILY_LIMIT;
    adminAttemptLimiter.reset();
    __resetVoidLimiterForTests();
  });

  const voidUrl = (id: string) => `${base}/api/admin/orders/${id}/void-label`;
  const call = (id: string, key: string | null = KEY, body: unknown = {}) =>
    fetch(voidUrl(id), {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
    });
  const orderRow = async (id: string) =>
    (await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [id])).rows[0];

  it("404 when the admin surface is unbooted (indistinguishable from absent)", async () => {
    const o = await seedLabeledOrder();
    delete process.env.ADMIN_API_KEY;
    try {
      expect((await call(o.id)).status).toBe(404);
    } finally {
      process.env.ADMIN_API_KEY = KEY;
    }
    expect((await orderRow(o.id)).status).toBe("label_issued");
  });

  it("401 wrong or missing key; no state change, no provider calls", async () => {
    const o = await seedLabeledOrder();
    const eventsBefore = (await db.query("SELECT count(*)::int AS c FROM order_events WHERE order_id = $1", [o.id])).rows[0].c;
    stub.restore();
    stub = shippoStub();
    expect((await call(o.id, "b".repeat(40))).status).toBe(401);
    expect((await call(o.id, null)).status).toBe(401);
    expect((await orderRow(o.id)).status).toBe("label_issued");
    expect(stub.calls.some((c) => c.endsWith("/refunds") )).toBe(false);
    const ev = await db.query("SELECT count(*)::int AS c FROM order_events WHERE order_id = $1", [o.id]);
    expect(ev.rows[0].c).toBe(eventsBefore);
  });

  it("429: the shared per-IP attempt limiter trips before auth", async () => {
    const o = await seedLabeledOrder();
    for (let i = 0; i < 10; i++) await call(o.id, "b".repeat(40));
    // 11th attempt from the same IP — refused even with the valid key.
    expect((await call(o.id)).status).toBe(429);
  });

  it("400 on a non-empty body (zod strict)", async () => {
    const o = await seedLabeledOrder();
    expect((await call(o.id, KEY, { junk: 1 })).status).toBe(400);
    expect((await orderRow(o.id)).status).toBe("label_issued");
  });

  it("admin void happy path (R6): actor-admin event, refund-only body, R1 clears", async () => {
    stub.restore();
    stub = shippoStub({ refund: { id: "re_admin", status: "queued" } });
    const o = await seedLabeledOrder();
    const r = await call(o.id);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const body = (await r.json()) as { refund_id: string; status: string };
    expect(Object.keys(body).sort()).toEqual(["refund_id", "status"]); // refund id/status ONLY
    expect(body.refund_id).toBe("re_admin");
    expect(body.status).toBe("queued");

    const row = await orderRow(o.id);
    expect(row.status).toBe("sold"); // #5c
    expect(row.carrier).toBeNull();
    expect(row.tracking_code).toBeNull();
    expect(row.tracker_id).toBeNull();
    expect(row.label_url).toBeNull();
    expect(row.label_purchase).toBeNull(); // R1
    const tid = (row.label_history as { voided?: { transaction_id?: string }[] }).voided?.[0]?.transaction_id;
    expect(tid).toBeTruthy();

    // THE audit trail: the #5c transition order_event with actor admin present
    // (from_status pins it against the earlier stripe #2 'sold' event).
    const ev = await db.query<{ actor_type: string; actor_id: string | null }>(
      "SELECT actor_type, actor_id FROM order_events WHERE order_id = $1 AND event_type = 'transition' AND from_status = 'label_issued' AND to_status = 'sold'",
      [o.id],
    );
    expect(ev.rows.length).toBe(1);
    expect(ev.rows[0].actor_type).toBe("admin");
    expect(ev.rows[0].actor_id).toBe("admin");

    // Registry: the claimed entry settled from the refund response.
    const entry = (row.label_history as { refunds?: Record<string, { status: string; source: string; refund_id?: string }> }).refunds?.[tid as string];
    expect(entry).toMatchObject({ status: "queued", source: "admin", refund_id: "re_admin" });

    // Exactly one refund POST, after the claim + transition.
    expect(stub.calls.filter((c) => c.endsWith("/refunds")).length).toBe(1);
  });

  it("scanned-label refusal through the admin path (guard 3 live poll)", async () => {
    stub.restore();
    stub = shippoStub({ trackStatus: "TRANSIT" }); // normalized scan evidence (src/shippo.ts)
    const o = await seedLabeledOrder();
    const r = await call(o.id);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe("label_scanned");
    const row = await orderRow(o.id);
    expect(row.status).toBe("label_issued");
    expect(row.label_purchase).not.toBeNull();
    const hist = row.label_history as { refunds?: Record<string, unknown> } | null;
    expect(hist?.refunds ?? {}).toEqual({}); // claim never granted
    expect(stub.calls.some((c) => c.endsWith("/refunds"))).toBe(false);
  });

  it("double void: second call refuses invalid_transition, archive stays single", async () => {
    const o = await seedLabeledOrder();
    expect((await call(o.id)).status).toBe(200);
    const second = await call(o.id);
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe("invalid_transition");
    const row = await orderRow(o.id);
    expect(row.status).toBe("sold");
    expect(((row.label_history as { voided?: unknown[] }).voided ?? []).length).toBe(1);
  });

  it("manual-tracking order → provider_unsupported with zero provider calls (R8)", async () => {
    stub.restore();
    stub = shippoStub();
    const id = await seedManualTrackingOrder();
    const r = await call(id);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe("provider_unsupported");
    expect((await orderRow(id)).status).toBe("label_issued");
    // Zero provider calls: no resolution pages, no tracker poll, no refund.
    expect(stub.calls.length).toBe(0);
  });

  it("404 unknown (well-formed) and malformed order ids", async () => {
    const unknown = await call("00000000-0000-0000-0000-000000000000");
    expect(unknown.status).toBe(404);
    const malformed = await call("not-a-uuid");
    expect(malformed.status).toBe(404);
  });
});
