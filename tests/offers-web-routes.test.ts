// THI-4939 routes spec: price-offer web routes — GET/POST /api/offers,
// POST /api/offers/:id/respond, GET/PUT /api/me/offer-settings. Session-auth
// via the signSession cookie (reads) and the thgs_ session bearer (writes)
// pattern; DB-backed (same contract as tests/offers-core.test.ts — a
// reachable Postgres is required). No TRUNCATE: every fixture uses a unique
// run tag so parallel suites sharing the DB stay isolated by construction.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import crypto from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mountApiRoutes } from "../src/routes.js";
import { SESSION_COOKIE, SESSION_BEARER_PREFIX, signSession } from "../src/auth.js";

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
  let sellerId = ""; // listing owner
  let buyerId = ""; // offer author
  let strangerId = ""; // neither side
  let itemId = "";
  let sellerBearer = "";
  let buyerBearer = "";
  let sellerCookie = "";
  let buyerCookie = "";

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
    sellerBearer = `Bearer ${SESSION_BEARER_PREFIX}${signSession(sellerId)}`;
    buyerBearer = `Bearer ${SESSION_BEARER_PREFIX}${signSession(buyerId)}`;
    sellerCookie = `${SESSION_COOKIE}=${signSession(sellerId)}`;
    buyerCookie = `${SESSION_COOKIE}=${signSession(buyerId)}`;

    const item = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, currency, status)
       VALUES ($1, $2, 10000, 'EUR', 'active') RETURNING id`,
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

  /** Creates a pending offer through the API as the buyer. */
  async function makeOffer(amountCents: number, item = itemId) {
    const res = await post("/api/offers", { item_id: item, amount_cents: amountCents }, buyerBearer);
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
  });

  it("PUT validation: negative amounts → 400; unknown keys ignored by schema → 400", async () => {
    expect(
      (await put("/api/me/offer-settings", { floor_cents: -1 }, sellerBearer)).status,
    ).toBe(400);
    expect(
      (await put("/api/me/offer-settings", { floor_cents: 100, surprise: true }, sellerBearer)).status,
    ).toBe(400);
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
    const { offer } = await makeOffer(6000);
    for (const [cookie, role] of [
      [buyerCookie, "buyer"],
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
    expect(
      (await post("/api/offers", { item_id: itemId, amount_cents: 1.5 }, buyerBearer)).status,
    ).toBe(400);
    expect(
      (await post("/api/offers", { item_id: "not-a-uuid", amount_cents: 100 }, buyerBearer)).status,
    ).toBe(400);
  });

  it("happy create → 201 pending; floor too-low → 422 offer_too_low; own item → 409; dead listing → 409", async () => {
    const created = await makeOffer(6000);
    expect(created.offer.status).toBe("pending");
    expect(created.auto_rejected).toBe(false);

    const low = await post("/api/offers", { item_id: itemId, amount_cents: 4999 }, buyerBearer);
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
      buyerBearer,
    );
    expect(deadRes.status).toBe(409);
    expect((await deadRes.json()).code).toBe("item_unavailable");
  });

  it("floor rule with auto-accept: at/above Y auto-accepts into an order; between X and Y stays pending", async () => {
    await db.query("UPDATE sellers SET offer_floor_cents = 5000, offer_auto_accept_cents = 9000 WHERE id = $1", [sellerId]);
    const mid = await makeOffer(7000);
    expect(mid.offer.status).toBe("pending");
    const atY = await makeOffer(9000);
    expect(atY.offer.status).toBe("accepted");
    expect(atY.auto_accepted).toBe(true);
    expect(typeof atY.order_id).toBe("string");
    await db.query("UPDATE sellers SET offer_floor_cents = null, offer_auto_accept_cents = null WHERE id = $1", [sellerId]);
  });

  it("per-listing cap → 422 offer_limit_listing with a distinct code", async () => {
    const item = await db.query(
      `INSERT INTO items (seller_id, title, price_cents, currency, status)
       VALUES ($1, $2, 2000, 'EUR', 'active') RETURNING id`,
      [sellerId, `Cap item ${runTag}`],
    );
    const capId = item.rows[0].id;
    for (let i = 0; i < 5; i++) {
      const res = await post("/api/offers", { item_id: capId, amount_cents: 1000 }, buyerBearer);
      expect(res.status).toBe(201);
      // Decide each pending row (withdraw as author) so the OPEN cap never
      // trips first and the per-listing COUNT cap is what we exercise.
      if (i < 4) {
        const w = await post(`/api/offers/${(await res.json()).offer.id}/respond`, { action: "withdraw" }, buyerBearer);
        expect(w.status).toBe(200);
      }
    }
    const sixth = await post("/api/offers", { item_id: capId, amount_cents: 1000 }, buyerBearer);
    expect(sixth.status).toBe(422);
    expect((await sixth.json()).code).toBe("offer_limit_listing");
  });

  // -----------------------------------------------------------------------
  // Respond

  it("seller accept → accepted + order at the agreed price; cookie-only respond → 401", async () => {
    const { offer } = await makeOffer(6500);
    expect(
      (await post(`/api/offers/${offer.id}/respond`, { action: "accept" }, buyerCookie)).status,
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

  it("buyer counter retires the parent and births a new pending counter; seller counters free-priced; arity enforced", async () => {
    const { offer } = await makeOffer(6000);
    const arity = await post(`/api/offers/${offer.id}/respond`, { action: "counter" }, buyerBearer);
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

    // Seller counter → buyer counters back below the floor → instant floor reject.
    const low = await post(
      `/api/offers/${body.counter.id}/respond`,
      { action: "counter", amount_cents: 4000 },
      buyerBearer,
    );
    expect(low.status).toBe(200);
    expect((await low.json()).auto_rejected).toBe(true);
    const parentAfter = await db.query<{ status: string }>("SELECT status FROM item_offers WHERE id = $1", [body.counter.id]);
    expect(parentAfter.rows[0].status).toBe("pending");
  });

  it("reject by recipient; withdraw by author; not_recipient → 403; malformed id → 404", async () => {
    const a = await makeOffer(6000);
    const wrong = await post(`/api/offers/${a.offer.id}/respond`, { action: "withdraw" }, sellerBearer);
    expect(wrong.status).toBe(403);
    expect((await wrong.json()).code).toBe("not_recipient");
    const w = await post(`/api/offers/${a.offer.id}/respond`, { action: "withdraw" }, buyerBearer);
    expect(w.status).toBe(200);
    expect((await w.json()).offer.status).toBe("cancelled");

    const b = await makeOffer(6000);
    const r = await post(`/api/offers/${b.offer.id}/respond`, { action: "reject" }, sellerBearer);
    expect(r.status).toBe(200);
    expect((await r.json()).offer.status).toBe("rejected");

    expect(
      (await post(`/api/offers/00000000-0000-0000-0000-00000000000a/respond`, { action: "reject" }, sellerBearer)).status,
    ).toBe(404);
    expect((await post(`/api/offers/not-a-uuid/respond`, { action: "reject" }, sellerBearer)).status).toBe(404);
  });

  it("accept with no buyer default address on a shippable item → 422 shipping_address_required", async () => {
    const item = await db.query(
      `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
       VALUES ($1, $2, 10000, 'EUR', 'active', 'national') RETURNING id`,
      [sellerId, `Shippable item ${runTag}`],
    );
    const { offer } = await makeOffer(6000, item.rows[0].id);
    const res = await post(`/api/offers/${offer.id}/respond`, { action: "accept" }, sellerBearer);
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("shipping_address_required");
    // The lifecycle compensated the offer back to pending.
    const row = await db.query<{ status: string }>("SELECT status FROM item_offers WHERE id = $1", [offer.id]);
    expect(row.rows[0].status).toBe("pending");
  });
});
