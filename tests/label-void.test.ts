// Label-void tests (spec docs/specs/label-void-refund.md rev 10 §7; THI-4122
// PR3). DB-backed; Shippo faked via a fetch stub covering the purchase,
// tracker-registration, refund and tracker-poll endpoints.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyTransition, type OrderRow } from "../src/orders.js";
import { buyShippingLabel, recordTracking } from "../src/fulfillment.js";
import {
  MAX_REFUND_ATTEMPTS,
  __resetVoidLimiterForTests,
  claimRefundSlot,
  deriveRefundStatus,
  voidLabel,
} from "../src/label-void.js";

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

const RATE = { object_id: "rate_void", provider: "USPS", servicelevel: { name: "Priority" }, amount: "7.20", currency: "EUR" };

/** Shippo stub covering everything the void suite touches; counts calls so
 *  refusals can be asserted call-free. Overrides queue per endpoint. */
let txSeq = 0; // module-level: every stubbed purchase mints a fresh tracking number

function shippoStub(opts: {
  trackStatus?: string; // GET /tracks/{carrier}/{code} → tracking_status.status
  refund?: { id?: string; status?: string; fail?: boolean } | null; // POST /refunds
} = {}) {
  const calls: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${u}`);
    if (u.endsWith("/shipments") && method === "POST") {
      return new Response(JSON.stringify({ object_id: `shp_${Math.random().toString(36).slice(2, 8)}`, status: "SUCCESS", rates: [RATE] }), { status: 200 });
    }
    if (/\/rates\/[^/]+$/.test(u) && method === "GET") {
      return new Response(JSON.stringify(RATE), { status: 200 });
    }
    if (u.endsWith("/transactions") && method === "POST") {
      txSeq += 1;
      return new Response(
        JSON.stringify({ object_id: `tx_void_${txSeq}`, status: "SUCCESS", label_url: "https://shippo.test/labels/l.pdf", tracking_number: `LP${String(txSeq).padStart(4, "0")}` }),
        { status: 200 },
      );
    }
    if (u.endsWith("/tracks") && method === "POST") {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      // Best-effort tracker registration fails here (synthesized ids collide
      // on orders.tracker_id UNIQUE across seeds) — same posture as the PR2
      // stub; tracker_id stays NULL and void clears it anyway.
      throw new Error("tracker registration down");
    }
    if (u.endsWith("/refunds") && method === "POST") {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (opts.refund === null) return new Response(JSON.stringify({ detail: "refunds disabled" }), { status: 503 });
      if (opts.refund?.fail) throw new Error("refund wire down");
      return new Response(
        JSON.stringify({ object_id: opts.refund?.id ?? "re_ok", status: opts.refund?.status ?? "queued" }),
        { status: 200 },
      );
    }
    if (/\/tracks\/[^/]+\/[^/]+$/.test(u) && method === "GET") {
      if (opts.trackStatus === undefined) throw new Error("track poll down");
      return new Response(JSON.stringify({ tracking_status: { status: opts.trackStatus } }), { status: 200 });
    }
    throw new Error(`label-void stub: unhandled ${method} ${u}`);
  }) as unknown as typeof fetch;
  return { calls, bodies, restore: () => { globalThis.fetch = realFetch; } };
}

describe.skipIf(!available)("label void (label-void spec rev 10 §7)", () => {
  let db: pg.Client;
  let n = 0;
  let sellerId = "";
  let buyerId = "";

  /** Seeds a stripe-mode sold order, buys a Shippo label on it, returns the
   *  label_issued order row. Every test's precondition. */
  async function seedLabeledOrder(): Promise<OrderRow> {
    n += 1;
    const s = `lv${n}`, b = `lb${n}`;
    await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3), ($4,$5,$6)",
      [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
    );
    sellerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`${s}@t.dev`])).rows[0].id;
    buyerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`${b}@t.dev`])).rows[0].id;
    const item = await db.query<{ id: string }>(
      "INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier, weight_grams) VALUES ($1,$2,10000,500,'parcel',800) RETURNING id",
      [sellerId, `LV item ${n}`],
    );
    const order = await db.query<{ id: string }>(
      "INSERT INTO orders (item_id, seller_id, buyer_id, payment_mode, price_cents, shipping_price_cents, currency, fulfillment, shipping_address) VALUES ($1,$2,$3,'stripe',10000,500,'eur','shipping',$4::jsonb) RETURNING id",
      [item.rows[0].id, sellerId, buyerId, JSON.stringify({ name: "B", line1: "1 St", city: "C", postal_code: "00", country: "IT" })],
    );
    const orderId = order.rows[0].id;
    await applyTransition({ orderId, trigger: "stripe_payment", actor: { type: "stripe" }, sets: { payment_intent_id: `pi_lv_${n}` } });
    process.env.SHIPPING_PROVIDER = "shippo";
    process.env.SHIPPO_API_KEY = "shippo_test_KEY";
    process.env.LABEL_ALLOW_OPERATOR_FUNDED = "true";
    const result = await buyShippingLabel(orderId, sellerId, {
      fromAddress: { name: "Seller", line1: "Corso Buenos Aires 2", city: "Milan", postalCode: "20122", country: "IT" },
    });
    expect(result.order.status).toBe("label_issued");
    return (await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    // NOTE: notifications/email_outbox are deliberately NOT truncated here —
    // every assertion on them in this file is scoped to the fresh per-test
    // account ids, and a blanket TRUNCATE races other test files' notify
    // tests running in parallel (observed as a flaky notify-operator run).
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers, seller_label_quota RESTART IDENTITY CASCADE");
    delete process.env.EASYPOST_API_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.SHIPPING_PROVIDER;
    delete process.env.SHIPPO_API_KEY;
    delete process.env.LABEL_VOID_DAILY_LIMIT;
    __resetVoidLimiterForTests();
  });
  afterEach(() => {
    __resetVoidLimiterForTests();
  });

  it("happy path: void → #5c sold, columns cleared, snapshot+refund archived, refund POSTed with the stored transaction id", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const result = await voidLabel(order.id, sellerId);
      expect(result.order.status).toBe("sold");
      expect(result.refund).toEqual({ refund_id: "re_ok", status: "queued" });
      // R1: every label column cleared atomically with the status change.
      expect(result.order.label_purchase).toBeNull();
      expect(result.order.carrier).toBeNull();
      expect(result.order.tracking_code).toBeNull();
      expect(result.order.label_url).toBeNull();
      expect(result.order.tracker_id).toBeNull();
      // D1: the refund POST keyed on the stored transaction id.
      const refundPost = stub.bodies.find((b) => (b as { transaction?: string }).transaction)?.transaction;
      expect(refundPost).toBe("tx_void_1");
      // Registry + archive (R7 + R1): entry settled, snapshot archived.
      const row = (await db.query<{ label_purchase: unknown; label_history: { refunds: Record<string, { status: string; source: string; attempts: number; refund_id?: string }>; voided: Array<Record<string, unknown>> } }>(
        "SELECT label_purchase, label_history FROM orders WHERE id = $1", [order.id],
      )).rows[0];
      expect(row.label_purchase).toBeNull();
      const entry = row.label_history.refunds["tx_void_1"];
      expect(entry.status).toBe("queued");
      expect(entry.source).toBe("seller");
      expect(entry.attempts).toBe(1);
      expect(entry.refund_id).toBe("re_ok");
      expect(row.label_history.voided).toHaveLength(1);
      const archived = row.label_history.voided[0];
      expect(archived.transaction_id).toBe("tx_void_1");
      expect(archived.provider).toBe("shippo");
      expect(archived.cost_cents).toBe(720); // budget aggregation keys (PR2 SQL)
      expect(archived.currency).toBe("EUR");
      expect(typeof archived.voided_at).toBe("string");
      expect(archived.voided_by).toBe(sellerId);
      // #5c event: one transition order_event, PII-free payload.
      const ev = (await db.query<{ actor_type: string; payload: Record<string, unknown> }>(
        "SELECT actor_type, payload FROM order_events WHERE order_id = $1 AND event_type = 'transition' AND from_status = 'label_issued'", [order.id],
      )).rows[0];
      expect(ev.actor_type).toBe("seller");
      expect(ev.payload.transaction_id).toBe("tx_void_1");
      expect(JSON.stringify(ev.payload)).not.toMatch(/@|address|name/i);
      // D3c: the counterpart (buyer) is notified once.
      const notif = await db.query<{ event_type: string }>(
        "SELECT event_type FROM notifications WHERE recipient_id = $1 AND event_type = 'buyer.label_voided'", [buyerId],
      );
      expect(notif.rowCount).toBe(1);
    } finally {
      stub.restore();
    }
  });

  it("buyer may void; event actor is buyer (D3)", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const result = await voidLabel(order.id, buyerId);
      expect(result.order.status).toBe("sold");
      const ev = (await db.query<{ actor_type: string }>(
        "SELECT actor_type FROM order_events WHERE order_id = $1 AND event_type = 'transition' AND from_status = 'label_issued'", [order.id],
      )).rows[0];
      expect(ev.actor_type).toBe("buyer");
      const sellerNotified = await db.query("SELECT 1 FROM notifications WHERE recipient_id = $1 AND event_type = 'seller.label_voided'", [sellerId]);
      expect(sellerNotified.rowCount).toBe(1);
    } finally {
      stub.restore();
    }
  });

  it("guard order: unknown/foreign order → not_found (no leak)", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      await expect(voidLabel(order.id, "00000000-0000-0000-0000-000000000000")).rejects.toMatchObject({ code: "not_found" });
    } finally {
      stub.restore();
    }
  });

  it("guard 0: invalid_transition off label_issued (sold; and post-void)", async () => {
    const stub = shippoStub();
    try {
      n += 1;
      await db.query(
        "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3)", [`thg_g${n}`, `g${n}`, `g${n}@t.dev`],
      );
      sellerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`g${n}@t.dev`])).rows[0].id;
      buyerId = sellerId;
      const item = await db.query<{ id: string }>(
        "INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier) VALUES ($1,$2,10000,500,'parcel') RETURNING id",
        [sellerId, `guard item ${n}`],
      );
      const orderId = (await db.query<{ id: string }>(
        "INSERT INTO orders (item_id, seller_id, buyer_id, status, payment_mode, price_cents, shipping_price_cents, currency, fulfillment, shipping_address) VALUES ($1,$2,$2,'sold','stripe',10000,500,'eur','shipping','{}'::jsonb) RETURNING id",
        [item.rows[0].id, sellerId],
      )).rows[0].id;
      await expect(voidLabel(orderId, sellerId)).rejects.toMatchObject({ code: "invalid_transition" });
      expect(stub.calls.filter((c) => c.includes("/refunds"))).toHaveLength(0);
    } finally {
      stub.restore();
    }
  });

  it("guard 2 R8: manual-tracking label_issued (NULL snapshot) → provider_unsupported with ZERO provider calls", async () => {
    const stub = shippoStub();
    try {
      n += 1;
      await db.query(
        "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3)", [`thg_m${n}`, `m${n}`, `m${n}@t.dev`],
      );
      sellerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`m${n}@t.dev`])).rows[0].id;
      buyerId = sellerId;
      const item = await db.query<{ id: string }>(
        "INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier) VALUES ($1,$2,10000,500,'parcel') RETURNING id",
        [sellerId, `manual item ${n}`],
      );
      const orderId = (await db.query<{ id: string }>(
        "INSERT INTO orders (item_id, seller_id, buyer_id, status, payment_mode, price_cents, shipping_price_cents, currency, fulfillment, shipping_address, carrier, tracking_code) VALUES ($1,$2,$2,'label_issued','stripe',10000,500,'eur','shipping','{}'::jsonb,'DHL','JD007') RETURNING id",
        [item.rows[0].id, sellerId],
      )).rows[0].id;
      await expect(voidLabel(orderId, sellerId)).rejects.toMatchObject({ code: "provider_unsupported" });
      expect(stub.calls).toHaveLength(0); // R8: the null gate refuses before any provider call
    } finally {
      stub.restore();
    }
  });

  it("guard 3: live poll TRANSIT → label_scanned; poll failure proceeds (webhook is the oracle)", async () => {
    const scanned = shippoStub({ trackStatus: "TRANSIT" });
    try {
      const order = await seedLabeledOrder(scanned);
      await expect(voidLabel(order.id, sellerId)).rejects.toMatchObject({ code: "label_scanned" });
      expect(scanned.calls.some((c) => c.startsWith("GET ") && c.includes("/tracks/"))).toBe(true);
      expect(scanned.calls.filter((c) => c.includes("/refunds"))).toHaveLength(0);
    } finally {
      scanned.restore();
    }
    // Poll transport fault → proceed to a normal void (best-effort poll only).
    const down = shippoStub({ /* trackStatus undefined → GET throws */ });
    try {
      const order = await seedLabeledOrder(down);
      const result = await voidLabel(order.id, sellerId);
      expect(result.order.status).toBe("sold");
    } finally {
      down.restore();
    }
  });

  it("guard 4: refund_already_requested when the entry is pending; no second POST", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      await db.query(
        "UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb, '{refunds}', '{}'::jsonb, true), ARRAY['refunds', $2::text], $3::jsonb, true) WHERE id = $1",
        [order.id, tid, JSON.stringify({ status: "pending", source: "rule13", claimed_at: new Date().toISOString(), attempts: 1 })],
      );
      await expect(voidLabel(order.id, sellerId)).rejects.toMatchObject({ code: "refund_already_requested" });
      expect(stub.calls.filter((c) => c.includes("/refunds"))).toHaveLength(0);
    } finally {
      stub.restore();
    }
  });

  it("claim CAS: rejected entry reclaims with attempts from the row pre-image; MAX_REFUND_ATTEMPTS exhausts", async () => {
    const stub = shippoStub({ refund: { id: "re_retry", status: "rejected" } });
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      await db.query(
        "UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb, '{refunds}', '{}'::jsonb, true), ARRAY['refunds', $2::text], $3::jsonb, true) WHERE id = $1",
        [order.id, tid, JSON.stringify({ status: "rejected", source: "rule13", claimed_at: "2026-01-01T00:00:00.000Z", attempts: 2, refund_id: "re_old" })],
      );
      const claim = await claimRefundSlot(order.id, tid, "rule13");
      expect(claim?.entry).toMatchObject({ status: "claiming", source: "rule13", attempts: 3 });
      // Cap reached → no further claim.
      const capped = await claimRefundSlot(order.id, tid, "rule13");
      expect(capped).toBeNull();
      expect(MAX_REFUND_ATTEMPTS).toBe(3);
    } finally {
      stub.restore();
    }
  });

  it("void → re-buy → void (R7 loop): two archived snapshots, per-transaction registry keys", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      await voidLabel(order.id, sellerId);
      // Re-buy: #5b sold → label_issued with a fresh transaction.
      const repurchased = await buyShippingLabel(order.id, sellerId, {
        fromAddress: { name: "Seller", line1: "Corso Buenos Aires 2", city: "Milan", postalCode: "20122", country: "IT" },
      });
      expect(repurchased.order.status).toBe("label_issued");
      const second = await voidLabel(order.id, sellerId);
      expect(second.order.status).toBe("sold");
      const row = (await db.query<{ label_history: { refunds: Record<string, unknown>; voided: unknown[] } }>(
        "SELECT label_history FROM orders WHERE id = $1", [order.id],
      )).rows[0];
      const voidedTids = (row.label_history.voided as { transaction_id: string }[]).map((v) => v.transaction_id);
      expect(Object.keys(row.label_history.refunds).sort()).toEqual(voidedTids.sort());
      expect(row.label_history.voided).toHaveLength(2);
    } finally {
      stub.restore();
    }
  });

  it("wire error: claim stays open (claiming, updated_at), void still succeeds, no throw", async () => {
    const stub = shippoStub({ refund: { fail: true } });
    try {
      const order = await seedLabeledOrder();
      const result = await voidLabel(order.id, sellerId);
      expect(result.order.status).toBe("sold");
      expect(result.refund).toEqual({ refund_id: null, status: "claiming" });
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      const row = (await db.query<{ label_history: { refunds: Record<string, { status: string }> } }>(
        "SELECT label_history FROM orders WHERE id = $1", [order.id],
      )).rows[0];
      expect(row.label_history.refunds[tid].status).toBe("claiming");
    } finally {
      stub.restore();
    }
  });

  it("D3d rate limit: per-account bound trips with void_rate_limited", async () => {
    process.env.LABEL_VOID_DAILY_LIMIT = "1";
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      await voidLabel(order.id, sellerId); // consumes the account's slot
      // Second void attempt (invalid_transition precedes limiter? — the limiter
      // fires first per guard order; assert the limiter code on any order).
      await expect(voidLabel(order.id, sellerId)).rejects.toMatchObject({ code: "void_rate_limited" });
      // Another account is unaffected.
      await expect(voidLabel(order.id, buyerId)).rejects.toMatchObject({ code: "invalid_transition" });
    } finally {
      stub.restore();
      delete process.env.LABEL_VOID_DAILY_LIMIT;
      __resetVoidLimiterForTests();
    }
  });

  it("D3a: record_tracking refuses a provider-bought label (label_void_required), allows manual-tracking #23", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      await expect(recordTracking(order.id, sellerId, { carrier: "DHL", trackingCode: "OVERRIDE" })).rejects.toMatchObject({ code: "label_void_required" });
      // Nothing was written: carrier/tracking unchanged, no #23 event.
      const row = (await db.query<{ carrier: string | null; tracking_code: string | null }>(
        "SELECT carrier, tracking_code FROM orders WHERE id = $1", [order.id],
      )).rows[0];
      expect(row.carrier).toBe("USPS");
      expect(row.tracking_code).toMatch(/^LP\d+$/);
    } finally {
      stub.restore();
    }
    // Manual-tracking correction stays untouched (label_purchase NULL).
    n += 1;
    await db.query("INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3)", [`thg_man${n}`, `man${n}`, `man${n}@t.dev`]);
    sellerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`man${n}@t.dev`])).rows[0].id;
    const item = await db.query<{ id: string }>(
      "INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier) VALUES ($1,$2,10000,500,'parcel') RETURNING id",
      [sellerId, `manual ${n}`],
    );
    const orderId = (await db.query<{ id: string }>(
      "INSERT INTO orders (item_id, seller_id, buyer_id, status, payment_mode, price_cents, shipping_price_cents, currency, fulfillment, shipping_address) VALUES ($1,$2,$2,'sold','stripe',10000,500,'eur','shipping','{}'::jsonb) RETURNING id",
      [item.rows[0].id, sellerId],
    )).rows[0].id;
    await recordTracking(orderId, sellerId, { carrier: "DHL", trackingCode: "JD001" });
    const corrected = await recordTracking(orderId, sellerId, { carrier: "UPS", trackingCode: "JD002" });
    expect(corrected.order.carrier).toBe("UPS");
  });

  it("§5 deriveRefundStatus: seller-only, keyed on the current label's entry, claiming→pending", async () => {
    const stub = shippoStub({ refund: { status: "pending" } });
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      await db.query(
        "UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb, '{refunds}', '{}'::jsonb, true), ARRAY['refunds', $2::text], $3::jsonb, true) WHERE id = $1",
        [order.id, tid, JSON.stringify({ status: "claiming", source: "seller", claimed_at: "2026-01-01T00:00:00.000Z", attempts: 1 })],
      );
      const withHistory = (await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [order.id])).rows[0];
      expect(deriveRefundStatus(withHistory, sellerId)).toBe("pending");
      expect(deriveRefundStatus(withHistory, buyerId)).toBe("none"); // seller-only
      const settled = { ...order, label_history: { refunds: { [tid]: { status: "accepted", source: "s", claimed_at: "", attempts: 1 } } } };
      expect(deriveRefundStatus(settled as OrderRow, sellerId)).toBe("accepted");
      expect(deriveRefundStatus({ ...order, label_purchase: null } as OrderRow, sellerId)).toBe("none"); // post-void
      expect(deriveRefundStatus({ ...order, label_purchase: {} } as OrderRow, sellerId)).toBe("none"); // no entry yet
    } finally {
      stub.restore();
    }
  });

  it("config drift: Shippo-classified label with a non-Shippo deployment keeps the claim open", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      delete process.env.SHIPPO_API_KEY; // registry re-resolves → easypost/unconfigured
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const result = await voidLabel(order.id, sellerId);
        expect(result.order.status).toBe("sold");
        expect(result.refund.status).toBe("claiming");
        expect(stub.calls.filter((c) => c.includes("/refunds"))).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    } finally {
      stub.restore();
    }
  });
});
