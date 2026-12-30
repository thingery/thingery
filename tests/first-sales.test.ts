// Selling before payout setup (docs/specs/sell-before-payout.md): who may sell,
// the limits, and the money that waits. DB-backed; Stripe is faked.

import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";
import type Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession } from "../src/auth.js";
import { orderFlowConfig } from "../src/config.js";
import { pool } from "../src/db.js";
import { cardReadySql, firstSalesState } from "../src/first-sales.js";
import { releaseFunds } from "../src/fulfillment.js";
import { getItem, getPublicItem } from "../src/items.js";
import { quoteOfferFee } from "../src/offers.js";
import { createOrder } from "../src/order-flow.js";
import { runSweeps } from "../src/orders-sweep.js";
import { api } from "../src/routes.js";
import { resolvePayoutCountry, setStripeForTests } from "../src/stripe.js";
import { itemToPublic } from "../src/tools.js";
import { processStripeEvent, processStripeV2Notification } from "../src/webhooks-stripe.js";

const schemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "schema.sql");
const connectionString = process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";
const available = await (async () => {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
})();

const ENV = {
  CARD_ONLY_MODE: "true",
  SELL_BEFORE_PAYOUT: "true",
  STRIPE_SECRET_KEY: "sk_test_first",
  SELLER_COUNTRY_ALLOWLIST: "PT,IT",
  SESSION_SECRET: "first-sales-test-secret-0123456789abcdef",
  PUBLIC_BASE_URL: "http://site.test",
};

it("with the flag off the SQL is the onboarded check alone", () => {
  const off = { cardOnlyMode: true, firstSales: { enabled: false, maxSales: 3, maxCents: 1, alertDays: 1 } };
  expect(cardReadySql("s", { priceCents: "i.price_cents", currency: "i.currency" }, off)).toBe(
    "(s.stripe_account_id IS NOT NULL AND s.stripe_onboarded_at IS NOT NULL)",
  );
  // Without card-only mode a seller already sells off-platform.
  expect(
    cardReadySql("s", { priceCents: "1", currency: "'EUR'" }, { cardOnlyMode: false, firstSales: { ...off.firstSales, enabled: true } }),
  ).not.toContain("selling_country");
});

describe.skipIf(!available)("first sales (DB)", () => {
  const before = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
  let transfers: string[] = [];
  let seller = "";
  let buyer = "";

  function fakeStripe(): Stripe {
    let sessions = 0;
    return {
      checkout: { sessions: { create: async () => ({ id: `cs_${(sessions += 1)}_${Math.random()}`, url: "https://pay.test/x" }) } },
      accounts: { retrieve: async () => ({ capabilities: { transfers: "active" } }) },
      paymentIntents: {
        retrieve: async () => ({
          latest_charge: {
            id: "ch_1", status: "succeeded", amount: 3220, currency: "eur",
            balance_transaction: { amount: 3220, currency: "eur", fee: 60 },
          },
        }),
      },
      transfers: {
        create: async (_: unknown, options: { idempotencyKey: string }) => {
          transfers.push(options.idempotencyKey);
          return { id: `tr_${transfers.length}`, amount: 3000, currency: "eur" };
        },
      },
    } as unknown as Stripe;
  }

  beforeAll(async () => {
    await pool.query(readFileSync(schemaPath, "utf8"));
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setStripeForTests(null);
  });
  beforeEach(async () => {
    Object.assign(process.env, ENV);
    transfers = [];
    setStripeForTests(fakeStripe());
    await pool.query("TRUNCATE order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE");
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email, email_verified_at, selling_country)
       VALUES ('h1','Marta','marta@t.dev', now(), 'PT'), ('h2','Ana','ana@t.dev', now(), NULL) RETURNING id`,
    );
    seller = rows[0].id;
    buyer = rows[1].id;
  });

  const list = async (cents = 3000, currency = "EUR") =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, currency, shipping_tier, status)
         VALUES ($1, 'Shoes', $2, $3, 'local', 'active') RETURNING id`,
        [seller, cents, currency],
      )
    ).rows[0].id;
  const buy = async (itemId: string) => (await createOrder({ buyerId: buyer, itemId })).order;
  const refused = (itemId: string) =>
    expect(createOrder({ buyerId: buyer, itemId })).rejects.toMatchObject({ code: "seller_not_payout_ready" });
  const setStatus = (id: string, status: string) =>
    pool.query("UPDATE orders SET status = $2, payment_intent_id = 'pi_1' WHERE id = $1", [id, status]);
  const onboard = () =>
    pool.query(
      "UPDATE sellers SET stripe_account_id = 'acct_1', stripe_onboarded_at = now(), stripe_account_country = 'PT' WHERE id = $1",
      [seller],
    );

  it("lets a buyer pay by card, with the fee, before payout setup", async () => {
    const itemId = await list();
    const shown = itemToPublic((await getPublicItem(itemId))!);
    expect(shown).toMatchObject({ orderable: true, payment_available: true, buyer_protection_fee_cents: 220 });
    expect(await quoteOfferFee(itemId, 2000)).toMatchObject({ buyer_protection_fee_cents: 170 });
    const order = await buy(itemId);
    expect(order.payment_mode).toBe("stripe");
  });

  it("stays closed with the flag off", async () => {
    delete process.env.SELL_BEFORE_PAYOUT;
    const itemId = await list();
    expect(itemToPublic((await getItem(itemId))!)).toMatchObject({ orderable: false });
    await refused(itemId);
    expect(await firstSalesState(seller)).toBeNull();
  });

  it.each([
    ["no known country", "selling_country = NULL"],
    ["an unverified email", "email_verified_at = NULL"],
    ["a rejected payout account", "payouts_blocked_at = now()"],
    ["an account takeover under review", "payout_takeover_block = true"],
  ])("refuses a seller with %s", async (_, change) => {
    await pool.query(`UPDATE sellers SET ${change} WHERE id = $1`, [seller]);
    const itemId = await list();
    expect(itemToPublic((await getItem(itemId))!)).toMatchObject({ orderable: false });
    await refused(itemId);
  });

  it("refuses a country the deployment does not allow, and another currency", async () => {
    await refused(await list(3000, "USD"));
    await pool.query("UPDATE sellers SET selling_country = 'FR' WHERE id = $1", [seller]);
    await expect(createOrder({ buyerId: buyer, itemId: await list() })).rejects.toMatchObject({
      code: "seller_country_not_allowed",
    });
  });

  it("takes the country from a saved address, also for the payout account", async () => {
    await pool.query("UPDATE sellers SET selling_country = NULL WHERE id = $1", [seller]);
    await pool.query(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country)
       VALUES ($1, 'Home', 'Marta', 'Via Roma 1', 'Milano', '20121', 'IT')`,
      [seller],
    );
    expect((await firstSalesState(seller))?.country).toBe("IT");
    expect((await buy(await list())).payment_mode).toBe("stripe");
    // What the seller answered wins over an address saved for shopping.
    await pool.query("UPDATE sellers SET selling_country = 'PT' WHERE id = $1", [seller]);
    expect(await resolvePayoutCountry(seller, undefined)).toBe("PT");
  });

  it("stops at three sales; a cancelled or refunded one does not count", async () => {
    process.env.MAX_PENDING_ORDERS_PER_BUYER = "20";
    const orders = [await buy(await list(1000)), await buy(await list(1000)), await buy(await list(1000))];
    const fourth = await list(1000);
    expect(itemToPublic((await getItem(fourth))!)).toMatchObject({
      orderable: false,
      payment_unavailable_reason: "seller_not_payout_ready",
    });
    await refused(fourth);
    expect(await firstSalesState(seller)).toMatchObject({ sales: 3, sales_left: 0, cents_left: 12000 });
    await setStatus(orders[0].id, "refunded");
    expect((await buy(fourth)).payment_mode).toBe("stripe");
    delete process.env.MAX_PENDING_ORDERS_PER_BUYER;
  });

  it("stops at 150 euros in total, counting the item being bought", async () => {
    await refused(await list(15001));
    await buy(await list(10000));
    await refused(await list(5001));
    expect((await buy(await list(5000))).payment_mode).toBe("stripe");
  });

  it("does not let two buyers take the last allowed sale together", async () => {
    const [a, b] = [await list(10000), await list(10000)];
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ('h3','João','joao@t.dev') RETURNING id",
    );
    const results = await Promise.allSettled([
      createOrder({ buyerId: buyer, itemId: a }),
      createOrder({ buyerId: rows[0].id, itemId: b }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  it("has no limit once the seller can be paid", async () => {
    await onboard();
    expect((await buy(await list(90000))).payment_mode).toBe("stripe");
    expect(await firstSalesState(seller)).toBeNull();
  });

  describe("the money of a finished sale", () => {
    const deliver = async () => {
      const order = await buy(await list());
      await setStatus(order.id, "delivered");
      return order.id;
    };
    const read = async (id: string) =>
      (await pool.query<{ status: string; transfer_id: string | null }>("SELECT status, transfer_id FROM orders WHERE id = $1", [id])).rows[0];
    const failures = async () =>
      (await pool.query("SELECT 1 FROM order_events WHERE event_type = 'payout_attempt_failed'")).rowCount;

    it("waits without counting as a failure, then goes out by itself", async () => {
      const id = await deliver();
      await pool.query("UPDATE orders SET dispute_deadline = now() - interval '1 hour' WHERE id = $1", [id]);
      await runSweeps(orderFlowConfig());
      await runSweeps(orderFlowConfig());
      expect(await read(id)).toEqual({ status: "payout_pending", transfer_id: null });
      expect(await failures()).toBe(0);
      expect(transfers).toEqual([]);
      expect(await firstSalesState(seller)).toMatchObject({ waiting_sales: 1, waiting_cents: 3000 });

      await onboard();
      await runSweeps(orderFlowConfig());
      expect((await read(id)).transfer_id).toBe("tr_1");
      expect(transfers).toEqual([`payout:${id}`]);
    });

    it("lets the buyer close the sale early", async () => {
      const id = await deliver();
      const { order } = await releaseFunds(id, buyer);
      expect(order.status).toBe("payout_pending");
      expect(await failures()).toBe(0);
      expect(transfers).toEqual([]);
    });

    it("is still paid after the feature is turned off", async () => {
      const id = await deliver();
      await releaseFunds(id, buyer);
      delete process.env.SELL_BEFORE_PAYOUT;
      await onboard();
      await runSweeps(orderFlowConfig());
      expect((await read(id)).transfer_id).toBe("tr_1");
    });

    it("alerts the operator later than a stuck payout, unless the seller is blocked", async () => {
      const id = await deliver();
      await releaseFunds(id, buyer);
      const stuck = async (age: number) => {
        await pool.query("UPDATE orders SET status_changed_at = now() - make_interval(days => $2) WHERE id = $1", [id, age]);
        return (await runSweeps(orderFlowConfig()))["7-stuck-money"]?.acted;
      };
      expect(await stuck(30)).toBe(0);
      expect(await stuck(46)).toBe(1);
      await pool.query("UPDATE sellers SET payouts_blocked_at = now() WHERE id = $1", [seller]);
      expect(await stuck(30)).toBe(1);
    });
  });

  describe("what Stripe says about the account", () => {
    const blocked = async () => (await firstSalesState(seller))?.blocked;
    const v2 = async (status: string) => {
      const db = await pool.connect();
      try {
        await processStripeV2Notification(
          {
            type: "v2.core.account[configuration.recipient].capability_status_updated",
            fetchRelatedObject: async () => ({
              id: "acct_1",
              configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status } } } } },
            }),
          } as unknown as Stripe.V2.Core.EventNotification,
          db,
          orderFlowConfig(),
        );
      } finally {
        db.release();
      }
    };
    beforeEach(() => pool.query("UPDATE sellers SET stripe_account_id = 'acct_1' WHERE id = $1", [seller]));

    it("keeps selling while the details are incomplete", async () => {
      await v2("restricted");
      expect(await blocked()).toBe(false);
      expect((await buy(await list())).payment_mode).toBe("stripe");
    });

    it("stops when the account is rejected, and opens when it is accepted", async () => {
      await v2("rejected");
      expect(await blocked()).toBe(true);
      await refused(await list());
      await v2("active");
      expect(await firstSalesState(seller)).toBeNull();
    });

    it("stops when payouts go off after being on", async () => {
      await v2("active");
      await v2("restricted");
      expect(await blocked()).toBe(true);
      await refused(await list());
    });

    it("reads a rejection in the older account event too", async () => {
      const db = await pool.connect();
      try {
        await processStripeEvent(
          {
            id: "evt_1",
            livemode: false,
            type: "account.updated",
            data: {
              object: {
                id: "acct_1", object: "account", capabilities: { transfers: "inactive" },
                requirements: { disabled_reason: "rejected.fraud" },
              },
            },
          } as unknown as Stripe.Event,
          db,
          orderFlowConfig(),
        );
      } finally {
        db.release();
      }
      expect(await blocked()).toBe(true);
    });
  });

  describe("PUT /api/me/selling-country", () => {
    async function put(country: unknown, options: { as?: string; origin?: string } = {}) {
      const app = express().use(express.json()).use("/api", api);
      const server = app.listen(0);
      try {
        const { port } = server.address() as AddressInfo;
        const as = options.as ?? seller;
        const answer = await fetch(`http://127.0.0.1:${port}/api/me/selling-country`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            origin: options.origin ?? "http://site.test",
            ...(as ? { cookie: `${SESSION_COOKIE}=${signSession(as, 0)}` } : {}),
          },
          body: JSON.stringify({ country }),
        });
        return { status: answer.status, body: await answer.json() };
      } finally {
        server.close();
      }
    }
    const saved = async () =>
      (await pool.query("SELECT selling_country FROM sellers WHERE id = $1", [seller])).rows[0].selling_country;

    it("saves a supported country", async () => {
      expect(await put("it")).toEqual({ status: 200, body: { country: "IT" } });
      expect(await saved()).toBe("IT");
    });

    it("refuses what it cannot use, and leaves the answer alone", async () => {
      expect(await put("XX")).toMatchObject({ status: 400, body: { error: "invalid_country" } });
      expect(await put(7)).toMatchObject({ status: 400 });
      expect(await put("FR")).toMatchObject({ status: 400, body: { error: "country_not_supported" } });
      expect((await put("IT", { origin: "https://evil.test" })).status).toBe(403);
      expect((await put("IT", { as: "" })).status).toBe(401);
      await pool.query("UPDATE sellers SET stripe_account_id = 'acct_1' WHERE id = $1", [seller]);
      expect(await put("IT")).toMatchObject({ status: 409 });
      delete process.env.SELL_BEFORE_PAYOUT;
      expect((await put("IT")).status).toBe(404);
      expect(await saved()).toBe("PT");
    });
  });
});
