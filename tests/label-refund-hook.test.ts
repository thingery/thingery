// Label-refund hook + sweep rule 13 tests (label-void spec rev 10 §7 D4;
// THI-4123 PR4). DB-backed; Shippo faked via a fetch stub (adds the refund
// poll endpoint to the PR3 stub), Stripe faked via setStripeForTests.
//
// §7 cancel-path variant encoding: the spec's "cancel → re-buy → cancel
// again" loop is expressed through the only state-machine-legal same-order
// re-buy edge (#5c void → sold, then #5b re-buy) — the property under test
// is identical: a prior label's registry record never blocks the hook's
// claim under the CURRENT label's transaction id (claim predicate guard 4).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeEach, beforeAll, describe, expect, it, vi } from "vitest";
import { applyTransition, type OrderRow } from "../src/orders.js";
import { cancelOrder } from "../src/order-flow.js";
import { buyShippingLabel, confirmReceipt } from "../src/fulfillment.js";
import {
  claimRefundSlot,
  retryRefundEntry,
  settleRefundEntry,
  strandRefundUnknown,
  NON_TERMINAL_REFUND_STATUSES,
  MAX_REFUND_ATTEMPTS,
  __resetVoidLimiterForTests,
  voidLabel,
} from "../src/label-void.js";
import { runSweeps } from "../src/orders-sweep.js";
import { setStripeForTests } from "../src/stripe.js";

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

const RATE = { object_id: "rate_hook", provider: "USPS", servicelevel: { name: "Priority" }, amount: "7.20", currency: "EUR" };

/** Minimal Stripe fake for the #11 buyer refund (refunds.create only). */
function fakeStripe() {
  const calls: string[] = [];
  const client = {
    refunds: {
      create: async (a: unknown, o: unknown) => {
        calls.push(`refunds.create:${(o as { idempotencyKey: string }).idempotencyKey}`);
        return { id: `re_buyer_${calls.length}` };
      },
    },
  } as unknown as Stripe;
  return { client, calls };
}

let txSeq = 0; // module-level: every stubbed purchase mints a fresh tracking number

function shippoStub(opts: {
  trackStatus?: string;
  refund?: { id?: string; status?: string; fail?: boolean } | null;
  poll?: { status: string } | null; // GET /refunds/{id} (rule 13)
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
        JSON.stringify({ object_id: `tx_hook_${txSeq}`, status: "SUCCESS", label_url: "https://shippo.test/labels/l.pdf", tracking_number: `LP${String(txSeq).padStart(4, "0")}` }),
        { status: 200 },
      );
    }
    if (u.endsWith("/tracks") && method === "POST") throw new Error("tracker registration down");
    if (u.endsWith("/refunds") && method === "POST") {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (opts.refund === null) return new Response(JSON.stringify({ detail: "refunds disabled" }), { status: 503 });
      if (opts.refund?.fail) throw new Error("refund wire down");
      return new Response(
        JSON.stringify({ object_id: opts.refund?.id ?? "re_ok", status: opts.refund?.status ?? "queued" }),
        { status: 200 },
      );
    }
    if (/\/refunds\/[^/]+$/.test(u) && method === "GET") {
      if (opts.poll === null) throw new Error("refund poll down");
      return new Response(JSON.stringify({ object_id: u.split("/").pop(), status: opts.poll?.status ?? "queued" }), { status: 200 });
    }
    if (/\/tracks\/[^/]+\/[^/]+$/.test(u) && method === "GET") {
      if (opts.trackStatus === undefined) throw new Error("track poll down");
      return new Response(JSON.stringify({ tracking_status: { status: opts.trackStatus } }), { status: 200 });
    }
    throw new Error(`label-refund-hook stub: unhandled ${method} ${u}`);
  }) as unknown as typeof fetch;
  return { calls, bodies, opts, restore: () => { globalThis.fetch = realFetch; } };
}

describe.skipIf(!available)("label refund hook + rule 13 (label-void spec rev 10 §7 D4)", () => {
  let db: pg.Client;
  let n = 0;
  let sellerId = "";
  let buyerId = "";

  /** Registry entry helper: live row of label_history.refunds[tid]. */
  async function refundsOf(orderId: string) {
    const row = (await db.query<{ label_history: { refunds?: Record<string, Record<string, unknown>> } | null }>(
      "SELECT label_history FROM orders WHERE id = $1",
      [orderId],
    )).rows[0];
    return row.label_history?.refunds ?? {};
  }

  const backdate = (orderId: string, tid: string, hoursAgo: number) =>
    db.query(
      `UPDATE orders SET label_history = jsonb_set(label_history, ARRAY['refunds',$2::text],
         COALESCE(label_history->'refunds'->$2,'{}'::jsonb) || $3::jsonb, true)
       WHERE id = $1`,
      [orderId, tid, JSON.stringify({
        claimed_at: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
        updated_at: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
      })],
    );

  /** Seeds an order in `mode`, walks it to sold, buys a Shippo label; returns
   *  the label_issued row. payment_intent_id set for stripe mode (#11 needs
   *  it); off_platform confirms via #24. */
  async function seedLabeledOrder(mode: "stripe" | "off_platform" = "stripe"): Promise<OrderRow> {
    n += 1;
    const s = `lh${n}`, b = `hb${n}`;
    await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3), ($4,$5,$6)",
      [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
    );
    sellerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`${s}@t.dev`])).rows[0].id;
    buyerId = (await db.query<{ id: string }>("SELECT id FROM sellers WHERE email = $1", [`${b}@t.dev`])).rows[0].id;
    const item = await db.query<{ id: string }>(
      "INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier, weight_grams) VALUES ($1,$2,10000,500,'parcel',800) RETURNING id",
      [sellerId, `LR item ${n}`],
    );
    const order = await db.query<{ id: string }>(
      "INSERT INTO orders (item_id, seller_id, buyer_id, payment_mode, price_cents, shipping_price_cents, currency, fulfillment, shipping_address, shipping_address_shared_at) VALUES ($1,$2,$3,$4,10000,500,'eur','shipping',$5::jsonb, CASE WHEN $4 = 'off_platform' THEN now() ELSE NULL END) RETURNING id",
      [item.rows[0].id, sellerId, buyerId, mode, JSON.stringify({ name: "B", line1: "1 St", city: "C", postal_code: "00", country: "IT" })],
    );
    const orderId = order.rows[0].id;
    if (mode === "stripe") {
      await applyTransition({ orderId, trigger: "stripe_payment", actor: { type: "stripe" }, sets: { payment_intent_id: `pi_lh_${n}` } });
    } else {
      await applyTransition({ orderId, trigger: "confirm_payment", actor: { type: "seller", id: sellerId } });
    }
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
    // notifications/email_outbox deliberately NOT truncated (see
    // label-void.test.ts): assertions scope to fresh per-test ids/keys.
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers, seller_label_quota RESTART IDENTITY CASCADE");
    delete process.env.EASYPOST_API_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.SHIPPING_PROVIDER;
    delete process.env.SHIPPO_API_KEY;
    delete process.env.LABEL_ALLOW_OPERATOR_FUNDED;
    delete process.env.OPERATOR_ALERT_EMAIL;
    delete process.env.LABEL_VOID_DAILY_LIMIT;
    setStripeForTests(null);
    __resetVoidLimiterForTests();
  });
  afterEach(() => {
    setStripeForTests(null);
    __resetVoidLimiterForTests();
  });

  it("D4 #11: cancel at label_issued (stripe) fires the refund exactly once, buyer refund unaffected", async () => {
    const stub = shippoStub();
    const stripe = fakeStripe();
    setStripeForTests(stripe.client);
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      const next = await cancelOrder(order.id, buyerId, "changed mind");
      expect(next.status).toBe("refunding"); // #11 landed first, money flow intact
      // D4: exactly ONE refund POST, keyed on the current label's tid.
      expect(stub.bodies).toHaveLength(1);
      expect((stub.bodies[0] as { transaction?: string }).transaction).toBe(tid);
      // R3: the source field labels the cancel path; attempts = the one POST.
      const entry = (await refundsOf(order.id))[tid];
      expect(entry.status).toBe("queued");
      expect(entry.source).toBe(`carrier_refund:${order.id}`);
      expect(entry.attempts).toBe(1);
      expect(entry.refund_id).toBe("re_ok");
      // The buyer's Stripe refund is untouched by the label hook.
      expect(stripe.calls).toEqual([`refunds.create:refund:${order.id}`]);
      // Fail-visible floor: the refused/fired path logs on the rule-13 channel.
      // (No refusal here — a claim was granted; nothing on the console spy.)
    } finally {
      stub.restore();
    }
  });

  it("D4 refusal is fail-visible: cancel proceeds, label_refund_refused emitted, live entry untouched", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder("off_platform"); // #11b — no Stripe in the cancel path
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      // A refund claim already lives on this label (a void raced the cancel).
      await claimRefundSlot(order.id, tid, "seller");
      const before = (await refundsOf(order.id))[tid];
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      let next: OrderRow;
      try {
        next = await cancelOrder(order.id, buyerId, "changed mind");
      } finally {
        consoleError.mockRestore();
      }
      expect(next.status).toBe("cancelled"); // the cancel PROCEEDS — never blocked
      expect(stub.bodies).toHaveLength(0); // no second POST for the same label
      const ev = await db.query(
        "SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'label_refund_refused'",
        [order.id],
      );
      expect(ev.rows[0].c).toBe(1); // fail-visible: at-most-once refusal event
      const after = (await refundsOf(order.id))[tid];
      expect(after.status).toBe(before.status); // live entry untouched — rule 13 keeps it recoverable
      expect(after.attempts).toBe(before.attempts);
    } finally {
      stub.restore();
    }
  });

  it("D4 #11b cancel-path variant: second hook claim succeeds under the new label's tid", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder("off_platform");
      const tidA = (order.label_purchase as { transaction_id: string }).transaction_id;
      await voidLabel(order.id, sellerId); // #5c: A's refund POSTed + archived
      expect((await refundsOf(order.id))[tidA].status).toBe("queued");
      const rebought = await buyShippingLabel(order.id, sellerId, {
        fromAddress: { name: "Seller", line1: "Corso Buenos Aires 2", city: "Milan", postalCode: "20122", country: "IT" },
      });
      expect(rebought.order.status).toBe("label_issued");
      const tidB = (rebought.order.label_purchase as { transaction_id: string }).transaction_id;
      expect(tidB).not.toBe(tidA);
      const next = await cancelOrder(order.id, sellerId, "changed mind"); // #11b → cancelled
      expect(next.status).toBe("cancelled");
      // Second claim granted under B's tid (A's record ignored — guard 4):
      const refunds = await refundsOf(order.id);
      expect(stub.bodies).toHaveLength(2); // A's void POST + B's hook POST
      expect((stub.bodies[1] as { transaction?: string }).transaction).toBe(tidB);
      expect(refunds[tidB].status).toBe("queued");
      expect(refunds[tidB].source).toBe(`carrier_refund:${order.id}`);
      expect(refunds[tidB].attempts).toBe(1);
      expect(refunds[tidA].status).toBe("queued"); // A untouched by the hook
    } finally {
      stub.restore();
    }
  });

  it("rule 13 reconciles an orphaned prior-label record; fresh entries stay paced", async () => {
    const stub = shippoStub({ refund: { fail: true } });
    try {
      // Order 1: void A crashes after the claim (wire down) → A stays claiming.
      const order = await seedLabeledOrder();
      const tidA = (order.label_purchase as { transaction_id: string }).transaction_id;
      await voidLabel(order.id, sellerId);
      expect((await refundsOf(order.id))[tidA].status).toBe("claiming");
      // Re-buy B on the same order — the orphaned record must stay recoverable.
      await buyShippingLabel(order.id, sellerId, {
        fromAddress: { name: "Seller", line1: "Corso Buenos Aires 2", city: "Milan", postalCode: "20122", country: "IT" },
      });
      // Order 2: a FRESH claiming entry — the backoff curve must skip it.
      const order2 = await seedLabeledOrder();
      const tid2 = (order2.label_purchase as { transaction_id: string }).transaction_id;
      await claimRefundSlot(order2.id, tid2, "seller");
      stub.opts.refund = undefined; // wire healed (stub reads opts live)
      await backdate(order.id, tidA, 7); // past the 6h cap
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await runSweeps(undefined, new Date());
      } finally {
        consoleError.mockRestore();
      }
      const refunds = await refundsOf(order.id);
      expect(refunds[tidA].status).toBe("queued"); // reconciled, NOT recreated
      expect(refunds[tidA].attempts).toBe(2);
      expect((stub.bodies.filter((b) => (b as { transaction?: string }).transaction === tidA)).length).toBe(2); // crash POST + retry POST
      // B (the live label) is untouched — no exit, no entry, no POST for it.
      expect(Object.keys(refunds)).toEqual([tidA]);
      const row = (await db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0];
      expect(row.status).toBe("label_issued");
      // Order 2's fresh entry: backoff (15min·2^1) not elapsed → no POST.
      expect((await refundsOf(order2.id))[tid2].status).toBe("claiming");
      expect((stub.bodies.filter((b) => (b as { transaction?: string }).transaction === tid2)).length).toBe(0);
    } finally {
      stub.restore();
    }
  });

  it("rule 13: claim-then-crash budget spent → unknown + one terminal alert", async () => {
    process.env.OPERATOR_ALERT_EMAIL = "ops-crash@example.test";
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      await db.query(
        `UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb,'{refunds}','{}'::jsonb,true), ARRAY['refunds',$2::text], $3::jsonb, true) WHERE id = $1`,
        [order.id, tid, JSON.stringify({ status: "claiming", source: "seller", claimed_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", attempts: 3 })],
      );
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await runSweeps(undefined, new Date());
      } finally {
        consoleError.mockRestore();
      }
      expect((await refundsOf(order.id))[tid].status).toBe("unknown"); // stranded, never a 4th POST
      expect(stub.bodies).toHaveLength(0);
      const ev = await db.query(
        "SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'label_refund_rejected'",
        [order.id],
      );
      expect(ev.rows[0].c).toBe(1);
      const outbox = await db.query(
        "SELECT count(*)::int AS c FROM email_outbox WHERE dedupe_key = $1",
        [`opalert:labelrefund:${order.id}:${tid}`],
      );
      expect(outbox.rows[0].c).toBe(1);
    } finally {
      stub.restore();
    }
  });

  it("rule 13: REJECTED with exhausted attempts → no further POSTs, alert fires exactly once", async () => {
    process.env.OPERATOR_ALERT_EMAIL = "ops-rej@example.test";
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      await db.query(
        `UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb,'{refunds}','{}'::jsonb,true), ARRAY['refunds',$2::text], $3::jsonb, true) WHERE id = $1`,
        [order.id, tid, JSON.stringify({ status: "rejected", source: "seller", claimed_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", attempts: 3, refund_id: "re_old" })],
      );
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await runSweeps(undefined, new Date());
        await runSweeps(undefined, new Date()); // idempotent second pass
      } finally {
        consoleError.mockRestore();
      }
      expect(stub.bodies).toHaveLength(0); // no further POSTs — the verdict stands
      const refunds = await refundsOf(order.id);
      expect(refunds[tid].status).toBe("rejected"); // terminal truth preserved
      expect(refunds[tid].alerted_at).toBeTruthy();
      const ev = await db.query(
        "SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'label_refund_rejected'",
        [order.id],
      );
      expect(ev.rows[0].c).toBe(1);
      const outbox = await db.query(
        "SELECT count(*)::int AS c FROM email_outbox WHERE dedupe_key = $1",
        [`opalert:labelrefund:${order.id}:${tid}`],
      );
      expect(outbox.rows[0].c).toBe(1); // once across both sweeps
    } finally {
      stub.restore();
    }
  });

  it("rule 13 strands an unpollable queued entry lacking refund_id → unknown + one alert (THI-5250 F1)", async () => {
    process.env.OPERATOR_ALERT_EMAIL = "ops-unpollable@example.test";
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      // THI-5250 F1 class: a degraded Shippo settle wrote a non-terminal
      // status but NO refund_id — the entry can be neither verified nor
      // safely re-POSTed, so the !refund_id arm must strand + alert it
      // instead of silently re-selecting it every pass.
      await db.query(
        `UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb,'{refunds}','{}'::jsonb,true), ARRAY['refunds',$2::text], $3::jsonb, true) WHERE id = $1`,
        [order.id, tid, JSON.stringify({ status: "queued", source: "seller", claimed_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", attempts: 1 })],
      );
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await runSweeps(undefined, new Date());
        await runSweeps(undefined, new Date()); // second pass must be a no-op
      } finally {
        consoleError.mockRestore();
      }
      // Fail Securely: stranded unknown (leaves the candidate set) + alerted.
      const after = (await refundsOf(order.id))[tid];
      expect(after.status).toBe("unknown");
      expect(after.alerted_at).toBeTruthy();
      expect(stub.bodies).toHaveLength(0); // never re-POSTed — double-refund risk
      const ev = await db.query(
        "SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'label_refund_rejected'",
        [order.id],
      );
      expect(ev.rows[0].c).toBe(1); // exactly one terminal event across both passes
      const outbox = await db.query(
        "SELECT count(*)::int AS c FROM email_outbox WHERE dedupe_key = $1",
        [`opalert:labelrefund:${order.id}:${tid}`],
      );
      expect(outbox.rows[0].c).toBe(1); // exactly one operator alert across both passes
    } finally {
      stub.restore();
    }
  });

  it("rule 13 else-arm gates on rejected/unknown: a terminal accepted entry tallies skipped, never alerts (THI-5250 F2)", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const tidA = (order.label_purchase as { transaction_id: string }).transaction_id;
      // Two registry entries on one candidate order: A terminal `accepted`
      // (a verified earlier refund), B `pending` WITH a refund_id → the
      // candidate predicate matches via B; A must not reach the alert
      // branch through the unsound cast nor fake an "acted" tally.
      const tidB = `${tidA}b`;
      const entries = {
        [tidA]: { status: "accepted", source: "seller", claimed_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", attempts: 1, refund_id: "re_a" },
        [tidB]: { status: "pending", source: "seller", claimed_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", attempts: 1, refund_id: "re_b" },
      };
      await db.query(
        `UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb,'{refunds}','{}'::jsonb,true), '{refunds}', $2::jsonb, true) WHERE id = $1`,
        [order.id, JSON.stringify(entries)],
      );
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      let report: { acted: number; skipped: number; errored: number };
      try {
        report = (await runSweeps(undefined, new Date()))["13-refund-reconcile"];
      } finally {
        consoleError.mockRestore();
      }
      expect(report.acted).toBe(0); // B still in flight (poll: queued) → skipped; A must NOT fake an "acted"
      expect(report.skipped).toBe(2);
      expect(report.errored).toBe(0);
      const refunds = await refundsOf(order.id);
      expect(refunds[tidA].status).toBe("accepted"); // terminal truth preserved
      expect(refunds[tidA].alerted_at).toBeUndefined(); // accepted is not a failure — no alert marking
      expect(stub.bodies).toHaveLength(0); // pending is polled, never re-POSTed
      const ev = await db.query(
        "SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'label_refund_rejected'",
        [order.id],
      );
      expect(ev.rows[0].c).toBe(0); // no false terminal-failure event
    } finally {
      stub.restore();
    }
  });

  it("retryRefundEntry concurrent bump stays inside the attempt budget (THI-5250 F3)", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      await db.query(
        `UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb,'{refunds}','{}'::jsonb,true), ARRAY['refunds',$2::text], $3::jsonb, true) WHERE id = $1`,
        [order.id, tid, JSON.stringify({ status: "claiming", source: "seller", claimed_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", attempts: 2 })],
      );
      // Two racing recoveries both read attempts=2 < 3; the guarded bump
      // UPDATE lets exactly one win — no attempt overshoot, no double POST.
      const [a, b] = await Promise.all([
        retryRefundEntry(order.id, tid, "rule13-race-a"),
        retryRefundEntry(order.id, tid, "rule13-race-b"),
      ]);
      expect([a?.status, b?.status].filter(Boolean)).toEqual(["queued"]); // exactly one POST path won
      expect(stub.bodies).toHaveLength(1);
      const after = (await refundsOf(order.id))[tid];
      expect(after.attempts).toBe(3); // never 4 — no overshoot past MAX_REFUND_ATTEMPTS
      expect(after.status).toBe("queued");
    } finally {
      stub.restore();
    }
  });

  // --- THI-5261 F3 residue: the settle is status-CAS'd (settle-only-from-
  // non-terminal). Regression pair pins the guard at both call-site windows:
  // a POST-settle (default `claiming`) must never resurrect a terminal
  // entry, and the rule-13 poll window must advance queued/pending but
  // still refuse accepted/rejected/unknown. Both fail against the
  // pre-guard settle (an unguarded UPDATE overwrites any status).

  it("late settle cannot overwrite a concurrent strand — strand durable, exactly one alert (THI-5261 F3)", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      // Winner's bump CAS committed (attempts → MAX), its POST is in flight;
      // loser's stale read sees attempts >= MAX and strands the entry + fires
      // the terminal alert — the exact reproduced race interleaving.
      await db.query(
        `UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb,'{refunds}','{}'::jsonb,true), ARRAY['refunds',$2::text], $3::jsonb, true) WHERE id = $1`,
        [order.id, tid, JSON.stringify({ status: "claiming", source: "rule13", claimed_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", attempts: MAX_REFUND_ATTEMPTS })],
      );
      await strandRefundUnknown(order.id, tid, MAX_REFUND_ATTEMPTS);
      // Winner's settle arrives after the strand committed — must be refused
      // (reconcile-never-recreate): the terminal strand and its alert stay
      // durable instead of being resurrected to `queued`.
      const applied = await settleRefundEntry(order.id, tid, { refundId: "re_late", status: "queued" });
      expect(applied).toBe(false);
      const entry = (await refundsOf(order.id))[tid];
      expect(entry.status).toBe("unknown"); // strand survives — no unknown → queued overwrite
      expect(entry.refund_id).toBeUndefined(); // the lost race's outcome is discarded
      expect(entry.attempts).toBe(MAX_REFUND_ATTEMPTS); // attempt history intact
      expect(entry.alerted_at).toBeTruthy(); // terminal alert marking survives
      const ev = await db.query(
        "SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'label_refund_rejected'",
        [order.id],
      );
      expect(ev.rows[0].c).toBe(1); // exactly one terminal event — the loser's
      expect(stub.bodies).toHaveLength(0); // no POST in this test (strand + settle only)
    } finally {
      stub.restore();
    }
  });

  it("settle CAS windows: POST-settle owns claiming only; poll window advances queued/pending, never terminal (THI-5261 F3)", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const tid0 = (order.label_purchase as { transaction_id: string }).transaction_id;
      const tids = ["t_claiming", "t_queued", "t_pending", "t_accepted", "t_rejected", "t_unknown"];
      const entries: Record<string, unknown> = {
        [tid0]: { status: "claiming", source: "seller", claimed_at: "2026-01-01T00:00:00.000Z", attempts: 1 },
      };
      for (const t of tids) {
        entries[t] = { status: t.slice(2), source: "seller", claimed_at: "2026-01-01T00:00:00.000Z", attempts: 1, refund_id: `re_${t}` };
      }
      await db.query(
        `UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb,'{refunds}','{}'::jsonb,true), '{refunds}', $2::jsonb, true) WHERE id = $1`,
        [order.id, JSON.stringify(entries)],
      );
      // POST-settle window (default): applies ONLY on claiming — the D3/D4/rule-13-POST
      // callers all own a freshly claimed entry; every other status refuses.
      expect(await settleRefundEntry(order.id, tid0, { refundId: "re_ok", status: "queued" })).toBe(true);
      expect((await refundsOf(order.id))[tid0].status).toBe("queued"); // the claiming entry advanced
      for (const t of ["t_queued", "t_pending", "t_accepted", "t_rejected", "t_unknown"]) {
        expect(await settleRefundEntry(order.id, t, { refundId: "re_x", status: "accepted" })).toBe(false);
      }
      expect(await settleRefundEntry(order.id, "t_absent", { refundId: "re_x", status: "accepted" })).toBe(false); // missing entry refuses
      // Poll window (rule-13 advance): non-terminal only — claiming/queued/pending
      // advance on a carrier verdict; accepted/rejected/unknown are terminal truth.
      expect(await settleRefundEntry(order.id, "t_claiming", { refundId: "re_c", status: "rejected" }, NON_TERMINAL_REFUND_STATUSES)).toBe(true);
      expect(await settleRefundEntry(order.id, "t_queued", { refundId: "re_q", status: "accepted" }, NON_TERMINAL_REFUND_STATUSES)).toBe(true);
      expect(await settleRefundEntry(order.id, "t_pending", { refundId: "re_p", status: "accepted" }, NON_TERMINAL_REFUND_STATUSES)).toBe(true);
      for (const t of ["t_accepted", "t_rejected", "t_unknown", "t_absent"]) {
        expect(await settleRefundEntry(order.id, t, { refundId: "re_x", status: "rejected" }, NON_TERMINAL_REFUND_STATUSES)).toBe(false);
      }
      const refunds = await refundsOf(order.id);
      expect(refunds.t_queued.status).toBe("accepted"); // poll advance landed
      expect(refunds.t_pending.status).toBe("accepted");
      expect(refunds.t_accepted.status).toBe("accepted"); // terminal truth preserved
      expect(refunds.t_rejected.status).toBe("rejected");
      expect(refunds.t_unknown.status).toBe("unknown");
      expect(refunds.t_accepted.refund_id).toBe("re_t_accepted"); // refused settle wrote nothing
    } finally {
      stub.restore();
    }
  });

  it("rule 13 poll arm advances a pending entry to a terminal verdict through the non-terminal settle window (THI-5261 F3)", async () => {
    process.env.OPERATOR_ALERT_EMAIL = "ops-poll@example.test";
    const stub = shippoStub({ poll: { status: "rejected" } });
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      await db.query(
        `UPDATE orders SET label_history = jsonb_set(jsonb_set('{}'::jsonb,'{refunds}','{}'::jsonb,true), ARRAY['refunds',$2::text], $3::jsonb, true) WHERE id = $1`,
        [order.id, tid, JSON.stringify({ status: "pending", source: "seller", claimed_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", attempts: MAX_REFUND_ATTEMPTS, refund_id: "re_poll" })],
      );
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await runSweeps(undefined, new Date());
        await runSweeps(undefined, new Date()); // idempotent second pass
      } finally {
        consoleError.mockRestore();
      }
      expect(stub.bodies).toHaveLength(0); // pending is polled, never re-POSTed
      const refunds = await refundsOf(order.id);
      expect(refunds[tid].status).toBe("rejected"); // terminal verdict landed via the poll window
      expect(refunds[tid].refund_id).toBe("re_poll");
      expect(refunds[tid].alerted_at).toBeTruthy(); // rejected at MAX → exactly one alert
      const ev = await db.query(
        "SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND event_type = 'label_refund_rejected'",
        [order.id],
      );
      expect(ev.rows[0].c).toBe(1); // once across both sweeps
    } finally {
      stub.restore();
    }
  });

  it("D4 #6c follow-up: buyer early-confirm at label_issued attempts the refund", async () => {
    const stub = shippoStub();
    try {
      const order = await seedLabeledOrder();
      const tid = (order.label_purchase as { transaction_id: string }).transaction_id;
      const next = await confirmReceipt(order.id, buyerId);
      expect(next.status).toBe("delivered"); // #6c landed; confirm never blocks
      expect(stub.bodies).toHaveLength(1);
      expect((stub.bodies[0] as { transaction?: string }).transaction).toBe(tid);
      const entry = (await refundsOf(order.id))[tid];
      expect(entry.status).toBe("queued");
      expect(entry.source).toBe(`carrier_refund:${order.id}`);
    } finally {
      stub.restore();
    }
  });
});
