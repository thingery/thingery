// Offer MCP tools (spec docs/specs/price-offers.md §MCP, THI-4938): thin
// wrappers over the PR-1 core. Round trips (offer → counter → counter-back →
// accept → create_order at the agreed price), auto-accept, floor/spam error
// paths, expired offers, external-listing refusal, seller-accept address
// collection. DB-backed: a reachable Postgres is required (same contract as
// tests/orders.test.ts).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { z } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerTools } from "../src/tools.js";
import type { ParsedToolArgs, ToolRegistrar } from "../src/tools.js";
import { saveOfferSettings, type OfferRow } from "../src/offers.js";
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

describe.skipIf(!available)("offer MCP tools (DB)", () => {
  let db: pg.Client;
  let n = 0;
  const ids = { sellerId: "", buyerId: "" };

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    await db.query(
      "TRUNCATE item_offers, offer_buyer_quota, order_events, webhook_events, orders, items, external_listings, account_addresses, sellers RESTART IDENTITY CASCADE",
    );
    n += 1;
    const s = `offt-s${n}`, b = `offt-b${n}`;
    const r = await db.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email)
       VALUES ($1, $2, $3), ($4, $5, $6) RETURNING id`,
      [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
    );
    ids.sellerId = r.rows[0].id;
    ids.buyerId = r.rows[1].id;
  });

  /** Active listing owned by the seeded seller. */
  const seedListing = async (opts: { priceCents?: number; tier?: string; shipping?: number } = {}) => {
    const item = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier, status)
       VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id`,
      [ids.sellerId, `Offer tool item ${n}`, opts.priceCents ?? 10000, opts.shipping ?? 500, opts.tier ?? "parcel"],
    );
    return item.rows[0].id as string;
  };

  const offerById = async (id: string): Promise<OfferRow> =>
    (await db.query<OfferRow>("SELECT * FROM item_offers WHERE id = $1", [id])).rows[0];

  /** Tool harness: capture a tool's handler under an authenticated ctx and
   *  run args through the registered zod schema first — the MCP server parse
   *  step — so defaults (e.g. my_offers' limit/role) behave as in production. */
  const callTool = async <T = any>(tool: string, sellerId: string, args: Record<string, unknown>): Promise<T & { error?: string; code?: string }> => {
    let handler!: (args: ParsedToolArgs<any>) => Promise<any>;
    let shape: z.ZodRawShape | undefined;
    const registrar: ToolRegistrar = {
      registerTool(name: string, config: { inputSchema?: z.ZodRawShape }, h: typeof handler) {
        if (name === tool) {
          handler = h;
          shape = config.inputSchema;
        }
      },
    };
    registerTools(registrar, { seller: { id: sellerId } as never });
    if (!handler) throw new Error(`tool ${tool} was not registered`);
    const parsed = shape ? z.object(shape).parse(args) : args;
    const result = await handler(parsed as ParsedToolArgs<any>);
    return JSON.parse(result.content[0].text);
  };

  it("make_offer pending path, then my_offers shows role + countdown", async () => {
    const itemId = await seedListing();
    const res = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 8500 });
    expect(res.error).toBeUndefined();
    expect(res.outcome).toBe("pending");
    expect(res.offer.status).toBe("pending");
    expect(res.offer.amount_cents).toBe(8500);
    expect(res.offer.currency).toBe("EUR");
    expect(res.offer.expires_at).toBeTruthy();
    expect(res.next_steps.join(" ")).toMatch(/72 h/);

    const mine = await callTool("my_offers", ids.buyerId, {});
    expect(mine.count).toBe(1);
    expect(mine.offers[0].role).toBe("buyer");
    expect(mine.offers[0].item_title).toBe(`Offer tool item ${n}`);
    expect(mine.offers[0].expires_in_seconds).toBeGreaterThan(71 * 3600);
    // The seller's view sees the same offer as the counterparty role.
    const sellerView = await callTool("my_offers", ids.sellerId, { role: "seller" });
    expect(sellerView.offers[0].role).toBe("seller");
  });

  it("set_offer_rules decides new offers; an amount left out stays and null turns it off", async () => {
    const rules = async () => (await callTool("get_offer_rules", ids.sellerId, {})).rules;
    expect(await rules()).toEqual({ floor_cents: null, auto_accept_cents: null, currency: "EUR" });

    await callTool("set_offer_rules", ids.sellerId, { floor_cents: 7000 });
    await callTool("set_offer_rules", ids.sellerId, { auto_accept_cents: 9000 });
    expect(await rules()).toEqual({ floor_cents: 7000, auto_accept_cents: 9000, currency: "EUR" });

    const offer = async (amount_cents: number) =>
      (await callTool("make_offer", ids.buyerId, { item_id: await seedListing({ tier: "local" }), amount_cents })).offer.status;
    expect(await offer(6900)).toBe("rejected");
    expect(await offer(8000)).toBe("pending");
    expect(await offer(9000)).toBe("accepted");

    await callTool("set_offer_rules", ids.sellerId, { floor_cents: null });
    expect(await rules()).toMatchObject({ floor_cents: null, auto_accept_cents: 9000 });
    expect((await callTool("get_offer_rules", ids.buyerId, {})).rules.auto_accept_cents).toBeNull();
  });

  it("set_offer_rules refuses a floor above the amount that accepts, against the stored rule too", async () => {
    await callTool("set_offer_rules", ids.sellerId, { auto_accept_cents: 9000 });
    expect((await callTool("set_offer_rules", ids.sellerId, { floor_cents: 9500 })).code).toBe("bad_settings");
    expect((await callTool("set_offer_rules", ids.sellerId, {})).code).toBe("bad_settings");
    expect((await callTool("get_offer_rules", ids.sellerId, {})).rules).toMatchObject({ floor_cents: null, auto_accept_cents: 9000 });
  });

  it("round trip: offer → counter → counter-back → accept → create_order at agreed price", async () => {
    const itemId = await seedListing({ tier: "local" }); // pickup: no addresses in the round trip
    const offer = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 8000 });
    const c1 = await callTool("respond_to_offer", ids.sellerId, { offer_id: offer.offer.id, action: "counter", amount_cents: 9000 });
    expect(c1.outcome).toBe("countered");
    expect(c1.offer.parent_offer_id).toBe(offer.offer.id);
    const c2 = await callTool("respond_to_offer", ids.buyerId, { offer_id: c1.offer.id, action: "counter", amount_cents: 8500 });
    expect(c2.outcome).toBe("countered");
    const acc = await callTool("respond_to_offer", ids.sellerId, { offer_id: c2.offer.id, action: "accept" });
    expect(acc.outcome).toBe("accepted");
    expect(acc.offer.status).toBe("accepted");
    expect(acc.order.price_cents).toBe(8500);
    expect(acc.order.status).toBe("pending");
    expect(acc.order.fulfillment).toBe("pickup");

    // create_order on the accepted offer unlocks the SAME order (no second row).
    const order = await callTool("create_order", ids.buyerId, { offer_id: c2.offer.id });
    expect(order.order.id).toBe(acc.order.id);
    expect(order.order.price_cents).toBe(8500);
    const rows = await db.query("SELECT count(*)::int AS c FROM orders WHERE item_id = $1", [itemId]);
    expect(rows.rows[0].c).toBe(1);
  });

  it("auto-accept path orders at the offer price with the 24 h window", async () => {
    const itemId = await seedListing({ priceCents: 10000, shipping: 700 });
    await saveOfferSettings(ids.sellerId, { floorCents: 5000, autoAcceptCents: 9000, currency: "EUR" });
    const res = await callTool("make_offer", ids.buyerId, {
      item_id: itemId,
      amount_cents: 9500,
      shipping_address: { name: "B", line1: "Via Roma 1", city: "Milan", postal_code: "20100", country: "IT" },
    });
    expect(res.outcome).toBe("auto_accepted");
    expect(res.order.price_cents).toBe(9500);
    expect(res.order.shipping_price_cents).toBe(700);
    expect(res.order.status).toBe("pending");
    expect(res.order.payment_deadline).toBeTruthy();
    // Idempotent unlock, not a second order.
    const again = await callTool("create_order", ids.buyerId, { offer_id: res.offer.id });
    expect(again.order.id).toBe(res.order.id);
    const rows = await db.query("SELECT count(*)::int AS c FROM orders WHERE item_id = $1", [itemId]);
    expect(rows.rows[0].c).toBe(1);
  });

  it("floor auto-reject: terminal outcome, seller never notified", async () => {
    const itemId = await seedListing();
    // Floor above the 50% min-offer ratio (5000 here): 5500 passes the
    // standing minimum, so the rejection is genuinely the seller's floor.
    await saveOfferSettings(ids.sellerId, { floorCents: 6000, autoAcceptCents: null, currency: "EUR" });
    const res = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 5500 });
    expect(res.outcome).toBe("rejected_by_floor");
    expect(res.offer.status).toBe("rejected");
    const notifs = await db.query(
      "SELECT count(*)::int AS c FROM notifications WHERE recipient_id = $1",
      [ids.sellerId],
    );
    expect(notifs.rows[0].c).toBe(0); // floor privacy: the seller is never told
  });

  it("open-offer cap refuses a second offer on the same listing", async () => {
    const itemId = await seedListing();
    const first = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 8000 });
    expect(first.error).toBeUndefined();
    const second = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 8100 });
    expect(second.code).toBe("offer_limit_open");
  });

  it("expired offer cannot be accepted; ordering a pending offer refuses", async () => {
    const itemId = await seedListing({ tier: "local" });
    const res = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 8500 });
    await db.query("UPDATE item_offers SET expires_at = now() - interval '1 minute' WHERE id = $1", [res.offer.id]);
    const accept = await callTool("respond_to_offer", ids.sellerId, { offer_id: res.offer.id, action: "accept" });
    expect(accept.code).toBe("offer_expired");
    const order = await callTool("create_order", ids.buyerId, { offer_id: res.offer.id });
    expect(order.code).toBe("offer_not_accepted");
  });

  it("external (referral) listings refuse offers with a distinct code", async () => {
    const ext = await db.query<{ id: string }>(
      `INSERT INTO external_listings (source_id, external_id, source_url, title, price_cents, observed_at)
       VALUES ('test-source', 'x1', 'https://shop.example/p/1', 'Referral thing', 1000, now()) RETURNING id`,
    );
    const res = await callTool("make_offer", ids.buyerId, { item_id: ext.rows[0].id, amount_cents: 1000 });
    expect(res.code).toBe("external_not_supported");
  });

  it("seller accept collects the buyer's saved default address", async () => {
    const itemId = await seedListing({ shipping: 700 });
    await db.query(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country, is_default)
       VALUES ($1, 'Home', 'Buyer B', 'Via Test 1', 'Milano', '20100', 'IT', true)`,
      [ids.buyerId],
    );
    const res = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 8500 });
    const acc = await callTool("respond_to_offer", ids.sellerId, { offer_id: res.offer.id, action: "accept" });
    expect(acc.error).toBeUndefined();
    expect(acc.order.fulfillment).toBe("shipping");
    // The tool response strips the address (PII); the order's own snapshot
    // carries the buyer's default.
    const stored = await db.query("SELECT shipping_address FROM orders WHERE id = $1", [acc.order.id]);
    expect(stored.rows[0].shipping_address).toEqual({ name: "Buyer B", line1: "Via Test 1", city: "Milano", postal_code: "20100", country: "IT" });
    // Seller-typed addresses are refused — only the buyer supplies one.
    // (The first listing is now reserved, so the refusal check uses a
    // fresh listing.)
    const itemId2 = await seedListing();
    const res2 = await callTool("make_offer", ids.buyerId, { item_id: itemId2, amount_cents: 8400 });
    expect(res2.error).toBeUndefined(); // slot freed by the first accept
    const refused = await callTool("respond_to_offer", ids.sellerId, {
      offer_id: res2.offer.id,
      action: "counter",
      amount_cents: 9000,
      shipping_address: { name: "S", line1: "Via Seller 9", city: "Roma", postal_code: "00100", country: "IT" },
    });
    expect(refused.code).toBe("invalid_request");
  });

  it("withdraw frees the pending slot; create_order refuses non-buyers and mismatches", async () => {
    const itemId = await seedListing();
    const res = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 8500 });
    const wd = await callTool("respond_to_offer", ids.buyerId, { offer_id: res.offer.id, action: "withdraw" });
    expect(wd.outcome).toBe("withdrawn");
    expect((await offerById(res.offer.id)).status).toBe("cancelled");
    const again = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 8600 });
    expect(again.outcome).toBe("pending");

    // Only the buyer orders with an offer; item_id must match when given.
    const asSeller = await callTool("create_order", ids.sellerId, { offer_id: again.offer.id });
    expect(asSeller.code).toBe("not_participant");
    const mismatch = await callTool("create_order", ids.buyerId, {
      offer_id: again.offer.id,
      item_id: "00000000-0000-0000-0000-000000000000",
    });
    expect(mismatch.code).toBe("invalid_request");
  });

  it("offer payloads preview the buyer protection fee on the offer amount (THI-6217)", async () => {
    const itemId = await seedListing({ tier: "local" });
    // No card route (payments unconfigured): the order would be off_platform, so no preview.
    const plain = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 8000 });
    expect(plain.offer).not.toHaveProperty("buyer_protection_fee_cents");
    expect((await callTool("my_offers", ids.buyerId, {})).offers[0]).not.toHaveProperty("buyer_protection_fee_cents");
    await callTool("respond_to_offer", ids.buyerId, { offer_id: plain.offer.id, action: "withdraw" });

    const savedKey = process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_SECRET_KEY = "sk_test_offer_fee";
    await db.query("UPDATE sellers SET stripe_account_id = 'acct_offer', stripe_onboarded_at = now() WHERE id = $1", [ids.sellerId]);
    setStripeForTests({
      checkout: {
        sessions: {
          create: async () => ({ id: "cs_offer_fee", url: "https://pay.test/offer" }),
          retrieve: async () => ({ id: "cs_offer_fee", url: "https://pay.test/offer", status: "open" }),
        },
      },
    } as never);
    try {
      // 5% × 85.00 + 0.70 — priced on the offer, not the 100.00 listing (which would be 570).
      const offer = await callTool("make_offer", ids.buyerId, { item_id: itemId, amount_cents: 8500 });
      expect(offer.offer.buyer_protection_fee_cents).toBe(495);
      expect((await callTool("my_offers", ids.buyerId, {})).offers[0].buyer_protection_fee_cents).toBe(495);
      expect((await callTool("my_offers", ids.sellerId, { role: "seller" })).offers[0].buyer_protection_fee_cents).toBe(495);

      const counter = await callTool("respond_to_offer", ids.sellerId, { offer_id: offer.offer.id, action: "counter", amount_cents: 9000 });
      expect(counter.offer.buyer_protection_fee_cents).toBe(520);

      // Accepting mints the order: the preview is exactly the fee the order stores.
      const accepted = await callTool("respond_to_offer", ids.buyerId, { offer_id: counter.offer.id, action: "accept" });
      expect(accepted.order).toMatchObject({ payment_mode: "stripe", buyer_protection_fee_cents: 520 });
      expect(accepted.offer.buyer_protection_fee_cents).toBe(520);
      const stored = await db.query<{ buyer_protection_fee_cents: number }>(
        "SELECT buyer_protection_fee_cents FROM orders WHERE id = $1",
        [accepted.order.id],
      );
      expect(stored.rows[0].buyer_protection_fee_cents).toBe(520);

      // Once an order exists the payload reads the STORED fee, even if the seller's payout state changes.
      await db.query("UPDATE sellers SET stripe_account_id = NULL, stripe_onboarded_at = NULL WHERE id = $1", [ids.sellerId]);
      const listed = await callTool("my_offers", ids.buyerId, {});
      const byId = new Map<string, { buyer_protection_fee_cents?: number }>(listed.offers.map((o: { id: string }) => [o.id, o]));
      expect(byId.get(counter.offer.id)!.buyer_protection_fee_cents).toBe(520);
      expect(byId.get(offer.offer.id)).not.toHaveProperty("buyer_protection_fee_cents");
    } finally {
      setStripeForTests(null);
      if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = savedKey;
    }
  });
});
