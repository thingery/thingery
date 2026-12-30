// Offers lifecycle, PR 1b (spec docs/specs/price-offers.md, THI-4936):
// accept → order handoff (agreed price, 24h window), reject, counter chains,
// auto-accept (+ graceful degradation when the order machinery refuses),
// floor auto-reject on buyer counters, withdraw, repair-time item re-check,
// compensation, counter bounds (THI-5014 flags). DB-backed: a reachable
// Postgres is required (same contract as tests/orders.test.ts).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it, beforeAll, afterAll, afterEach, vi } from "vitest";
import {
  createOffer,
  saveOfferSettings,
  MAX_MONEY_CENTS,
  MAX_OFFERS_PER_LISTING,
  type OfferRow,
} from "../src/offers.js";
import { acceptOffer, cancelOffer, counterOffer, rejectOffer } from "../src/offers-lifecycle.js";
import { createOrder, OrderFlowError } from "../src/order-flow.js";
import { chargeTotalCents, setStripeForTests } from "../src/stripe.js";
import { __resetAddressVerificationForTests } from "../src/address-verification.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");

const ADDRESS = { name: "Buyer Test", line1: "Via Test 1", city: "Milano", postal_code: "20100", country: "IT" };

let client: pg.Client;

beforeAll(async () => {
  client = new pg.Client({
    connectionString:
      process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery",
  });
  await client.connect();
  await client.query(readFileSync(schemaPath, "utf8"));
  await client.query(
    "TRUNCATE item_offers, offer_buyer_quota, order_events, webhook_events, orders, items, item_availability, sellers RESTART IDENTITY CASCADE",
  );
});

afterAll(async () => {
  await client.end();
});

let n = 0;
/** Seeds a seller pair + one active listing; returns the ids. */
async function seedListing(opts?: {
  priceCents?: number;
  currency?: string;
  status?: string;
}): Promise<{ sellerId: string; buyerId: string; itemId: string; priceCents: number }> {
  n += 1;
  const s = `offerl-s${n}`;
  const b = `offerl-b${n}`;
  const sellers = await client.query<{ id: string; email: string }>(
    "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3), ($4, $5, $6) RETURNING id, email",
    [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
  );
  const priceCents = opts?.priceCents ?? 10000;
  const item = await client.query<{ id: string }>(
    `INSERT INTO items (seller_id, title, price_cents, currency, status)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [sellers.rows[0].id, `Lifecycle item ${n}`, priceCents, opts?.currency ?? "EUR", opts?.status ?? "active"],
  );
  return {
    sellerId: sellers.rows[0].id,
    buyerId: sellers.rows[1].id,
    itemId: item.rows[0].id,
    priceCents,
  };
}

async function offerRow(id: string): Promise<OfferRow> {
  const r = await client.query<OfferRow>("SELECT * FROM item_offers WHERE id = $1", [id]);
  return r.rows[0];
}

async function notifFor(eventType: string, recipientId: string): Promise<Record<string, any> | undefined> {
  const r = await client.query(
    "SELECT * FROM notifications WHERE event_type = $1 AND recipient_id = $2",
    [eventType, recipientId],
  );
  return r.rows[0];
}

async function errOf(p: () => Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p();
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return { code: e.code ?? "?", message: e.message ?? "" };
  }
  throw new Error("expected the call to throw");
}

/** A buyer offer that passes the min-offer floor and no rules. */
async function buyerOffer(ids: { itemId: string; buyerId: string }, amountCents?: number) {
  const price = (await client.query<{ price_cents: number }>("SELECT price_cents FROM items WHERE id = $1", [ids.itemId])).rows[0].price_cents;
  const res = await createOffer({ itemId: ids.itemId, buyerId: ids.buyerId, amountCents: amountCents ?? price });
  expect(res.autoRejected).toBe(false);
  return res.offer;
}

// ---------------------------------------------------------------------------
// Accept → order handoff

describe("acceptOffer", () => {
  it("seller accept creates the order at the agreed price with a 24h window", async () => {
    const ids = await seedListing({ priceCents: 10000 });
    const offer = await buyerOffer(ids, 8000);
    const { offer: accepted, orderId } = await acceptOffer(offer.id, ids.sellerId, { shippingAddress: ADDRESS });
    expect(accepted.status).toBe("accepted");
    expect(accepted.order_id).toBe(orderId);
    expect(accepted.decided_at).not.toBeNull();
    const order = (await client.query("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
    expect(order.price_cents).toBe(8000); // agreed price, not listed 10000
    expect(order.buyer_id).toBe(ids.buyerId);
    expect(order.seller_id).toBe(ids.sellerId);
    expect(order.payment_deadline).not.toBeNull();
    const item = (await client.query("SELECT status FROM items WHERE id = $1", [ids.itemId])).rows[0];
    expect(item.status).toBe("reserved");
    // notifications: both parties, strictly the accept vocabulary
    expect(await notifFor("buyer.offer_accepted", ids.buyerId)).toBeDefined();
    expect(await notifFor("seller.offer_accepted", ids.sellerId)).toBeDefined();
  });

  it("only the recipient can accept; a decided offer is illegal", async () => {
    const ids = await seedListing();
    const offer = await buyerOffer(ids, 6000);
    expect((await errOf(() => acceptOffer(offer.id, ids.buyerId, { shippingAddress: ADDRESS }))).code).toBe("not_recipient");
    await acceptOffer(offer.id, ids.sellerId, { shippingAddress: ADDRESS });
    expect((await errOf(() => acceptOffer(offer.id, ids.sellerId, { shippingAddress: ADDRESS }))).code).toBe("illegal");
  });

  it("accept against a non-active listing lands terminal rejected + notifies both", async () => {
    const ids = await seedListing();
    const offer = await buyerOffer(ids, 7000);
    await client.query("UPDATE items SET status = 'reserved' WHERE id = $1", [ids.itemId]);
    expect((await errOf(() => acceptOffer(offer.id, ids.sellerId))).code).toBe("item_unavailable");
    const row = await offerRow(offer.id);
    expect(row.status).toBe("rejected"); // terminal, never re-armed (THI-5014)
    expect(await notifFor("buyer.offer_rejected", ids.buyerId)).toBeDefined();
    expect(await notifFor("seller.offer_rejected", ids.sellerId)).toBeDefined();
  });

  it("compensates back to pending when the order machinery refuses", async () => {
    const ids = await seedListing();
    const offer = await buyerOffer(ids, 7500);
    // Availability engine delists the listing AFTER the offer exists —
    // items.status stays 'active', so the accept CAS passes and the refusal
    // happens inside createOrder (THI-3122 hidden fence).
    await client.query(
      `INSERT INTO item_availability (item_id, status, signal_count, last_signal, verify_since)
       VALUES ($1, 'delisted', 2, 'http_404', now())`,
      [ids.itemId],
    );
    expect((await errOf(() => acceptOffer(offer.id, ids.sellerId, { shippingAddress: ADDRESS })))).toMatchObject({
      code: "not_found",
    });
    const row = await offerRow(offer.id);
    expect(row.status).toBe("pending"); // compensation: offer stands, order never happened
    expect(row.order_id).toBeNull();
    expect(row.decided_at).not.toBeNull(); // a decision attempt happened
    expect(await notifFor("buyer.offer_accepted", ids.buyerId)).toBeUndefined(); // no accept noise
    // and a retry after relisting succeeds end-to-end
    await client.query("DELETE FROM item_availability WHERE item_id = $1", [ids.itemId]);
    const { orderId } = await acceptOffer(offer.id, ids.sellerId, { shippingAddress: ADDRESS });
    expect(orderId).toBeTruthy();
  });

  it("accept without an address on a shippable item refuses; the offer stays pending", async () => {
    const ids = await seedListing();
    const offer = await buyerOffer(ids, 7000);
    expect((await errOf(() => acceptOffer(offer.id, ids.sellerId))).code).toBe("shipping_address_required");
    const row = await offerRow(offer.id);
    expect(row.status).toBe("pending"); // compensation, not stuck accepted
  });
});

// ---------------------------------------------------------------------------
// Reject / withdraw

describe("rejectOffer / cancelOffer", () => {
  it("seller rejects; the buyer (author) is notified", async () => {
    const ids = await seedListing();
    const offer = await buyerOffer(ids, 6000);
    const rejected = await rejectOffer(offer.id, ids.sellerId);
    expect(rejected.status).toBe("rejected");
    expect(rejected.decided_at).not.toBeNull();
    expect(await notifFor("buyer.offer_rejected", ids.buyerId)).toBeDefined();
    expect(await notifFor("seller.offer_rejected", ids.sellerId)).toBeUndefined();
  });

  it("reject/withdraw authority is derived from created_by", async () => {
    const ids = await seedListing();
    const offer = await buyerOffer(ids, 6000);
    expect((await errOf(() => rejectOffer(offer.id, ids.buyerId))).code).toBe("not_recipient");
    expect((await errOf(() => cancelOffer(offer.id, ids.sellerId))).code).toBe("not_recipient");
    const cancelled = await cancelOffer(offer.id, ids.buyerId);
    expect(cancelled.status).toBe("cancelled");
    expect(await notifFor("seller.offer_cancelled", ids.sellerId)).toBeDefined();
    expect(await notifFor("buyer.offer_cancelled", ids.buyerId)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Counter chains

describe("counterOffer", () => {
  it("chains buyer→seller→buyer with parent links and a chain currency", async () => {
    const ids = await seedListing({ priceCents: 10000 });
    const first = await buyerOffer(ids, 8000);
    const sellerCounter = await counterOffer(first.id, ids.sellerId, 9000);
    expect(sellerCounter.autoRejected).toBe(false);
    expect(sellerCounter.counter.status).toBe("pending");
    expect(sellerCounter.counter.created_by).toBe("seller");
    expect(sellerCounter.counter.parent_offer_id).toBe(first.id);
    expect((await offerRow(first.id)).status).toBe("countered");
    expect(await notifFor("buyer.offer_countered", ids.buyerId)).toBeDefined();

    const buyerCounter = await counterOffer(sellerCounter.counter.id, ids.buyerId, 9500);
    expect(buyerCounter.counter.parent_offer_id).toBe(sellerCounter.counter.id);
    expect(buyerCounter.counter.created_by).toBe("buyer");
    expect(buyerCounter.counter.currency).toBe("EUR");
    expect((await offerRow(sellerCounter.counter.id)).status).toBe("countered");
    expect(await notifFor("seller.offer_countered", ids.sellerId)).toBeDefined();
    // chain stays one-pending: exactly one pending row for the pair
    const pending = await client.query(
      "SELECT * FROM item_offers WHERE item_id = $1 AND buyer_id = $2 AND status = 'pending'",
      [ids.itemId, ids.buyerId],
    );
    expect(pending.rows).toHaveLength(1);
    expect(pending.rows[0].id).toBe(buyerCounter.counter.id);
  });

  it("seller counters are free-priced; buyer counters must clear the min-offer floor", async () => {
    const ids = await seedListing({ priceCents: 10000 });
    const offer = await buyerOffer(ids, 8000);
    // seller counter below the 50% line: allowed
    const low = await counterOffer(offer.id, ids.sellerId, 1000);
    expect(low.counter.status).toBe("pending");
    // buyer counter below the min-offer floor: refused at the door, no row
    const rowsBefore = await client.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM item_offers WHERE item_id = $1 AND buyer_id = $2",
      [ids.itemId, ids.buyerId],
    );
    expect((await errOf(() => counterOffer(low.counter.id, ids.buyerId, 4999))).code).toBe("offer_too_low");
    const rowsAfter = await client.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM item_offers WHERE item_id = $1 AND buyer_id = $2",
      [ids.itemId, ids.buyerId],
    );
    expect(rowsAfter.rows[0].n).toBe(rowsBefore.rows[0].n);
    expect((await offerRow(low.counter.id)).status).toBe("pending"); // parent untouched
  });

  it("buyer counter below the floor rule is born rejected, parent stays pending", async () => {
    const ids = await seedListing({ priceCents: 10000 });
    await saveOfferSettings(ids.sellerId, { floorCents: 8000, autoAcceptCents: null, currency: "EUR" });
    const offer = await buyerOffer(ids, 8500);
    const res = await counterOffer(offer.id, ids.sellerId, 9000); // seller counter
    const res2 = await counterOffer(res.counter.id, ids.buyerId, 7000); // below floor
    expect(res2.autoRejected).toBe(true);
    expect(res2.counter.status).toBe("rejected");
    expect(res2.counter.decided_at).not.toBeNull();
    expect((await offerRow(res.counter.id)).status).toBe("pending"); // parent stays open
    const notif = await notifFor("buyer.offer_rejected", ids.buyerId);
    expect(notif).toBeDefined();
    expect(notif!.payload.reason).toBe("floor");
    // The floor is never disclosed. As a number of its own: the random ids can hold "8000".
    expect(JSON.stringify(notif!.payload)).not.toMatch(/(?<![0-9a-f-])8000(?![0-9a-f-])/);
  });

  it("counter amounts get the same money bounds as creation (THI-5014)", async () => {
    const ids = await seedListing();
    const offer = await buyerOffer(ids, 6000);
    expect((await errOf(() => counterOffer(offer.id, ids.sellerId, -1))).code).toBe("bad_amount");
    expect((await errOf(() => counterOffer(offer.id, ids.sellerId, 1.5))).code).toBe("bad_amount");
    expect((await errOf(() => counterOffer(offer.id, ids.sellerId, MAX_MONEY_CENTS + 1))).code).toBe("bad_amount");
  });

  it("a buyer counter at or above the auto-accept threshold orders instantly", async () => {
    const ids = await seedListing({ priceCents: 10000 });
    await saveOfferSettings(ids.sellerId, { floorCents: 5000, autoAcceptCents: 9500, currency: "EUR" });
    const offer = await buyerOffer(ids, 6000);
    const res = await counterOffer(offer.id, ids.sellerId, 9000); // seller counter, free-priced
    const buyerMove = await counterOffer(res.counter.id, ids.buyerId, 9500, { shippingAddress: ADDRESS }); // ≥ Y
    expect(buyerMove.autoAccepted).toBe(true);
    expect(buyerMove.orderId).toBeTruthy();
    expect(buyerMove.counter.status).toBe("accepted");
    const order = (await client.query("SELECT * FROM orders WHERE id = $1", [buyerMove.orderId])).rows[0];
    expect(order.price_cents).toBe(9500);
    expect(await notifFor("buyer.offer_auto_accepted", ids.buyerId)).toBeDefined();
    expect(await notifFor("seller.offer_auto_accepted", ids.sellerId)).toBeDefined();
    // the buyer's ≥Y move is auto-accepted: no countered event to the seller
    // (the buyer.offer_countered above is from the seller's own counter step)
    expect(await notifFor("seller.offer_countered", ids.sellerId)).toBeUndefined();
  });

  it("auto-accept without an address degrades: counter pending, recipient notified", async () => {
    const ids = await seedListing({ priceCents: 10000 });
    await saveOfferSettings(ids.sellerId, { floorCents: 5000, autoAcceptCents: 9000, currency: "EUR" });
    const offer = await buyerOffer(ids, 6000);
    const res = await counterOffer(offer.id, ids.sellerId, 9000);
    const buyerMove = await counterOffer(res.counter.id, ids.buyerId, 9800); // ≥ Y, no address
    expect(buyerMove.autoAccepted).toBeUndefined();
    const row = await offerRow(buyerMove.counter.id);
    expect(row.status).toBe("pending"); // compensation, not stuck accepted
    expect(await notifFor("seller.offer_countered", ids.sellerId)).toBeDefined(); // never silent
  });

  it("auto-accept rules are currency-scoped", async () => {
    const ids = await seedListing({ priceCents: 10000, currency: "EUR" });
    await saveOfferSettings(ids.sellerId, { floorCents: null, autoAcceptCents: 100, currency: "USD" });
    const offer = await buyerOffer(ids, 6000);
    const res = await counterOffer(offer.id, ids.sellerId, 9000);
    const buyerMove = await counterOffer(res.counter.id, ids.buyerId, 9900); // ≥ Y but wrong currency
    expect(buyerMove.autoAccepted).toBeUndefined();
    expect(buyerMove.counter.status).toBe("pending");
    expect(await notifFor("seller.offer_countered", ids.sellerId)).toBeDefined();
  });

  it("authority, dead listings and caps mirror the creation rules", async () => {
    const ids = await seedListing({ priceCents: 10000 });
    const offer = await buyerOffer(ids, 6000);
    // only the recipient counters
    expect((await errOf(() => counterOffer(offer.id, ids.buyerId, 7000))).code).toBe("not_recipient");
    // dead listing refuses without state change
    await client.query("UPDATE items SET status = 'sold' WHERE id = $1", [ids.itemId]);
    expect((await errOf(() => counterOffer(offer.id, ids.sellerId, 7000))).code).toBe("item_unavailable");
    await client.query("UPDATE items SET status = 'active' WHERE id = $1", [ids.itemId]);
    // 5-per-listing cap counts counters: offer + 4 counters = 5 rows, 6th refused
    let current = offer;
    for (let i = 0; i < 4; i++) {
      const sellerSide = current.created_by === "buyer" ? ids.sellerId : ids.buyerId;
      const res = await counterOffer(current.id, sellerSide, 8000);
      current = res.counter;
    }
    const nextSide = current.created_by === "buyer" ? ids.sellerId : ids.buyerId;
    expect((await errOf(() => counterOffer(current.id, nextSide, 8000))).code).toBe("offer_limit_listing");
    expect(MAX_OFFERS_PER_LISTING).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// createOffer auto-accept (initial buyer move) — PR 1b wires the accept path

describe("createOffer auto-accept", () => {
  it("an initial buyer offer at or above Y orders instantly", async () => {
    const ids = await seedListing({ priceCents: 10000 });
    await saveOfferSettings(ids.sellerId, { floorCents: 5000, autoAcceptCents: 9500, currency: "EUR" });
    const res = await createOffer({
      itemId: ids.itemId,
      buyerId: ids.buyerId,
      amountCents: 9800,
      shippingAddress: ADDRESS,
    });
    expect(res.autoRejected).toBe(false);
    expect(res.autoAccepted).toBe(true);
    expect(res.orderId).toBeTruthy();
    expect(res.offer.status).toBe("accepted");
    const order = (await client.query("SELECT * FROM orders WHERE id = $1", [res.orderId])).rows[0];
    expect(order.price_cents).toBe(9800);
    expect(await notifFor("buyer.offer_auto_accepted", ids.buyerId)).toBeDefined();
    expect(await notifFor("seller.offer_auto_accepted", ids.sellerId)).toBeDefined();
    expect(await notifFor("seller.offer_received", ids.sellerId)).toBeUndefined();
  });

  it("below Y the offer waits for the seller as before", async () => {
    const ids = await seedListing({ priceCents: 10000 });
    await saveOfferSettings(ids.sellerId, { floorCents: 5000, autoAcceptCents: 9500, currency: "EUR" });
    const res = await createOffer({ itemId: ids.itemId, buyerId: ids.buyerId, amountCents: 9000 });
    expect(res.autoAccepted).toBeUndefined();
    expect(res.offer.status).toBe("pending");
    expect(await notifFor("seller.offer_received", ids.sellerId)).toBeDefined();
  });

  it("auto-accept without an address degrades: offer pending, seller notified", async () => {
    const ids = await seedListing({ priceCents: 10000 });
    await saveOfferSettings(ids.sellerId, { floorCents: 5000, autoAcceptCents: 9000, currency: "EUR" });
    const res = await createOffer({ itemId: ids.itemId, buyerId: ids.buyerId, amountCents: 9800 }); // no address
    expect(res.autoAccepted).toBeUndefined();
    expect(res.offer.status).toBe("pending"); // compensation, not stuck accepted
    expect(await notifFor("seller.offer_received", ids.sellerId)).toBeDefined();
  });

  it("min-offer clamp: a 0-price listing still requires ≥ 1 cent (THI-5014)", async () => {
    const ids = await seedListing({ priceCents: 0 });
    expect((await errOf(() => createOffer({ itemId: ids.itemId, buyerId: ids.buyerId, amountCents: 0 }))).code).toBe(
      "offer_too_low",
    );
    const res = await createOffer({ itemId: ids.itemId, buyerId: ids.buyerId, amountCents: 1 });
    expect(res.offer.status).toBe("pending");
  });
});

// ---------------------------------------------------------------------------
// Card checkout on an offer order charges the agreed price

describe("offer order → Stripe Checkout", () => {
  /** Payout-ready seller + pickup listing at 100.00, payments on, capturing fake Stripe. */
  async function cardListing() {
    const ids = await seedListing({ priceCents: 10000 });
    await client.query("UPDATE sellers SET stripe_account_id = 'acct_offer', stripe_onboarded_at = now() WHERE id = $1", [ids.sellerId]);
    await client.query("UPDATE items SET shipping_tier = 'local' WHERE id = $1", [ids.itemId]);
    const sessions: Array<{ line_items: Array<{ price_data: { unit_amount: number } }> }> = [];
    setStripeForTests({
      checkout: {
        sessions: {
          create: async (params: (typeof sessions)[number]) => {
            sessions.push(params);
            return { id: `cs_offer_${ids.itemId}`, url: "https://pay.test/offer" };
          },
        },
      },
    } as never);
    const lines = () => sessions[0].line_items.map((line) => line.price_data.unit_amount);
    return { ids, lines };
  }

  const savedKey = process.env.STRIPE_SECRET_KEY;
  const withPayments = async (run: () => Promise<void>) => {
    process.env.STRIPE_SECRET_KEY = "sk_test_offer_checkout";
    try {
      await run();
    } finally {
      setStripeForTests(null);
      if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = savedKey;
    }
  };

  it("accepted offer: Checkout lines are the agreed price + its fee, and total what the webhook expects", () =>
    withPayments(async () => {
      const { ids, lines } = await cardListing();
      const offer = await buyerOffer(ids, 8000);
      const { orderId } = await acceptOffer(offer.id, ids.sellerId);
      const order = (await client.query("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
      expect(order).toMatchObject({ payment_mode: "stripe", price_cents: 8000, buyer_protection_fee_cents: 470 });
      // The listed 10000 must not reach Stripe: item line = agreed 8000, fee = 5% × 8000 + 70.
      expect(lines()).toEqual([8000, 470]);
      // Webhook F5 acceptance compares the session total with chargeTotalCents(order).
      expect(lines().reduce((sum, cents) => sum + cents, 0)).toBe(chargeTotalCents(order));
      expect(chargeTotalCents(order)).toBe(8470);
    }));

  it("direct order (no offer) is unchanged: listed price + its fee", () =>
    withPayments(async () => {
      const { ids, lines } = await cardListing();
      const { order } = await createOrder({ buyerId: ids.buyerId, itemId: ids.itemId });
      expect(order).toMatchObject({ payment_mode: "stripe", price_cents: 10000, buyer_protection_fee_cents: 570 });
      expect(lines()).toEqual([10000, 570]);
      expect(lines().reduce((sum, cents) => sum + cents, 0)).toBe(chargeTotalCents(order));
    }));
});

describe("acceptOffer when the carrier suggests an address correction", () => {
  const SUGGESTED = { ...ADDRESS, line1: "Via Test 1/A", postal_code: "20121" };

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.SHIPPING_PROVIDER;
    delete process.env.SHIPPO_API_KEY;
    __resetAddressVerificationForTests();
  });

  it("orders the buyer's address as given and keeps the suggestion on the order", async () => {
    __resetAddressVerificationForTests();
    process.env.SHIPPING_PROVIDER = "shippo";
    process.env.SHIPPO_API_KEY = "shippo_test_KEY";
    const providerCalls = vi.fn(async () =>
      new Response(
        JSON.stringify({
          analysis: {
            validation_result: { value: "partially_valid" },
            changed_attributes: ["postal"],
            confidence_result: { score: "high" },
          },
          recommended_address: {
            address_line_1: SUGGESTED.line1,
            city_locality: SUGGESTED.city,
            postal_code: SUGGESTED.postal_code,
            country_code: SUGGESTED.country,
          },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", providerCalls);

    const ids = await seedListing();
    const offer = await buyerOffer(ids, 8000);
    const { offer: accepted, orderId } = await acceptOffer(offer.id, ids.sellerId, { shippingAddress: ADDRESS });

    expect(accepted.status).toBe("accepted");
    expect(accepted.order_id).toBe(orderId);
    expect(providerCalls).toHaveBeenCalledTimes(1);
    const order = (
      await client.query("SELECT price_cents, shipping_address, shipping_verification FROM orders WHERE id = $1", [orderId])
    ).rows[0];
    expect(order.price_cents).toBe(8000);
    expect(order.shipping_address).toEqual(ADDRESS);
    expect(order.shipping_verification).toEqual({
      status: "suggested",
      kept: true,
      suggestion: SUGGESTED,
      checked_at: expect.any(String),
      // Nobody asked the buyer: the keep is marked as still theirs to decide (THI-6255).
      awaiting_buyer: true,
    });
  });
});
