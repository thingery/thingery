// POST /api/orders/:id/shipping-suggestion (THI-6255): the buyer answers a
// carrier address suggestion that an offer acceptance kept on their behalf
// (shipping_verification.awaiting_buyer). Through the real route, the real
// order transaction and a stateful fake Stripe: keep, use (same total, changed
// quote, quote → flat), the refusals (paid, racing payment, not pending,
// closing window, second call) and who may call it. That the marker is set
// only by the offer path is pinned in tests/order-address-verification.test.ts
// and tests/offers-lifecycle.test.ts. Postgres-backed.

import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE, signSession } from "../src/auth.js";
import { cancelOrder, createOrder } from "../src/order-flow.js";
import { mountApiRoutes } from "../src/routes.js";
import { chargeTotalCents, setStripeForTests } from "../src/stripe.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
const connectionString = process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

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

const ADDRESS = { name: "Mario Rossi", line1: "Via Roma 1", city: "Milano", postal_code: "20100", country: "IT" };
const SUGGESTED = { ...ADDRESS, line1: "Via Roma 1/A", postal_code: "20121" };
const CHECKED_AT = "2026-12-28T10:00:00.000Z";
const AWAITING = { status: "suggested", kept: true, suggestion: SUGGESTED, checked_at: CHECKED_AT, awaiting_buyer: true };
/** EasyPost POST /v2/shipments: one EUR rate at €7.33. */
const EASYPOST_RATE = { id: "shp_s1", rates: [{ id: "rate_s1", carrier: "DPD", service: "Classic", rate: "7.33", currency: "EUR" }] };

type FakeSession = { id: string; url: string; status: "open" | "expired" | "complete"; payment_status: string; amounts: number[] };

describe.skipIf(!available)("POST /api/orders/:id/shipping-suggestion (DB)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  let n = 0;
  let sellerId = "";
  let buyerId = "";
  let itemId = "";
  let sessions: Map<string, FakeSession>;
  /** Called between the route's paid-check and its expiry — simulates a payment landing mid-change. */
  let beforeExpire: ((session: FakeSession) => void) | undefined;
  let byIdempotencyKey: Map<string, FakeSession>;
  /** Number of upcoming expire calls that fail without changing the session (a Stripe outage). */
  let expireOutage = 0;
  let onRetrieve: ((id: string) => Promise<void>) | undefined;
  const realFetch = globalThis.fetch;

  const bearer = (id: string) => `Bearer thgs_${signSession(id)}`;
  const respond = (orderId: string, body: unknown, headers: Record<string, string>) =>
    realFetch(`${base}/api/orders/${orderId}/shipping-suggestion`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const asBuyer = (orderId: string, choice: string) => respond(orderId, { choice }, { Authorization: bearer(buyerId) });
  const orderRow = async (orderId: string) => (await db.query("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
  /** One order's events. Rows written by one transaction share created_at, so
   *  their relative order is not defined — look events up by type, never by position. */
  const eventsOf = async (orderId: string) =>
    (await db.query<{ event_type: string; reason: string | null; payload: Record<string, unknown> }>(
      "SELECT event_type, reason, payload FROM order_events WHERE order_id = $1",
      [orderId],
    )).rows;
  const eventsOfType = async (orderId: string, type: string) => (await eventsOf(orderId)).filter((e) => e.event_type === type);

  /** Stateful Stripe fake: sessions can be created, expired (only while open) and read back.
   *  Like Stripe, a repeated idempotency key replays the SAME session, whatever became of it. */
  const fakeStripe = () =>
    ({
      checkout: {
        sessions: {
          create: async (params: Stripe.Checkout.SessionCreateParams, opts?: { idempotencyKey?: string }) => {
            const replayed = opts?.idempotencyKey ? byIdempotencyKey.get(opts.idempotencyKey) : undefined;
            if (replayed) return replayed;
            const id = `cs_sugg_${n}_${sessions.size + 1}`;
            const session: FakeSession = {
              id, url: `https://pay.test/${id}`, status: "open", payment_status: "unpaid",
              amounts: params.line_items!.map((line) => line.price_data!.unit_amount!),
            };
            sessions.set(id, session);
            if (opts?.idempotencyKey) byIdempotencyKey.set(opts.idempotencyKey, session);
            return session;
          },
          expire: async (id: string) => {
            const session = sessions.get(id)!;
            beforeExpire?.(session);
            if (expireOutage > 0) {
              expireOutage -= 1;
              throw new Error("stripe unavailable");
            }
            if (session.status !== "open") throw new Error("Only Checkout Sessions with a status in [open] can be expired.");
            session.status = "expired";
            session.url = null as never;
            return session;
          },
          retrieve: async (id: string) => {
            await onRetrieve?.(id);
            return sessions.get(id)!;
          },
        },
      },
    }) as unknown as Stripe;

  /** Carrier traffic only; calls to the test server pass through untouched. */
  const stubCarrier = (shipments: () => { ok: boolean; status?: number; json: () => Promise<unknown> }) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith(base)) return realFetch(input as never, init);
      return shipments() as never;
    });

  /** A pending card order to ADDRESS whose kept suggestion is still the buyer's to answer. */
  async function pendingOrder(opts: { paymentMode?: "stripe" | "off_platform" } = {}) {
    const { order } = await createOrder({
      buyerId, itemId, shippingAddress: ADDRESS, paymentMode: opts.paymentMode ?? "stripe",
    });
    await db.query("UPDATE orders SET shipping_verification = $2::jsonb WHERE id = $1", [order.id, JSON.stringify(AWAITING)]);
    return (await orderRow(order.id)) as Awaited<ReturnType<typeof orderRow>>;
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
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
    server?.close();
    await db.end().catch(() => {});
  });
  beforeEach(async () => {
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers, account_addresses RESTART IDENTITY CASCADE");
    n += 1;
    const made = await db.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3), ($4, $5, $6) RETURNING id`,
      [`thg_ss${n}`, `ss${n}`, `ss${n}@t.dev`, `thg_sb${n}`, `sb${n}`, `sb${n}@t.dev`],
    );
    sellerId = made.rows[0].id;
    buyerId = made.rows[1].id;
    await db.query("UPDATE sellers SET stripe_account_id = $2, stripe_onboarded_at = now() WHERE id = $1", [sellerId, `acct_ss${n}`]);
    await db.query(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country, is_default)
       VALUES ($1, 'Home', 'Seller', 'Via Orig 1', 'Turin', '10121', 'IT', true)`,
      [sellerId],
    );
    itemId = (await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier, weight_grams)
       VALUES ($1, $2, 10000, 500, 'parcel', 2000) RETURNING id`,
      [sellerId, `Suggestion item ${n}`],
    )).rows[0].id;
    sessions = new Map();
    byIdempotencyKey = new Map();
    expireOutage = 0;
    onRetrieve = undefined;
    beforeExpire = undefined;
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    delete process.env.EASYPOST_API_KEY;
    setStripeForTests(fakeStripe());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.EASYPOST_API_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    setStripeForTests(null);
  });

  it("only the buyer, by session bearer: anonymous and cookie → 401, seller → 404, bad input → 400/404; nothing changes", async () => {
    const order = await pendingOrder();
    expect((await respond(order.id, { choice: "use" }, {})).status).toBe(401);
    const cookieOnly = await respond(order.id, { choice: "use" }, { Cookie: `${SESSION_COOKIE}=${signSession(buyerId)}` });
    expect(cookieOnly.status).toBe(401);
    expect((await cookieOnly.json()).code).toBe("session_required");

    // The seller gets the same 404 as a stranger — and no hint that a suggestion exists.
    const seller = await respond(order.id, { choice: "use" }, { Authorization: bearer(sellerId) });
    expect(seller.status).toBe(404);
    expect(await seller.json()).toEqual({ error: "Order not found.", code: "not_found" });

    for (const body of [{}, { choice: "maybe" }, { choice: "use", address: SUGGESTED }]) {
      const bad = await respond(order.id, body, { Authorization: bearer(buyerId) });
      expect(bad.status).toBe(400);
      expect((await bad.json()).code).toBe("invalid_request");
    }
    expect((await asBuyer("not-a-uuid", "use")).status).toBe(404);
    expect((await asBuyer("00000000-0000-4000-8000-000000000000", "use")).status).toBe(404);

    expect(await orderRow(order.id)).toEqual(order);
    expect(sessions.size).toBe(1);
  });

  it("keep: clears the marker and nothing else; a second answer is refused", async () => {
    const order = await pendingOrder();
    // Before answering: the buyer's get_order shows the question, both addresses and the pay link.
    const tools = await import("../src/tools.js");
    const { getOrderView } = await import("../src/order-flow.js");
    const asked = tools.orderForViewer((await getOrderView(order.id, buyerId))!, buyerId);
    expect(asked.shipping_verification).toEqual({ ...AWAITING, current: ADDRESS });
    expect(asked.payment_url).toBe(`https://pay.test/${order.checkout_session_id}`);
    expect(tools.orderForViewer((await getOrderView(order.id, sellerId))!, sellerId).shipping_verification)
      .toEqual({ status: "suggested", checked_at: CHECKED_AT });
    const res = await asBuyer(order.id, "keep");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const body = await res.json();
    expect(body.order.shipping_verification).toEqual({ status: "suggested", kept: true, suggestion: SUGGESTED, checked_at: CHECKED_AT });
    expect(body.order.total_price_cents).toBe(11070); // 100.00 + 5.00 shipping + 5.70 fee, unchanged
    expect(body.payment_url).toBe(`https://pay.test/${order.checkout_session_id}`);

    const after = await orderRow(order.id);
    expect(after.shipping_verification).toEqual({ status: "suggested", kept: true, suggestion: SUGGESTED, checked_at: CHECKED_AT });
    expect({ ...after, shipping_verification: null, updated_at: null }).toEqual({ ...order, shipping_verification: null, updated_at: null });
    expect(sessions.size).toBe(1);
    expect(sessions.get(order.checkout_session_id)!.status).toBe("open");

    for (const choice of ["keep", "use"]) {
      const again = await asBuyer(order.id, choice);
      expect(again.status).toBe(409);
      expect((await again.json()).code).toBe("no_pending_suggestion");
    }
    expect(sessions.size).toBe(1);
  });

  it("use, same total: ships to the suggestion and replaces the Checkout session; events carry no address data", async () => {
    const order = await pendingOrder();
    const res = await asBuyer(order.id, "use");
    expect(res.status).toBe(200);
    const body = await res.json();

    const after = await orderRow(order.id);
    expect(after.shipping_address).toEqual(SUGGESTED);
    expect(after.shipping_verification).toEqual({ status: "suggested", accepted: true, checked_at: CHECKED_AT });
    expect(after).toMatchObject({ status: "pending", price_cents: 10000, shipping_price_cents: 500, label_quote: null, buyer_protection_fee_cents: 570 });
    expect(after.payment_deadline).toEqual(order.payment_deadline);

    // The old session can no longer be paid; the new one charges exactly the order's total.
    expect(after.checkout_session_id).not.toBe(order.checkout_session_id);
    expect(sessions.get(order.checkout_session_id)!.status).toBe("expired");
    const replacement = sessions.get(after.checkout_session_id)!;
    expect(replacement.status).toBe("open");
    expect(replacement.amounts).toEqual([10000, 500, 570]);
    expect(replacement.amounts.reduce((sum, cents) => sum + cents, 0)).toBe(chargeTotalCents(after));

    // Response: the buyer's get_order shape plus the new payment_url.
    expect(body.payment_url).toBe(replacement.url);
    expect(body.order).toMatchObject({
      id: order.id, status: "pending", total_price_cents: 11070, payment_url: replacement.url,
      shipping: { mode: "flat", amount_cents: 500 },
      shipping_verification: { status: "suggested", accepted: true, checked_at: CHECKED_AT },
    });

    expect(await eventsOfType(order.id, "shipping_suggestion_resolved")).toEqual([
      { event_type: "shipping_suggestion_resolved", reason: "use", payload: { previous_total_cents: 11070, total_cents: 11070 } },
    ]);
    const logged = JSON.stringify(await eventsOf(order.id));
    for (const value of [SUGGESTED.line1, SUGGESTED.postal_code, ADDRESS.postal_code, ADDRESS.name, ADDRESS.city]) {
      expect(logged).not.toContain(value);
    }

    const again = await asBuyer(order.id, "use");
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe("no_pending_suggestion");
    expect(sessions.size).toBe(2);
  });

  it("use, changed quote: the new address is re-quoted and the new session's lines equal the new charge total", async () => {
    const order = await pendingOrder(); // created with no carrier configured: flat 5.00
    process.env.EASYPOST_API_KEY = "EZAK_test_suggestion";
    stubCarrier(() => ({ ok: true, json: async () => EASYPOST_RATE }));

    const res = await asBuyer(order.id, "use");
    expect(res.status).toBe(200);
    const body = await res.json();

    const after = await orderRow(order.id);
    expect(after.shipping_price_cents).toBe(0); // quote mode supersedes the flat amount
    expect(after.label_quote).toMatchObject({ amount_cents: 733, rate_id: "rate_s1", destination: { postal_code: SUGGESTED.postal_code } });
    expect(after.buyer_protection_fee_cents).toBe(570); // the item price did not change
    const replacement = sessions.get(after.checkout_session_id)!;
    expect(replacement.amounts).toEqual([10000, 733, 570]);
    expect(replacement.amounts.reduce((sum, cents) => sum + cents, 0)).toBe(chargeTotalCents(after));
    expect(chargeTotalCents(after)).toBe(11303);
    expect(sessions.get(order.checkout_session_id)!.status).toBe("expired");

    expect(body.order).toMatchObject({ total_price_cents: 11303, shipping: { mode: "label_quote", amount_cents: 733 } });
    expect(body.payment_url).toBe(replacement.url);
    expect(await eventsOfType(order.id, "label_quote_created")).toEqual([
      { event_type: "label_quote_created", reason: "buyer_paid_quote", payload: { carrier: "DPD", amount_cents: 733 } },
    ]);
    expect(await eventsOfType(order.id, "shipping_suggestion_resolved")).toEqual([
      { event_type: "shipping_suggestion_resolved", reason: "use", payload: { previous_total_cents: 11070, total_cents: 11303 } },
    ]);
  });

  it("use, quote no longer available: a quote-mode order falls back to the listing's flat shipping", async () => {
    process.env.EASYPOST_API_KEY = "EZAK_test_suggestion";
    const carrier = stubCarrier(() => ({ ok: true, json: async () => EASYPOST_RATE }));
    const order = await pendingOrder();
    expect(order).toMatchObject({ shipping_price_cents: 0, label_quote: { amount_cents: 733 } });
    carrier.mockRestore();
    stubCarrier(() => ({ ok: false, status: 503, json: async () => ({ error: { message: "down" } }) }));

    const res = await asBuyer(order.id, "use");
    expect(res.status).toBe(200);
    const after = await orderRow(order.id);
    expect(after).toMatchObject({ shipping_price_cents: 500, label_quote: null });
    const replacement = sessions.get(after.checkout_session_id)!;
    expect(replacement.amounts).toEqual([10000, 500, 570]);
    expect(replacement.amounts.reduce((sum, cents) => sum + cents, 0)).toBe(chargeTotalCents(after));
    expect((await res.json()).order.total_price_cents).toBe(11070);
  });

  it("use on a paid order is refused and changes nothing — before or during the change", async () => {
    // Paid before the request: refused at the paid-check, no replacement is even created.
    const paid = await pendingOrder();
    Object.assign(sessions.get(paid.checkout_session_id)!, { status: "complete", payment_status: "paid" });
    const refused = await asBuyer(paid.id, "use");
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("order_already_paid");
    expect(await orderRow(paid.id)).toEqual(paid);
    expect(sessions.size).toBe(1);
    await db.query("DELETE FROM orders WHERE id = $1", [paid.id]); // free the listing for the second case
    await db.query("UPDATE items SET status = 'active' WHERE id = $1", [itemId]);

    // Paid between the paid-check and the expiry: Stripe refuses to expire, so the
    // replacement is killed and the order stays exactly as the payment charged it.
    const racing = await pendingOrder();
    beforeExpire = (session) => {
      if (session.id === racing.checkout_session_id) Object.assign(session, { status: "complete", payment_status: "paid" });
    };
    const lost = await asBuyer(racing.id, "use");
    expect(lost.status).toBe(409);
    expect((await lost.json()).code).toBe("order_already_paid");
    expect(await orderRow(racing.id)).toEqual(racing);
    expect((await eventsOf(racing.id)).map((e) => e.event_type)).not.toContain("shipping_suggestion_resolved");
    const others = [...sessions.values()].filter((s) => s.id !== paid.checkout_session_id && s.id !== racing.checkout_session_id);
    expect(others.map((s) => s.status)).toEqual(["expired"]); // the replacement cannot be paid either
    // The marker survives: once the webhook settles the order the choice simply stops being offered.
    expect((await orderRow(racing.id)).shipping_verification.awaiting_buyer).toBe(true);
  });

  it("refused when the order is not pending, or too little of the payment window is left", async () => {
    const order = await pendingOrder();
    for (const status of ["cancelled", "sold"]) {
      await db.query("UPDATE orders SET status = $2 WHERE id = $1", [order.id, status]);
      const snapshot = await orderRow(order.id);
      for (const choice of ["use", "keep"]) {
        const res = await asBuyer(order.id, choice);
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe("order_not_pending");
      }
      expect(await orderRow(order.id)).toEqual(snapshot);
    }
    // Stripe needs 30 minutes on a new session: with 10 left the address change is refused, keep still works.
    await db.query("UPDATE orders SET status = 'pending', payment_deadline = now() + interval '10 minutes' WHERE id = $1", [order.id]);
    const closing = await asBuyer(order.id, "use");
    expect(closing.status).toBe(409);
    expect((await closing.json()).code).toBe("payment_window_closing");
    expect((await orderRow(order.id)).shipping_address).toEqual(ADDRESS);
    expect(sessions.size).toBe(1);
    expect((await asBuyer(order.id, "keep")).status).toBe(200);
  });

  it("use on an off-platform order changes the address only: no quote, no Checkout session", async () => {
    await db.query("UPDATE sellers SET stripe_account_id = NULL, stripe_onboarded_at = NULL WHERE id = $1", [sellerId]);
    const order = await pendingOrder({ paymentMode: "off_platform" });
    const res = await asBuyer(order.id, "use");
    expect(res.status).toBe(200);
    const after = await orderRow(order.id);
    expect(after.shipping_address).toEqual(SUGGESTED);
    expect(after.shipping_verification).toEqual({ status: "suggested", accepted: true, checked_at: CHECKED_AT });
    expect(after).toMatchObject({ payment_mode: "off_platform", shipping_price_cents: 500, label_quote: null, checkout_session_id: null });
    expect(sessions.size).toBe(0);
    expect((await res.json()).payment_url).toBeNull();
  });

  it("use after a failed attempt: the retry gets a session that can be paid, never a replayed dead one", async () => {
    const order = await pendingOrder();
    // Stripe cannot expire the old session right now: refused, nothing changes, the replacement is killed.
    expireOutage = 1;
    const failed = await asBuyer(order.id, "use");
    expect(failed.status).toBe(409);
    expect(await orderRow(order.id)).toEqual(order);
    expect([...sessions.values()].filter((s) => s.id !== order.checkout_session_id).map((s) => s.status)).toEqual(["expired"]);

    const retried = await asBuyer(order.id, "use");
    expect(retried.status).toBe(200);
    const after = await orderRow(order.id);
    const live = sessions.get(after.checkout_session_id)!;
    expect(live.status).toBe("open");
    expect(live.amounts).toEqual([10000, 500, 570]);
    expect((await retried.json()).payment_url).toBe(live.url);
    expect(after.shipping_address).toEqual(SUGGESTED);
    expect(sessions.get(order.checkout_session_id)!.status).toBe("expired");
  });

  it("a dead stored session is repaired before either answer is taken — or refused with the marker intact", async () => {
    // An earlier attempt expired the session and then failed to save: the row still points at it.
    const kept = await pendingOrder();
    sessions.get(kept.checkout_session_id)!.status = "expired";
    const keep = await asBuyer(kept.id, "keep");
    expect(keep.status).toBe(200);
    const afterKeep = await orderRow(kept.id);
    const repaired = sessions.get(afterKeep.checkout_session_id)!;
    expect(afterKeep.checkout_session_id).not.toBe(kept.checkout_session_id);
    expect(repaired.status).toBe("open");
    expect(repaired.amounts).toEqual([10000, 500, 570]); // the stored amounts: keep changes no money
    expect(repaired.amounts.reduce((sum, cents) => sum + cents, 0)).toBe(chargeTotalCents(afterKeep));
    expect((await keep.json()).payment_url).toBe(repaired.url);
    expect(afterKeep.shipping_address).toEqual(ADDRESS);
    expect(afterKeep.shipping_verification).not.toHaveProperty("awaiting_buyer");
    await db.query("DELETE FROM orders WHERE id = $1", [kept.id]);
    await db.query("UPDATE items SET status = 'active' WHERE id = $1", [itemId]);

    const used = await pendingOrder();
    sessions.get(used.checkout_session_id)!.status = "expired";
    const use = await asBuyer(used.id, "use");
    expect(use.status).toBe(200);
    const afterUse = await orderRow(used.id);
    expect(sessions.get(afterUse.checkout_session_id)!.status).toBe("open");
    expect((await use.json()).payment_url).toBe(sessions.get(afterUse.checkout_session_id)!.url);
    expect(afterUse.shipping_address).toEqual(SUGGESTED);
    await db.query("DELETE FROM orders WHERE id = $1", [used.id]);
    await db.query("UPDATE items SET status = 'active' WHERE id = $1", [itemId]);

    // Too little of the window left to mint a session: neither answer may leave an unpayable order
    // looking settled — both refuse and the question stays open.
    const late = await pendingOrder();
    sessions.get(late.checkout_session_id)!.status = "expired";
    await db.query("UPDATE orders SET payment_deadline = now() + interval '10 minutes' WHERE id = $1", [late.id]);
    const snapshot = await orderRow(late.id);
    for (const choice of ["keep", "use"]) {
      const refused = await asBuyer(late.id, choice);
      expect(refused.status).toBe(409);
      expect((await refused.json()).code).toBe("payment_window_closing");
    }
    expect(await orderRow(late.id)).toEqual(snapshot);
    expect(snapshot.shipping_verification.awaiting_buyer).toBe(true);
  });

  it("a new session that cannot be read back as open is expired again, and nothing changes", async () => {
    const order = await pendingOrder();
    // Stripe creates the replacement but the read-back fails: nobody may rely on that session.
    onRetrieve = async (id) => {
      if (id !== order.checkout_session_id) throw new Error("stripe unavailable");
    };
    const res = await asBuyer(order.id, "use");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("inconsistent_state");
    expect(await orderRow(order.id)).toEqual(order);
    expect(sessions.get(order.checkout_session_id)!.status).toBe("open"); // the order is still payable as it was
    const minted = [...sessions.values()].filter((s) => s.id !== order.checkout_session_id);
    expect(minted.map((s) => s.status)).toEqual(["expired"]); // not left payable next to it
  });

  it("keep refuses while payment is under way, with the marker intact", async () => {
    const order = await pendingOrder();
    Object.assign(sessions.get(order.checkout_session_id)!, { status: "complete", payment_status: "paid" });
    const res = await asBuyer(order.id, "keep");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("order_already_paid");
    expect(await orderRow(order.id)).toEqual(order);
  });

  it("cancel racing an address change expires the session the order ends up with", async () => {
    const order = await pendingOrder();
    // While cancel is checking the session it read, a `use` commits a replacement session.
    let replacementId = "";
    onRetrieve = async (id) => {
      if (id !== order.checkout_session_id || replacementId) return;
      replacementId = `cs_sugg_${n}_raced`;
      sessions.set(replacementId, { id: replacementId, url: "https://pay.test/raced", status: "open", payment_status: "unpaid", amounts: [10000, 500, 570] });
      await db.query("UPDATE orders SET checkout_session_id = $2 WHERE id = $1", [order.id, replacementId]);
    };
    const cancelled = await cancelOrder(order.id, buyerId, "changed mind");
    expect(cancelled.status).toBe("cancelled");
    expect(sessions.get(order.checkout_session_id)!.status).toBe("expired");
    expect(sessions.get(replacementId)!.status).toBe("expired"); // nothing payable is left on a cancelled order
  });
});
