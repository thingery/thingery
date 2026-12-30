// THI-4939 routes spec: price-offer web routes — GET/POST /api/offers,
// POST /api/offers/:id/respond, GET/PUT /api/me/offer-settings. Session-auth
// via the signSession cookie (reads) and the thgs_ session bearer (writes)
// pattern; DB-backed (same contract as tests/offers-core.test.ts — a
// reachable Postgres is required). No TRUNCATE: every fixture uses a unique
// run tag so parallel suites sharing the DB stay isolated by construction.
// Each behavioral group gets its own buyer/seller pair: the engine's caps
// (one pending offer per listing+buyer, 5 per listing, 10/day) are global
// state that must never couple unrelated assertions.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import crypto from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mountApiRoutes } from "../src/routes.js";
import { SESSION_COOKIE, signSession } from "../src/auth.js";

// Same literal the auth module uses for login-session bearers (not exported;
// tests/api-key-info.test.ts pins it the same way).
const bearerOf = (id: string) => `thgs_${signSession(id)}`;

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

describe.skipIf(!available)("offers web routes (THI-4939)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  const runTag = crypto.randomBytes(4).toString("hex");
  let sellerId = ""; // owns the main listing
  let buyerId = ""; // list-projection buyer
  let strangerId = "";
  let itemId = "";
  let sellerCookie = "";
  let sellerBearer = "";
  let buyerCookie = "";
  let buyerBearer = "";

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));

    const mk = async (label: string): Promise<string> => {
      const r = await db.query<{ id: string }>(
        `INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3) RETURNING id`,
        [`thg_${runTag}-${label}`, `${runTag} ${label}`, `${runTag}-${label}@example.test`],
      );
      return r.rows[0].id;
    };
    sellerId = await mk("seller");
    buyerId = await mk("buyer");
    strangerId = await mk("stranger");
    sellerCookie = `${SESSION_COOKIE}=${signSession(sellerId)}`;
    buyerCookie = `${SESSION_COOKIE}=${signSession(buyerId)}`;
    sellerBearer = `Bearer ${bearerOf(sellerId)}`;
    buyerBearer = `Bearer ${bearerOf(buyerId)}`;

    const item = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
       VALUES ($1, $2, 10000, 'EUR', 'active', 'local') RETURNING id`,
      [sellerId, `Web offer item ${runTag}`],
    );
    itemId = item.rows[0].id;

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

  const post = (url: string, body: unknown, auth?: string) =>
    fetch(`${base}${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify(body),
    });

  const put = (url: string, body: unknown, auth?: string) =>
    fetch(`${base}${url}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify(body),
    });

  const get = (url: string, cookie?: string) =>
    fetch(`${base}${url}`, cookie ? { headers: { Cookie: cookie } } : undefined);

  /** Fresh buyer for a behavioral group (caps are global state). */
  const mkBuyer = async (label: string): Promise<{ id: string; bearer: string; cookie: string }> => {
    const r = await db.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3) RETURNING id`,
      [`thg_${runTag}-${label}`, `${runTag} ${label}`, `${runTag}-${label}@example.test`],
    );
    const id = r.rows[0].id;
    return { id, bearer: `Bearer ${bearerOf(id)}`, cookie: `${SESSION_COOKIE}=${signSession(id)}` };
  };

  /** Creates a pending offer through the API as the given buyer bearer. */
  async function makeOffer(amountCents: number, bearer: string, item = itemId) {
    const res = await post("/api/offers", { item_id: item, amount_cents: amountCents }, bearer);
    expect(res.status).toBe(201);
    return (await res.json()) as { offer: { id: string; status: string; amount_cents: number } };
  }

  // -----------------------------------------------------------------------
  // Settings

  it("GET settings anonymous → 401; GET defaults → nulls + EUR", async () => {
    expect((await get("/api/me/offer-settings")).status).toBe(401);
    const res = await get("/api/me/offer-settings", sellerCookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).toEqual({ floor_cents: null, auto_accept_cents: null, currency: "EUR" });
  });

  it("PUT round-trips a valid Y ≥ X pair; cookie-only PUT → 401; Y < X → 422 bad_settings", async () => {
    expect((await put("/api/me/offer-settings", { floor_cents: 5000 }, sellerCookie)).status).toBe(401);
    const res = await put(
      "/api/me/offer-settings",
      { floor_cents: 5000, auto_accept_cents: 9000 },
      sellerBearer,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ floor_cents: 5000, auto_accept_cents: 9000, currency: "EUR" });
    const again = await get("/api/me/offer-settings", sellerCookie);
    expect(await again.json()).toEqual({ floor_cents: 5000, auto_accept_cents: 9000, currency: "EUR" });
    const bad = await put(
      "/api/me/offer-settings",
      { floor_cents: 9000, auto_accept_cents: 8000 },
      sellerBearer,
    );
    expect(bad.status).toBe(422);
    expect((await bad.json()).code).toBe("bad_settings");
    await put("/api/me/offer-settings", { floor_cents: null, auto_accept_cents: null }, sellerBearer);
  });

  it("PUT validation: negative amounts → 400; unknown keys are stripped (zod default)", async () => {
    expect(
      (await put("/api/me/offer-settings", { floor_cents: -1 }, sellerBearer)).status,
    ).toBe(400);
    const stripped = await put(
      "/api/me/offer-settings",
      { floor_cents: 100, surprise: true },
      sellerBearer,
    );
    expect(stripped.status).toBe(200);
    expect((await stripped.json()).floor_cents).toBe(100);
    await put("/api/me/offer-settings", { floor_cents: null }, sellerBearer);
  });

  // -----------------------------------------------------------------------
  // List

  it("GET /api/offers anonymous → 401; empty → 200 []", async () => {
    expect((await get("/api/offers")).status).toBe(401);
    const res = await get("/api/offers", buyerCookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect((await res.json()).offers).toEqual([]);
  });

  it("lists with role tagging, item context, counterpart name, countdown; scoped to the viewer", async () => {
    const b = await mkBuyer("list-b");
    const { offer } = await makeOffer(6000, b.bearer);
    for (const [cookie, role] of [
      [b.cookie, "buyer"],
      [sellerCookie, "seller"],
    ] as const) {
      const res = await get(`/api/offers?item_id=${itemId}`, cookie);
      expect(res.status).toBe(200);
      const list = (await res.json()).offers as Array<Record<string, unknown>>;
      const row = list.find((o) => o.id === offer.id);
      expect(row).toBeTruthy();
      expect(row!.role).toBe(role);
      expect(row!.item_title).toBe(`Web offer item ${runTag}`);
      expect(row!.item_price_cents).toBe(10000);
      expect(typeof row!.counterpart_name).toBe("string");
      expect((row!.counterpart_name as string).length).toBeGreaterThan(0);
      expect(typeof row!.expires_in_seconds).toBe("number");
      expect((row!.expires_in_seconds as number)).toBeGreaterThan(0);
    }
    const stranger = await get("/api/offers", `${SESSION_COOKIE}=${signSession(strangerId)}`);
    expect((await stranger.json()).offers).toEqual([]);
    const sellerOnly = await get("/api/offers?role=seller", buyerCookie);
    expect((await sellerOnly.json()).offers).toEqual([]);
  });

  // -----------------------------------------------------------------------
  // Create

  it("cookie-only create → 401 (writes are bearer-only); bad body → 400", async () => {
    expect((await post("/api/offers", { item_id: itemId, amount_cents: 6000 })).status).toBe(401);
    expect(
      (await post("/api/offers", { item_id: itemId, amount_cents: 6000 }, sellerCookie)).status,
    ).toBe(401);
    const b = await mkBuyer("auth-b");
    expect(
      (await post("/api/offers", { item_id: itemId, amount_cents: 1.5 }, b.bearer)).status,
    ).toBe(400);
    expect(
      (await post("/api/offers", { item_id: "not-a-uuid", amount_cents: 100 }, b.bearer)).status,
    ).toBe(400);
  });

  it("happy create → 201 pending; floor too-low → 422 offer_too_low; own item → 409; dead listing → 409", async () => {
    const b = await mkBuyer("create-b");
    const created = await makeOffer(6000, b.bearer);
    expect(created.offer.status).toBe("pending");
    expect(created.auto_rejected).toBe(false);

    const low = await post("/api/offers", { item_id: itemId, amount_cents: 4999 }, b.bearer);
    expect(low.status).toBe(422);
    expect((await low.json()).code).toBe("offer_too_low");

    const own = await post("/api/offers", { item_id: itemId, amount_cents: 6000 }, sellerBearer);
    expect(own.status).toBe(409);
    expect((await own.json()).code).toBe("own_item");

    const dead = await db.query(
      `INSERT INTO items (seller_id, title, price_cents, currency, status)
       VALUES ($1, $2, 10000, 'EUR', 'sold') RETURNING id`,
      [sellerId, `Sold item ${runTag}`],
    );
    const deadRes = await post(
      "/api/offers",
      { item_id: dead.rows[0].id, amount_cents: 6000 },
      b.bearer,
    );
    expect(deadRes.status).toBe(409);
    expect((await deadRes.json()).code).toBe("item_unavailable");
  });

  it("floor rule with auto-accept: at/above Y auto-accepts into an order; between X and Y stays pending", async () => {
    const b = await mkBuyer("floor-b");
    // Dedicated listing: the accepted branch produces an order, which moves
    // the listing to reserved — later groups need the main listing active.
    const ownItem = (await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
       VALUES ($1, $2, 10000, 'EUR', 'active', 'local') RETURNING id`,
      [sellerId, `Floor item ${runTag}`],
    )).rows[0].id;
    await db.query(
      "UPDATE sellers SET offer_floor_cents = 5000, offer_auto_accept_cents = 9000 WHERE id = $1",
      [sellerId],
    );
    try {
      const mid = await makeOffer(7000, b.bearer, ownItem);
      expect(mid.offer.status).toBe("pending");
      // Auto-accept probe on the counter path: the buyer counters the
      // SELLER's counter (the buyer is the counter row's recipient) at the
      // auto-accept threshold — accepted instantly, order created.
      const sellerCounter = await post(
        `/api/offers/${mid.offer.id}/respond`,
        { action: "counter", amount_cents: 8000 },
        sellerBearer,
      );
      expect(sellerCounter.status).toBe(200);
      const counterId = ((await sellerCounter.json()) as { counter: { id: string } }).counter.id;
      const res = await post(
        `/api/offers/${counterId}/respond`,
        { action: "counter", amount_cents: 9000 },
        b.bearer,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        counter: { status: string };
        auto_accepted?: boolean;
        order_id?: string;
      };
      expect(body.counter.status).toBe("accepted");
      expect(body.auto_accepted).toBe(true);
      expect(typeof body.order_id).toBe("string");
    } finally {
      await db.query(
        "UPDATE sellers SET offer_floor_cents = null, offer_auto_accept_cents = null WHERE id = $1",
        [sellerId],
      );
    }
  });

  it("per-listing cap → 422 offer_limit_listing with a distinct code", async () => {
    const capSeller = (await db.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3) RETURNING id`,
      [`thg_${runTag}-caps`, `${runTag} caps`, `${runTag}-caps@example.test`],
    )).rows[0].id;
    const item = await db.query(
      `INSERT INTO items (seller_id, title, price_cents, currency, status)
       VALUES ($1, $2, 2000, 'EUR', 'active') RETURNING id`,
      [capSeller, `Cap item ${runTag}`],
    );
    const capId = item.rows[0].id;
    const b = await mkBuyer("cap-b");
    for (let i = 0; i < 5; i++) {
      const res = await post("/api/offers", { item_id: capId, amount_cents: 1000 }, b.bearer);
      expect(res.status).toBe(201);
      // Decide each pending row (withdraw as author) so the OPEN cap never
      // trips first and the per-listing COUNT cap is what we exercise.
      if (i < 4) {
        const offerId = ((await res.json()) as { offer: { id: string } }).offer.id;
        const w = await post(`/api/offers/${offerId}/respond`, { action: "withdraw" }, b.bearer);
        expect(w.status).toBe(200);
      }
    }
    const sixth = await post("/api/offers", { item_id: capId, amount_cents: 1000 }, b.bearer);
    expect(sixth.status).toBe(422);
    expect((await sixth.json()).code).toBe("offer_limit_listing");
  });

  // -----------------------------------------------------------------------
  // Respond

  it("seller accept → accepted + order at the agreed price; cookie-only respond → 401", async () => {
    const b = await mkBuyer("accept-b");
    // Dedicated listing: accepting produces an order, which reserves the
    // listing — later groups need the main listing active.
    const ownItem = (await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
       VALUES ($1, $2, 10000, 'EUR', 'active', 'local') RETURNING id`,
      [sellerId, `Accept item ${runTag}`],
    )).rows[0].id;
    const { offer } = await makeOffer(6500, b.bearer, ownItem);
    expect(
      (await post(`/api/offers/${offer.id}/respond`, { action: "accept" }, sellerCookie)).status,
    ).toBe(401);
    const res = await post(`/api/offers/${offer.id}/respond`, { action: "accept" }, sellerBearer);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { offer: { status: string; amount_cents: number }; order_id: string };
    expect(body.offer.status).toBe("accepted");
    expect(body.offer.amount_cents).toBe(6500);
    expect(typeof body.order_id).toBe("string");
    const order = await db.query<{ price_cents: number }>("SELECT price_cents FROM orders WHERE id = $1", [body.order_id]);
    expect(order.rows[0].price_cents).toBe(6500);
    // Decided offer: accepting again → 409 illegal (CAS on pending).
    const again = await post(`/api/offers/${offer.id}/respond`, { action: "accept" }, sellerBearer);
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe("illegal");
  });

  it("card-only seller without payout setup: accept → 409 seller_not_payout_ready, offer stays pending", async () => {
    const saved = { cardOnly: process.env.CARD_ONLY_MODE, stripe: process.env.STRIPE_SECRET_KEY };
    const b = await mkBuyer("payout-b");
    // Own seller: the respond rate limit is per seller, and the shared seller's
    // budget belongs to the groups that follow.
    const payoutSeller = await mkBuyer("payout-s");
    const ownItem = (await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
       VALUES ($1, $2, 10000, 'EUR', 'active', 'local') RETURNING id`,
      [payoutSeller.id, `Payout item ${runTag}`],
    )).rows[0].id;
    // The offer itself needs no payout setup.
    const { offer } = await makeOffer(7000, b.bearer, ownItem);
    process.env.CARD_ONLY_MODE = "true";
    process.env.STRIPE_SECRET_KEY = "sk_test_k1";
    try {
      // Tapped over and over, as a seller does when nothing seems to happen.
      for (let tap = 0; tap < 10; tap += 1) {
        const res = await post(`/api/offers/${offer.id}/respond`, { action: "accept" }, payoutSeller.bearer);
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe("seller_not_payout_ready");
      }
      const limited = await post(`/api/offers/${offer.id}/respond`, { action: "accept" }, payoutSeller.bearer);
      expect(limited.status).toBe(429);

      // Those attempts also spent the buyer's hourly orders: another seller gets a 429, not a 500.
      const other = await mkBuyer("payout-s2");
      const otherItem = (await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
         VALUES ($1, $2, 10000, 'EUR', 'active', 'local') RETURNING id`,
        [other.id, `Payout item 2 ${runTag}`],
      )).rows[0].id;
      const second = await makeOffer(7000, b.bearer, otherItem);
      const spent = await post(`/api/offers/${second.offer.id}/respond`, { action: "accept" }, other.bearer);
      expect(spent.status).toBe(429);
      expect((await spent.json()).code).toBe("rate_limited");
    } finally {
      if (saved.cardOnly === undefined) delete process.env.CARD_ONLY_MODE;
      else process.env.CARD_ONLY_MODE = saved.cardOnly;
      if (saved.stripe === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = saved.stripe;
    }
    const row = await db.query<{ status: string }>("SELECT status FROM item_offers WHERE id = $1", [offer.id]);
    expect(row.rows[0].status).toBe("pending");
    const item = await db.query<{ status: string }>("SELECT status FROM items WHERE id = $1", [ownItem]);
    expect(item.rows[0].status).toBe("active");

    // The refused accepts leave the seller free to decline.
    const declined = await post(`/api/offers/${offer.id}/respond`, { action: "reject" }, payoutSeller.bearer);
    expect(declined.status).toBe(200);
    expect((await declined.json()).offer.status).toBe("rejected");
  });

  it("buyer counter retires the parent and births a new pending counter; floor auto-reject on counters; arity enforced", async () => {
    const b = await mkBuyer("counter-b");
    const { offer } = await makeOffer(6000, b.bearer);
    const arity = await post(`/api/offers/${offer.id}/respond`, { action: "counter" }, b.bearer);
    expect(arity.status).toBe(400);
    const withAmount = await post(
      `/api/offers/${offer.id}/respond`,
      { action: "accept", amount_cents: 100 },
      sellerBearer,
    );
    expect(withAmount.status).toBe(400);
    const res = await post(
      `/api/offers/${offer.id}/respond`,
      { action: "counter", amount_cents: 7000 },
      sellerBearer,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { counter: { id: string; parent_offer_id: string; status: string; created_by: string } };
    expect(body.counter.status).toBe("pending");
    expect(body.counter.parent_offer_id).toBe(offer.id);
    expect(body.counter.created_by).toBe("seller");
    const parent = await db.query<{ status: string }>("SELECT status FROM item_offers WHERE id = $1", [offer.id]);
    expect(parent.rows[0].status).toBe("countered");

    // Buyer counter between the 50% door and the seller's standing floor
    // rule → instant floor reject (an outcome, not an HTTP error); the
    // parent stays pending so the seller's move stands.
    await db.query("UPDATE sellers SET offer_floor_cents = 6000 WHERE id = $1", [sellerId]);
    try {
      const low = await post(
        `/api/offers/${body.counter.id}/respond`,
        { action: "counter", amount_cents: 5500 },
        b.bearer,
      );
      expect(low.status).toBe(200);
      expect(((await low.json()) as { auto_rejected: boolean }).auto_rejected).toBe(true);
    } finally {
      await db.query("UPDATE sellers SET offer_floor_cents = null WHERE id = $1", [sellerId]);
    }
    const parentAfter = await db.query<{ status: string }>("SELECT status FROM item_offers WHERE id = $1", [body.counter.id]);
    expect(parentAfter.rows[0].status).toBe("pending");
  });

  it("reject by recipient; withdraw by author; not_recipient → 403; malformed id → 404", async () => {
    const b = await mkBuyer("decide-b");
    const a = await makeOffer(6000, b.bearer);
    const wrong = await post(`/api/offers/${a.offer.id}/respond`, { action: "withdraw" }, sellerBearer);
    expect(wrong.status).toBe(403);
    expect((await wrong.json()).code).toBe("not_recipient");
    const w = await post(`/api/offers/${a.offer.id}/respond`, { action: "withdraw" }, b.bearer);
    expect(w.status).toBe(200);
    expect((await w.json()).offer.status).toBe("cancelled");

    const b2 = await mkBuyer("decide-b2");
    const c = await makeOffer(6000, b2.bearer);
    const r = await post(`/api/offers/${c.offer.id}/respond`, { action: "reject" }, sellerBearer);
    expect(r.status).toBe(200);
    expect((await r.json()).offer.status).toBe("rejected");

    expect(
      (await post(`/api/offers/00000000-0000-0000-0000-00000000000a/respond`, { action: "reject" }, sellerBearer)).status,
    ).toBe(404);
    expect((await post(`/api/offers/not-a-uuid/respond`, { action: "reject" }, sellerBearer)).status).toBe(404);
  });

  it("expired pending offer → 409 offer_expired (sendOfferError map)", async () => {
    // The lifecycle refuses decisions on pending offers past expires_at
    // with OfferError("offer_expired") — the web route must map it, not
    // fall through to a bare 500. Dedicated seller: the offers write
    // limiter (10/h per account) is shared by create + respond — earlier
    // groups have spent the main seller's bucket.
    const ownSeller = (await db.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3) RETURNING id`,
      [`thg_${runTag}-expiry-s`, `${runTag} expiry-s`, `${runTag}-expiry-s@example.test`],
    )).rows[0].id;
    const ownItem = (await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
       VALUES ($1, $2, 10000, 'EUR', 'active', 'local') RETURNING id`,
      [ownSeller, `Expiry item ${runTag}`],
    )).rows[0].id;
    const b = await mkBuyer("expiry-b");
    const e = await makeOffer(6000, b.bearer, ownItem);
    await db.query("UPDATE item_offers SET expires_at = now() - interval '1 minute' WHERE id = $1", [
      e.offer.id,
    ]);
    const res = await post(`/api/offers/${e.offer.id}/respond`, { action: "reject" }, `Bearer ${bearerOf(ownSeller)}`);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("offer_expired");
  });

  it("accept with no buyer default address on a shippable item → 422 shipping_address_required", async () => {
    // Dedicated seller: the write limiter (10/h per account) is global
    // state — earlier groups have spent the main seller's bucket.
    const ownSeller = (await db.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3) RETURNING id`,
      [`thg_${runTag}-ships`, `${runTag} ships`, `${runTag}-ships@example.test`],
    )).rows[0].id;
    const item = await db.query(
      `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
       VALUES ($1, $2, 10000, 'EUR', 'active', 'parcel') RETURNING id`,
      [ownSeller, `Shippable item ${runTag}`],
    );
    const b = await mkBuyer("ship-b");
    const { offer } = await makeOffer(6000, b.bearer, item.rows[0].id as string);
    const res = await post(`/api/offers/${offer.id}/respond`, { action: "accept" }, `Bearer ${bearerOf(ownSeller)}`);
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("shipping_address_required");
    // The lifecycle compensated the offer back to pending.
    const row = await db.query<{ status: string }>("SELECT status FROM item_offers WHERE id = $1", [offer.id]);
    expect(row.rows[0].status).toBe("pending");
  });

  it("offer payloads carry buyer_protection_fee_cents on the offer amount only when a card order applies (THI-6217)", async () => {
    const saved = process.env.STRIPE_SECRET_KEY;
    const b = await mkBuyer("fee-b");
    const feeSeller = await mkBuyer("fee-s");
    const feeItem = (await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
       VALUES ($1, $2, 10000, 'EUR', 'active', 'local') RETURNING id`,
      [feeSeller.id, `Fee item ${runTag}`],
    )).rows[0].id;
    type FeeOffer = { id: string; amount_cents: number; buyer_protection_fee_cents?: number };
    const listFor = async (cookie: string) =>
      ((await (await get(`/api/offers?item_id=${feeItem}`, cookie)).json()) as { offers: FeeOffer[] }).offers;

    // Payments unconfigured: the order would be off_platform — no field anywhere.
    delete process.env.STRIPE_SECRET_KEY;
    const first = await makeOffer(8000, b.bearer, feeItem);
    expect(first.offer).not.toHaveProperty("buyer_protection_fee_cents");
    expect((await listFor(b.cookie))[0]).not.toHaveProperty("buyer_protection_fee_cents");

    process.env.STRIPE_SECRET_KEY = "sk_test_offer_fee";
    try {
      // Payments configured but the seller is not payout-ready: still no card route.
      expect((await listFor(b.cookie))[0]).not.toHaveProperty("buyer_protection_fee_cents");

      await db.query("UPDATE sellers SET stripe_account_id = 'acct_fee', stripe_onboarded_at = now() WHERE id = $1", [feeSeller.id]);
      // 5% × 80.00 + 0.70 — on the offer amount, not the 100.00 listing.
      expect((await listFor(b.cookie))[0].buyer_protection_fee_cents).toBe(470);
      expect((await listFor(feeSeller.cookie))[0].buyer_protection_fee_cents).toBe(470);

      const res = await post(`/api/offers/${first.offer.id}/respond`, { action: "counter", amount_cents: 9000 }, feeSeller.bearer);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { counter: FeeOffer }).counter.buyer_protection_fee_cents).toBe(520);
    } finally {
      if (saved === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = saved;
    }
  });

  it("GET /api/offers/fee-preview quotes the fee for an unsent amount, equal to the offer then created (THI-6217)", async () => {
    const saved = process.env.STRIPE_SECRET_KEY;
    const b = await mkBuyer("quote-b");
    const quoteSeller = await mkBuyer("quote-s");
    const mkItem = async (status: string) =>
      (await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
         VALUES ($1, $2, 10000, 'EUR', $3, 'local') RETURNING id`,
        [quoteSeller.id, `Quote item ${status} ${runTag}`, status],
      )).rows[0].id;
    const quoteItem = await mkItem("active");
    const soldItem = await mkItem("sold");
    const preview = (query: string, auth: { cookie?: string } = b) => get(`/api/offers/fee-preview?${query}`, auth.cookie);
    const count = async (table: string) => Number((await db.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n);

    // Unauthenticated → 401 before anything is read.
    const anon = await preview(`item_id=${quoteItem}&amount_cents=6000`, {});
    expect(anon.status).toBe(401);
    expect((await anon.json()).code).toBe("session_required");

    // No card route (payments unconfigured): amount + currency only.
    delete process.env.STRIPE_SECRET_KEY;
    const plain = await preview(`item_id=${quoteItem}&amount_cents=6000`);
    expect(plain.status).toBe(200);
    expect(plain.headers.get("cache-control")).toContain("no-store");
    expect(await plain.json()).toEqual({ amount_cents: 6000, currency: "EUR" });

    process.env.STRIPE_SECRET_KEY = "sk_test_offer_quote";
    try {
      // Payments configured, seller not payout-ready: still no card charge.
      expect(await (await preview(`item_id=${quoteItem}&amount_cents=6000`)).json()).toEqual({ amount_cents: 6000, currency: "EUR" });

      await db.query("UPDATE sellers SET stripe_account_id = 'acct_quote', stripe_onboarded_at = now() WHERE id = $1", [quoteSeller.id]);
      const offersBefore = await count("item_offers");
      const ordersBefore = await count("orders");
      // 5% × 60.00 + 0.70 = 3.70 → "€63.70 incl. Buyer Protection"; shipping is never part of it.
      const quoted = await preview(`item_id=${quoteItem}&amount_cents=6000`);
      expect(quoted.status).toBe(200);
      const quote = await quoted.json();
      expect(quote).toEqual({ amount_cents: 6000, currency: "EUR", buyer_protection_fee_cents: 370, total_cents: 6370 });
      // The session bearer works too (same account, same answer).
      const viaBearer = await fetch(`${base}/api/offers/fee-preview?item_id=${quoteItem}&amount_cents=6000`, {
        headers: { Authorization: b.bearer },
      });
      expect(await viaBearer.json()).toEqual(quote);
      // Not an offer validation: an amount below the min-offer floor still quotes.
      expect((await (await preview(`item_id=${quoteItem}&amount_cents=100`)).json()).buyer_protection_fee_cents).toBe(75);
      // Read-only: nothing was created.
      expect(await count("item_offers")).toBe(offersBefore);
      expect(await count("orders")).toBe(ordersBefore);

      // The offer then created for the same amount carries the same fee.
      const created = (await makeOffer(6000, b.bearer, quoteItem)) as { offer: { buyer_protection_fee_cents?: number } };
      expect(created.offer.buyer_protection_fee_cents).toBe(quote.buyer_protection_fee_cents);

      // Bad input → 400; unknown or non-active item → one 404.
      for (const query of [
        `item_id=not-a-uuid&amount_cents=6000`,
        `item_id=${quoteItem}`,
        `amount_cents=6000`,
        `item_id=${quoteItem}&amount_cents=0`,
        `item_id=${quoteItem}&amount_cents=-5`,
        `item_id=${quoteItem}&amount_cents=60.5`,
        `item_id=${quoteItem}&amount_cents=1e3`,
        `item_id=${quoteItem}&amount_cents=abc`,
        `item_id=${quoteItem}&amount_cents=99999999999`,
      ]) {
        const bad = await preview(query);
        expect(bad.status, query).toBe(400);
        expect((await bad.json()).code).toBe("invalid_request");
      }
      for (const id of ["00000000-0000-4000-8000-000000000000", soldItem]) {
        const missing = await preview(`item_id=${id}&amount_cents=6000`);
        expect(missing.status).toBe(404);
        expect(await missing.json()).toEqual({ error: "Item not found.", code: "not_found" });
      }
    } finally {
      if (saved === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = saved;
    }
  });
});
