// PayPal-direct pay step (THI-3706 P3-d; spec §5.2 + §9 P3-d test list):
// - create_order: one `payment_channel_offered` offer row in the SAME
//   transaction when the ONE predicate (§5.4) passes for the seller and the
//   order is EUR; the offer is replay-safe (dedupe_key UNIQUE + ON CONFLICT
//   DO NOTHING). An ineligible or flag-off order is byte-for-byte today's:
//   no offer row, payment_url null, payment_channel absent (O5).
// - get_order / create_order payloads: payment_url = minted deep link +
//   payment_channel = "paypal_direct" for the buyer AND seller of record
//   (Security verdict THI-3709 Q1 — parity with Stripe payment_url exposure);
//   outsiders get not_found; a predicate that stops passing degrades
//   silently to null/absent, never errors.
// - Capability page: the §5.2 render table row-by-row — button shape
//   (`<a href>` escaped, rel="noopener noreferrer", exact copy, order id as
//   the only interpolated value), the handle appears ONLY inside the href,
//   amount = price + shipping from the stored row.
// - get_item: paypal_direct_available: true only on getPublicItem rows
//   (flag on + eligible seller + EUR); search_items never carries it; the
//   handle never rides any payload.
//
// DB-backed; Stripe faked via setStripeForTests (no network); skips without
// Postgres. Nothing here touches production config: the deployment flag is
// process.env only and unset when the process exits (like every test file).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import crypto from "node:crypto";
import type Stripe from "stripe";
import express from "express";
import type { Server } from "node:http";
import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setStripeForTests } from "../src/stripe.js";
import { registerTools } from "../src/tools.js";
import { createOrder, getOrderView } from "../src/order-flow.js";
import { orderPageLimiter, orderPageRateLimit, orderReturnPage } from "../src/web-pages.js";
import { mcpRoutes } from "../src/mcp-gate.js";
import { RateLimiter } from "../src/rate-limit.js";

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

const PAYPAL_KEYS = ["PAYPAL_DIRECT_ENABLED", "PAYPAL_SELLER_COUNTRIES"] as const;

function fakeStripeWithSession(url: string): Stripe {
  const n = crypto.randomBytes(3).toString("hex");
  return {
    checkout: {
      sessions: {
        create: async () => ({ id: `cs_${n}`, url }),
        retrieve: async (id: string) => ({ id, url }),
      },
    },
  } as unknown as Stripe;
}

// ---------------------------------------------------------------------------
// Shared DB-backed describe (create_order / getOrderView / capability page)

describe.skipIf(!available)("PayPal-direct pay step (THI-3706 P3-d, spec §5.2)", () => {
  let db: pg.Client;
  let n = 0;
  const ids: { sellerId: string; buyerId: string } = { sellerId: "", buyerId: "" };
  const HANDLE = "paybuilder";

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
  });
  afterAll(async () => {
    await db.end();
    delete process.env.PAYPAL_DIRECT_ENABLED;
    delete process.env.PAYPAL_SELLER_COUNTRIES;
    setStripeForTests(null);
  });
  beforeEach(async () => {
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE");
    n += 1;
    const s = `ps${n}`, b = `pb${n}`;
    await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3), ($4,$5,$6)",
      [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
    );
    const r = await db.query(
      `SELECT (SELECT id FROM sellers WHERE email=$1) AS seller, (SELECT id FROM sellers WHERE email=$2) AS buyer`,
      [`${s}@t.dev`, `${b}@t.dev`],
    );
    ids.sellerId = r.rows[0].seller;
    ids.buyerId = r.rows[0].buyer;
    delete process.env.PAYPAL_DIRECT_ENABLED;
    delete process.env.PAYPAL_SELLER_COUNTRIES;
    setStripeForTests(null);
  });
  afterEach(() => {
    orderPageLimiter.reset();
    delete process.env.PAYPAL_DIRECT_ENABLED;
    delete process.env.PAYPAL_SELLER_COUNTRIES;
    setStripeForTests(null);
  });

  /** Make the seeded seller predicate-eligible (handle + attested + country). */
  const makeEligible = async (country = "IT") => {
    await db.query(
      `UPDATE sellers SET paypal_me_username = $2, paypal_me_country = $3, paypal_commercial_attested_at = now()
       WHERE id = $1`,
      [ids.sellerId, HANDLE, country],
    );
  };
  const clearHandle = async () => {
    await db.query(
      `UPDATE sellers SET paypal_me_username = NULL, paypal_me_country = NULL, paypal_commercial_attested_at = NULL
       WHERE id = $1`,
      [ids.sellerId],
    );
  };

  const flagOn = () => {
    process.env.PAYPAL_DIRECT_ENABLED = "true";
    process.env.PAYPAL_SELLER_COUNTRIES = "IT,ES";
  };

  /** Pickup item (no address path) by default; opts for parcel/EUR control. */
  const seedItem = async (opts: { tier?: string; shipping?: number; price?: number; currency?: string } = {}) => {
    const item = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier, currency, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'active') RETURNING id`,
      [ids.sellerId, `Item ${n}`, opts.price ?? 10000, opts.shipping ?? 0, opts.tier ?? "local", opts.currency ?? "EUR"],
    );
    return item.rows[0].id;
  };

  const offerRows = (orderId: string) =>
    db.query<{ event_type: string; actor_type: string; actor_id: string; payload: Record<string, unknown>; dedupe_key: string }>(
      `SELECT event_type, actor_type, actor_id, payload, dedupe_key FROM order_events
       WHERE order_id = $1 AND event_type = 'payment_channel_offered'`,
      [orderId],
    );

  // --- create_order: the offer row (§5.2 + §3 answer 2) ----------------------

  it("eligible seller + EUR: one offer row in the same transaction, deep link minted on the returned order", async () => {
    flagOn();
    await makeEligible();
    const itemId = await seedItem({ tier: "parcel", shipping: 500 });
    const { order, paymentUrl } = await createOrder({ buyerId: ids.buyerId, itemId, shippingAddress: {
      name: "B", line1: "Via Roma 1", city: "Milan", postal_code: "20100", country: "IT",
    } });
    expect(order.payment_mode).toBe("off_platform");
    // Amount = price + shipping, server-derived (10000 + 500).
    expect(paymentUrl).toBe("https://paypal.me/paybuilder/105.00EUR");
    expect(order.payment_url).toBe("https://paypal.me/paybuilder/105.00EUR");
    expect(order.payment_channel).toBe("paypal_direct");

    const rows = (await offerRows(order.id)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event_type: "payment_channel_offered",
      actor_type: "system",
      actor_id: "paypal_direct",
      payload: { channel: "paypal_direct", currency: "EUR" },
      dedupe_key: `paypal_offer:${order.id}`,
    });
    // The minted link is render-time only — never persisted.
    const rawOrder = await db.query("SELECT * FROM orders WHERE id = $1", [order.id]);
    expect(JSON.stringify(rawOrder.rows[0])).not.toContain("paypal.me");
  });

  it("offer replay (dedupe_key UNIQUE + ON CONFLICT DO NOTHING): still exactly one row", async () => {
    flagOn();
    await makeEligible();
    const itemId = await seedItem();
    const { order } = await createOrder({ buyerId: ids.buyerId, itemId });
    // Replay the exact insert the flow performs — the unique dedupe_key makes
    // it a no-op (Security verdict Q5: per-order idempotent).
    await db.query(
      `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, payload, dedupe_key)
       VALUES ($1, 'payment_channel_offered', 'system', 'paypal_direct', $2::jsonb, $3)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [order.id, JSON.stringify({ channel: "paypal_direct", currency: "EUR" }), `paypal_offer:${order.id}`],
    );
    expect((await offerRows(order.id)).rows).toHaveLength(1);
  });

  it("ineligible seller: no offer row, order byte-for-byte today's (no channel field)", async () => {
    flagOn();
    await makeEligible();
    await clearHandle(); // handle cleared before the order — predicate fails
    const itemId = await seedItem();
    const { order, paymentUrl } = await createOrder({ buyerId: ids.buyerId, itemId });
    expect(paymentUrl).toBeNull();
    expect(order.payment_url).toBeNull();
    expect("payment_channel" in order).toBe(false);
    expect((await offerRows(order.id)).rows).toHaveLength(0);
  });

  it("non-EUR order: no offer row even when the seller is eligible", async () => {
    flagOn();
    await makeEligible();
    const itemId = await seedItem({ currency: "USD" });
    const { order, paymentUrl } = await createOrder({ buyerId: ids.buyerId, itemId });
    expect(paymentUrl).toBeNull();
    expect("payment_channel" in order).toBe(false);
    expect((await offerRows(order.id)).rows).toHaveLength(0);
  });

  it("flag OFF: no offer row even when the seller is eligible (O5 byte-parity)", async () => {
    await makeEligible(); // eligible, but the deployment flag is off
    const itemId = await seedItem();
    const { order, paymentUrl } = await createOrder({ buyerId: ids.buyerId, itemId });
    expect(order.payment_mode).toBe("off_platform");
    expect(paymentUrl).toBeNull();
    expect(order.payment_url).toBeNull();
    expect("payment_channel" in order).toBe(false);
    expect((await offerRows(order.id)).rows).toHaveLength(0);
  });

  it("pickup order: amount derives from the stored row (shipping stored 0)", async () => {
    flagOn();
    await makeEligible();
    const itemId = await seedItem({ price: 12500 });
    const { order, paymentUrl } = await createOrder({ buyerId: ids.buyerId, itemId });
    expect(order.fulfillment).toBe("pickup");
    expect(paymentUrl).toBe("https://paypal.me/paybuilder/125.00EUR");
  });

  // --- get_order payload: viewer parity + silent degradation ----------------

  it("offered order: buyer AND seller see payment_url + payment_channel; outsider not_found (Q1 parity)", async () => {
    flagOn();
    await makeEligible();
    const itemId = await seedItem();
    const { order } = await createOrder({ buyerId: ids.buyerId, itemId });
    const asBuyer = await getOrderView(order.id, ids.buyerId);
    const asSeller = await getOrderView(order.id, ids.sellerId);
    expect(asBuyer?.payment_url).toBe("https://paypal.me/paybuilder/100.00EUR");
    expect(asBuyer?.payment_channel).toBe("paypal_direct");
    expect(asSeller?.payment_url).toBe(asBuyer?.payment_url);
    expect(asSeller?.payment_channel).toBe("paypal_direct");
    // The handle rides the minted URL ONLY — exactly one occurrence, never a
    // payload field.
    expect(JSON.stringify(asBuyer).match(new RegExp(HANDLE, "g"))).toHaveLength(1);
    expect(asBuyer).not.toHaveProperty("paypal_me_username");
    expect(await getOrderView(order.id, crypto.randomUUID())).toBeNull();
  });

  it("predicate stops passing (handle cleared): payment_url degrades to null, channel absent, no error", async () => {
    flagOn();
    await makeEligible();
    const itemId = await seedItem();
    const { order } = await createOrder({ buyerId: ids.buyerId, itemId });
    await clearHandle();
    const view = await getOrderView(order.id, ids.buyerId);
    expect(view?.status).toBe("pending");
    expect(view?.payment_url).toBeNull();
    expect("payment_channel" in (view ?? {})).toBe(false);
  });

  it("stripe pending order: payment_url stays the Checkout session, no payment_channel (even with flag on)", async () => {
    flagOn();
    await makeEligible();
    // The seller is ALSO payout-onboarded — the stripe arm wins on a stripe
    // order regardless of PayPal eligibility.
    await db.query(
      `UPDATE sellers SET stripe_account_id = 'acct_x', stripe_onboarded_at = now(), stripe_account_country = 'IT'
       WHERE id = $1`,
      [ids.sellerId],
    );
    setStripeForTests(fakeStripeWithSession("https://pay.test/session"));
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    const itemId = await seedItem({ tier: "parcel", shipping: 500 });
    const { order } = await createOrder({ buyerId: ids.buyerId, itemId, paymentMode: "stripe", shippingAddress: {
      name: "B", line1: "Via Roma 1", city: "Milan", postal_code: "20100", country: "IT",
    } });
    expect(order.payment_mode).toBe("stripe");
    const view = await getOrderView(order.id, ids.buyerId);
    expect(view?.payment_url).toBe("https://pay.test/session");
    expect("payment_channel" in (view ?? {})).toBe(false);
    expect((await offerRows(order.id)).rows).toHaveLength(0);
  });

  // --- get_order / create_order MCP payloads (orderToPublic passthrough) ----

  it("MCP payloads: offered order carries payment_url + payment_channel for buyer and seller; create_order echoes it", async () => {
    flagOn();
    await makeEligible();
    const itemId = await seedItem();
    let create_order!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
    let get_order!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
    registerTools(
      {
        registerTool(name: string, _c: unknown, handler: typeof create_order) {
          if (name === "create_order") create_order = handler;
          if (name === "get_order") get_order = handler;
        },
      } as never,
      { seller: { id: ids.buyerId } as never },
    );
    const created = JSON.parse((await create_order({ item_id: itemId, fulfillment: "pickup" })).content[0].text);
    expect(created.order.payment_url).toBe("https://paypal.me/paybuilder/100.00EUR");
    expect(created.order.payment_channel).toBe("paypal_direct");
    expect(created.payment_url).toBe("https://paypal.me/paybuilder/100.00EUR");

    // Seller's own view of the same order (parity ruling Q1).
    let seller_get_order!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
    registerTools(
      {
        registerTool(name: string, _c: unknown, handler: typeof get_order) {
          if (name === "get_order") seller_get_order = handler;
        },
      } as never,
      { seller: { id: ids.sellerId } as never },
    );
    const asSeller = JSON.parse((await seller_get_order({ order_id: created.order.id })).content[0].text);
    expect(asSeller.order.payment_url).toBe("https://paypal.me/paybuilder/100.00EUR");
    expect(asSeller.order.payment_channel).toBe("paypal_direct");
    // The handle appears exactly once — inside payment_url, never as a field.
    expect(JSON.stringify(asSeller).match(new RegExp(HANDLE, "g"))).toHaveLength(1);
    expect(asSeller.order).not.toHaveProperty("paypal_me_username");
  });

  it("MCP payloads: ineligible order stays byte-identical — payment_url null, payment_channel absent", async () => {
    flagOn();
    const itemId = await seedItem();
    let create_order!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
    let get_order!: (a: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
    registerTools(
      {
        registerTool(name: string, _c: unknown, handler: typeof create_order) {
          if (name === "create_order") create_order = handler;
          if (name === "get_order") get_order = handler;
        },
      } as never,
      { seller: { id: ids.buyerId } as never },
    );
    const created = JSON.parse((await create_order({ item_id: itemId, fulfillment: "pickup" })).content[0].text);
    expect(created.order.payment_url).toBeNull();
    expect(created.order).not.toHaveProperty("payment_channel");
    expect(created.payment_url).toBeNull();
    const fetched = JSON.parse((await get_order({ order_id: created.order.id })).content[0].text);
    expect(fetched.order.payment_url).toBeNull();
    expect(fetched.order).not.toHaveProperty("payment_channel");
  });

  // --- capability page render table (§5.2, THI-1605 table + one row) --------

  /** Insert a pending off_platform order (+ optional offer row) directly. */
  const seedOrder = async (opts: { paymentMode?: string; status?: string; offer?: boolean; price?: number; shipping?: number; currency?: string; session?: string } = {}) => {
    const item = await seedItem({ tier: "parcel", shipping: opts.shipping ?? 500, price: opts.price, currency: opts.currency });
    const order = await db.query<{ id: string }>(
      `INSERT INTO orders (item_id, seller_id, buyer_id, status, payment_mode, price_cents, shipping_price_cents, currency, fulfillment, checkout_session_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'shipping',$9) RETURNING id`,
      [
        item, ids.sellerId, ids.buyerId, opts.status ?? "pending", opts.paymentMode ?? "off_platform",
        opts.price ?? 10500, opts.shipping ?? 500, opts.currency ?? "EUR", opts.session ?? null,
      ],
    );
    const orderId = order.rows[0].id;
    if (opts.offer) {
      await db.query(
        `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, payload, dedupe_key)
         VALUES ($1, 'payment_channel_offered', 'system', 'paypal_direct', $2::jsonb, $3)`,
        [orderId, JSON.stringify({ channel: "paypal_direct", currency: "EUR" }), `paypal_offer:${orderId}`],
      );
    }
    return orderId;
  };

  const getPage = async (orderId: string): Promise<string> => {
    const res = await fetch(`http://127.0.0.1:${port}/order/${orderId}`);
    expect(res.status).toBe(200);
    return res.text();
  };

  let server: Server;
  let port = 0;
  beforeAll(async () => {
    const app = express();
    app.get("/order/:id", orderPageRateLimit, orderReturnPage);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    port = (server.address() as import("node:net").AddressInfo).port;
  });
  afterAll(() => {
    new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("row 'predicate passes': Pay with PayPal button, exact copy, rel, handle only in href", async () => {
    flagOn();
    await makeEligible();
    const orderId = await seedOrder({ offer: true, price: 10500, shipping: 500 });
    const html = await getPage(orderId);
    expect(html).toContain("Awaiting payment");
    expect(html).toContain(
      `<a class="pay-cta" href="https://paypal.me/paybuilder/110.00EUR" rel="noopener noreferrer">Pay with PayPal</a>`,
    );
    expect(html).toContain(
      "Pay the exact total on PayPal. In PayPal's note field, paste this order reference so the seller can match your payment: " +
        orderId +
        ". Check the recipient details on the PayPal page before sending.",
    );
    expect(html).toContain("You'll come back here after paying.");
    // The handle appears exactly once — inside the href, never as text.
    expect(html.match(/paybuilder/g)).toHaveLength(1);
  });

  it("row 'predicate now fails': silent degradation to the generic hint, never an error", async () => {
    flagOn();
    await makeEligible();
    const orderId = await seedOrder({ offer: true });
    await clearHandle();
    const html = await getPage(orderId);
    expect(html).toContain("Awaiting payment");
    expect(html).not.toContain("Pay with PayPal");
    expect(html).not.toContain(`class="pay-cta"`);
    expect(html).toContain("Your assistant can track this order");
  });

  it("row 'offer absent': status + generic hint even when the seller is eligible (pre-flag order)", async () => {
    flagOn();
    await makeEligible();
    const orderId = await seedOrder({ offer: false });
    const html = await getPage(orderId);
    expect(html).toContain("Awaiting payment");
    expect(html).not.toContain("Pay with PayPal");
    expect(html).toContain("Your assistant can track this order");
  });

  it("row 'pending stripe': the existing Pay-for-this-order row is unchanged", async () => {
    flagOn();
    await makeEligible();
    setStripeForTests(fakeStripeWithSession("https://pay.test/session"));
    const orderId = await seedOrder({ paymentMode: "stripe", session: "cs_test_1" });
    const html = await getPage(orderId);
    expect(html).toContain(`<a class="pay-cta" href="https://pay.test/session">Pay for this order</a>`);
    expect(html).not.toContain("Pay with PayPal");
    expect(html).not.toContain("paypal.me");
  });

  it("row 'non-pending': no button even with an offer row on disk", async () => {
    flagOn();
    await makeEligible();
    const orderId = await seedOrder({ offer: true, status: "sold" });
    const html = await getPage(orderId);
    expect(html).toContain("Paid — awaiting shipment");
    expect(html).not.toContain("Pay with PayPal");
    expect(html).not.toContain(`class="pay-cta"`);
  });

  it("flag OFF: page byte-identical to today (O5) — no offer rows exist, predicate inert", async () => {
    await makeEligible();
    const orderId = await seedOrder({ offer: false });
    const html = await getPage(orderId);
    expect(html).toContain("Awaiting payment");
    expect(html).not.toContain("Pay with PayPal");
    expect(html).not.toContain("paypal.me");
    expect(html).not.toContain("paybuilder");
  });

  it("unknown/malformed id: identical not-found body, 200 (no-oracle)", async () => {
    flagOn();
    await makeEligible();
    const html = await getPage(crypto.randomUUID());
    expect(html).toContain("Order not found");
    expect(html).not.toContain(`class="pay-cta"`);
  });
});

// ---------------------------------------------------------------------------
// get_item / search_items over anonymous /mcp (payload snapshots; the P3-e
// item-page logo reads exactly this field).

function rpc(method: string, params: Record<string, unknown>, id: number): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

/** Extracts the first JSON-RPC message from a (possibly SSE) response body. */
function rpcBody(text: string): any {
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice("data: ".length) : text);
}

describe.skipIf(!available)("get_item paypal_direct_available flag (THI-3706 P3-d)", () => {
  let server: Server;
  let baseUrl = "";
  let db: pg.Client;
  let sellerId = "";
  let itemId = "";
  let port = 0;
  const HANDLE = "paybuilder";
  const runTag = crypto.randomBytes(4).toString("hex");

  const postMcp = async (tool: string, args: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: rpc("tools/call", { name: tool, arguments: args }, 1),
    });
    const bodyText = await res.text();
    return { status: res.status, bodyText, body: rpcBody(bodyText) };
  };
  /** The JSON-RPC result payload of a tools/call response. */
  const resultText = (body: any): string => body.result.content[0].text;

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    const app = express();
    app.set("trust proxy", 1);
    app.use(mcpRoutes({ authedLimiter: new RateLimiter(1000, 60_000), anonLimiter: new RateLimiter(1000, 60_000) }));
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    port = (server.address() as import("node:net").AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });
  afterAll(async () => {
    await db.end().catch(() => {});
    delete process.env.PAYPAL_DIRECT_ENABLED;
    delete process.env.PAYPAL_SELLER_COUNTRIES;
    new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(async () => {
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE");
    await db.query("DELETE FROM sellers WHERE email = $1", [`thi3713-${runTag}@example.test`]);
    const seller = await db.query<{ id: string }>(
      `INSERT INTO sellers (display_name, email, paypal_me_username, paypal_me_country, paypal_commercial_attested_at)
       VALUES ('Pay Step Probe Seller', $1, $2, 'IT', now()) RETURNING id`,
      [`thi3713-${runTag}@example.test`, HANDLE],
    );
    sellerId = seller.rows[0].id;
    const item = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, description, category, condition, price_cents, currency, location, shipping_tier, photo_required, status)
       VALUES ($1, 'Pay step probe camera', 'A probe listing.', 'cameras', 'good', 12300, 'EUR', 'Dublin', 'parcel', false, 'active')
       RETURNING id`,
      [sellerId],
    );
    itemId = item.rows[0].id;
    process.env.PAYPAL_DIRECT_ENABLED = "true";
    process.env.PAYPAL_SELLER_COUNTRIES = "IT,ES";
  });
  afterEach(() => {
    delete process.env.PAYPAL_DIRECT_ENABLED;
    delete process.env.PAYPAL_SELLER_COUNTRIES;
  });

  it("flag on + eligible seller: get_item carries paypal_direct_available: true, never the handle", async () => {
    const { status, bodyText, body } = await postMcp("get_item", { id: itemId });
    expect(status).toBe(200);
    const payloadText = resultText(body);
    const item = JSON.parse(payloadText).item;
    expect(item.paypal_direct_available).toBe(true);
    // Non-vacuous + handle-absent (the handle rides minted URLs only — none here).
    expect(payloadText).toContain("Pay step probe camera");
    expect(bodyText.toLowerCase().includes(HANDLE.toLowerCase())).toBe(false);
    expect(sellerId.length).toBeGreaterThan(0); // seeded state sanity
  });

  it("flag off: the field is absent (payload byte-identical to pre-P3-d)", async () => {
    delete process.env.PAYPAL_DIRECT_ENABLED;
    const { status, body } = await postMcp("get_item", { id: itemId });
    expect(status).toBe(200);
    expect(JSON.parse(resultText(body)).item).not.toHaveProperty("paypal_direct_available");
  });

  it("eligible seller, non-EUR listing: flag absent (predicate input includes currency)", async () => {
    await db.query("UPDATE items SET currency = 'USD' WHERE id = $1", [itemId]);
    const { status, body } = await postMcp("get_item", { id: itemId });
    expect(status).toBe(200);
    expect(JSON.parse(resultText(body)).item).not.toHaveProperty("paypal_direct_available");
  });

  it("search_items never carries the flag (rows without the PayPal columns) — byte-parity for every other surface", async () => {
    const { status, bodyText } = await postMcp("search_items", { q: "Pay step probe camera" });
    expect(status).toBe(200);
    expect(bodyText).toContain("Pay step probe camera");
    expect(bodyText).not.toContain("paypal_direct_available");
    expect(bodyText.toLowerCase().includes(HANDLE.toLowerCase())).toBe(false);
  });
});
