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
import { mapOrderEvent, runNotifyFanout } from "../src/notify/fanout.js";
import { emailAllowedByPrefs, parseNotificationPrefs } from "../src/notify/prefs.js";
import { renderOrderEmail } from "../src/notify/templates.js";
import { quoteOfferFee } from "../src/offers.js";
import { createOrder } from "../src/order-flow.js";
import { attemptPayout, runSweeps } from "../src/orders-sweep.js";
import { api } from "../src/routes.js";
import { resolvePayoutCountry, setStripeForTests } from "../src/stripe.js";
import { itemToPublic } from "../src/tools.js";
import { processStripeEvent, processStripeV2Notification } from "../src/webhooks-stripe.js";
import { listenLocal } from "./listen-local.js";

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
  const off = { cardOnlyMode: true, firstSales: { enabled: false, maxSales: 3, maxCents: 1, alertDays: 1, refundDays: 90 } };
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
    await pool.query("TRUNCATE notifications, notify_watermarks, order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE");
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
    pool.query("UPDATE orders SET status = $2, payment_intent_id = 'pi_' || id WHERE id = $1", [id, status]);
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

  describe("what the seller hears", () => {
    const notices = async () =>
      (
        await pool.query<{ event_type: string; payload: Record<string, unknown>; template: string | null }>(
          `SELECT n.event_type, n.payload, e.template
             FROM notifications n LEFT JOIN email_outbox e ON e.notification_id = n.id
            WHERE n.recipient_id = $1 ORDER BY n.created_at, n.event_type`,
          [seller],
        )
      ).rows;
    const happened = (orderId: string, from: string, to: string) =>
      pool.query(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_type)
         VALUES ($1, 'transition', $2, $3, 'system')`,
        [orderId, from, to],
      );
    const sellAndDeliver = async () => {
      await runNotifyFanout(orderFlowConfig()); // the first run only marks where to start
      const order = await buy(await list());
      await happened(order.id, "pending", "sold");
      await happened(order.id, "in_transit", "delivered");
      await runNotifyFanout(orderFlowConfig());
    };

    it("says what is missing when the item is sold and when it arrives", async () => {
      await sellAndDeliver();
      const found = await notices();
      expect(found.map((notice) => [notice.event_type, notice.template])).toEqual(
        expect.arrayContaining([
          ["seller.item_sold", "seller.item_sold.v1"],
          ["seller.order_delivered", "seller.order_delivered.v1"],
        ]),
      );
      expect(found.every((notice) => notice.payload.needs_payout_details === true)).toBe(true);
      for (const { event_type, payload } of found) {
        const email = renderOrderEmail(event_type, payload, "http://site.test");
        expect(email.text).toContain("Add your details");
        expect(email.html).toContain("http://site.test/order/payout-setup");
      }
    });

    it("says nothing new to a seller who can be paid, or with the feature off", async () => {
      await onboard();
      await sellAndDeliver();
      const [sold, ...others] = await notices();
      expect(others).toEqual([]);
      expect(sold.payload).not.toHaveProperty("needs_payout_details");
      expect(renderOrderEmail("seller.item_sold", sold.payload, "http://site.test").text).not.toContain("your details");
    });

    it("keeps the sold notice as it was when nothing is missing", () => {
      const event = {
        id: "e", order_id: "o", event_type: "transition", from_status: "in_transit", to_status: "delivered",
        actor_type: "system", buyer_id: "b", seller_id: "s", item_id: "i", item_title: "Shoes", price_cents: 1,
        shipping_price_cents: 0, currency: "EUR", payment_mode: "stripe",
      } as unknown as Parameters<typeof mapOrderEvent>[0];
      expect(mapOrderEvent(event, { disputeWindowHours: 48 }).map((plan) => plan.role)).toEqual(["buyer"]);
    });

    it("reminds once per step for all the waiting money, and stops when it can be paid", async () => {
      const orders = [await buy(await list(3000)), await buy(await list(2000))];
      for (const order of orders) await setStatus(order.id, "payout_pending");
      await pool.query("UPDATE orders SET status_changed_at = now() + interval '1 hour' WHERE id = $1", [orders[1].id]);
      const reminders = async (age: number) => {
        await pool.query(
          "UPDATE orders SET status_changed_at = now() - make_interval(days => $2, mins => 1) WHERE id = $1",
          [orders[0].id, age],
        );
        await runSweeps(orderFlowConfig());
        await runSweeps(orderFlowConfig());
        return (await notices()).filter((notice) => notice.event_type === "seller.payout_waiting");
      };
      const first = await reminders(0);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({
        template: "seller.payout_waiting.v1",
        payload: { order_id: orders[0].id, amount_cents: 5000, currency: "EUR", sales: 2 },
      });
      expect(renderOrderEmail("seller.payout_waiting", first[0].payload, "http://site.test").html).toContain(
        "http://site.test/order/payout-setup",
      );
      expect(await reminders(2)).toHaveLength(1);
      expect(await reminders(3)).toHaveLength(2);
      // Days 7 and 14 passed unseen: one reminder, not two.
      expect(await reminders(15)).toHaveLength(3);
      await pool.query("UPDATE sellers SET payouts_blocked_at = now() WHERE id = $1", [seller]);
      expect(await reminders(31)).toHaveLength(3);
    });

    it("reminds every day in the last 15 days, about the sale that runs out first", async () => {
      const [later, first] = [await buy(await list(3000)), await buy(await list(2000))];
      for (const order of [later, first]) await setStatus(order.id, "payout_pending");
      const paid = async (order: { id: string }, days: number) => {
        await pool.query("DELETE FROM order_events WHERE order_id = $1", [order.id]);
        await pool.query("UPDATE orders SET created_at = now() - make_interval(days => $2, mins => 1) WHERE id = $1", [order.id, days]);
      };
      const reminders = async (days: number) => {
        await paid(first, days);
        await runSweeps(orderFlowConfig());
        await runSweeps(orderFlowConfig());
        return (await notices()).filter((notice) => notice.event_type === "seller.payout_waiting");
      };
      expect(await reminders(74)).toHaveLength(1); // the ordinary first one
      expect(await reminders(75)).toHaveLength(2);
      expect(await reminders(76)).toHaveLength(3);
      const last = (await reminders(89)).at(-1)!;
      expect(last.payload).toMatchObject({ order_id: first.id, amount_cents: 2000, sales: 1 });
      const left = new Date(String(last.payload.refund_on)).getTime() - Date.now();
      expect(left / 86_400_000).toBeCloseTo(1, 1);
      const email = renderOrderEmail("seller.payout_waiting", last.payload, "http://site.test");
      expect(email.text).toContain("it goes back to the buyer");
      expect(email.html).toContain("http://site.test/order/payout-setup");
    });

    it("cannot be turned off, like other notices about money", () => {
      for (const template of ["seller.payout_waiting.v1", "seller.payout_returned.v1"]) {
        expect(emailAllowedByPrefs(parseNotificationPrefs({ transactional_orders: "none" }), template)).toBe(true);
      }
    });
  });

  describe("when the details never arrive", () => {
    let refunds: { amount: number; key: string }[] = [];
    let refundFails = false;
    beforeEach(() => {
      refunds = [];
      refundFails = false;
      setStripeForTests({
        ...fakeStripe(),
        refunds: {
          create: async ({ amount }: { amount: number }, { idempotencyKey }: { idempotencyKey: string }) => {
            if (refundFails) throw new Error("provider down");
            refunds.push({ amount, key: idempotencyKey });
            return { id: "re_1", amount };
          },
        },
      } as unknown as Stripe);
    });

    /** A finished sale, paid this many days ago, and a minute: the database's clock sets the date and
     *  the program's reads it, so exactly on the limit a small difference would decide the test. */
    const finished = async (daysAgo: number) => {
      const order = await buy(await list());
      await setStatus(order.id, "payout_pending");
      await pool.query("UPDATE items SET status = 'sold' WHERE id = $1", [order.item_id]);
      await pool.query(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_type, created_at)
         VALUES ($1, 'transition', 'pending', 'sold', 'stripe', now() - make_interval(days => $2, mins => 1))`,
        [order.id, daysAgo],
      );
      return order;
    };
    const read = async (id: string) =>
      (
        await pool.query<{ status: string; refund_id: string | null; transfer_id: string | null; item_status: string }>(
          `SELECT o.status, o.refund_id, o.transfer_id, i.status AS item_status
             FROM orders o JOIN items i ON i.id = o.item_id WHERE o.id = $1`,
          [id],
        )
      ).rows[0];
    const alerts = async (kind: string) =>
      (await pool.query("SELECT 1 FROM email_outbox WHERE template LIKE $1", [`operator.${kind}%`])).rowCount;

    it("gives the buyer everything back on day 90, once, and not on day 89", async () => {
      const early = await finished(89);
      const order = await finished(90);
      await runSweeps(orderFlowConfig());
      await runSweeps(orderFlowConfig());
      expect(await read(early.id)).toMatchObject({ status: "payout_pending", refund_id: null });
      // The buyer has the item, so it is not for sale again.
      expect(await read(order.id)).toEqual({ status: "refunding", refund_id: "re_1", transfer_id: null, item_status: "sold" });
      const total = order.price_cents + order.shipping_price_cents + order.buyer_protection_fee_cents;
      expect(refunds).toEqual([{ amount: total, key: `refund:${order.id}` }]);
    });

    it("still counts a returned sale towards the limit, unlike any other refund", async () => {
      const returned = await finished(90);
      await runSweeps(orderFlowConfig());
      expect((await read(returned.id)).status).toBe("refunding");
      await setStatus(returned.id, "refunded");
      const other = await buy(await list());
      await setStatus(other.id, "refunded");
      expect(await firstSalesState(seller)).toMatchObject({ sales: 1, sales_left: 2 });

      await buy(await list());
      await buy(await list());
      await expect(buy(await list())).rejects.toThrow();
      expect(await firstSalesState(seller)).toMatchObject({ sales: 3, sales_left: 0 });
      // Giving the details lifts the limit, whatever was returned before.
      await onboard();
      await expect(buy(await list())).resolves.toBeTruthy();
    });

    it("shows the seller the first refund date in the last days, and only while they can prevent it", async () => {
      const seen = async () => (await firstSalesState(seller))!.next_refund;
      await finished(74);
      expect(await seen()).toBeNull();
      const first = await finished(80);
      const next = (await seen())!;
      expect(next.amount_cents).toBe(first.price_cents + first.shipping_price_cents);
      expect((new Date(next.on).getTime() - Date.now()) / 86_400_000).toBeCloseTo(10, 1);
      await pool.query("UPDATE sellers SET payouts_checking = true WHERE id = $1", [seller]);
      expect(await seen()).toBeNull();
      await pool.query("UPDATE sellers SET payouts_checking = false, payouts_blocked_at = now() WHERE id = $1", [seller]);
      expect(await seen()).toBeNull();
    });

    it("tells both what happened", async () => {
      await runNotifyFanout(orderFlowConfig());
      const order = await finished(90);
      await runSweeps(orderFlowConfig());
      await runNotifyFanout(orderFlowConfig());
      const { rows } = await pool.query<{ event_type: string; recipient_id: string; payload: Record<string, unknown> }>(
        "SELECT event_type, recipient_id, payload FROM notifications WHERE order_id = $1",
        [order.id],
      );
      const told = (type: string) => rows.find((row) => row.event_type === type)!;
      expect(told("buyer.refund_initiated").recipient_id).toBe(buyer);
      expect(renderOrderEmail("buyer.refund_initiated", told("buyer.refund_initiated").payload, "http://site.test").text).toContain(
        "The seller could not be paid in time",
      );
      expect(told("seller.payout_returned").recipient_id).toBe(seller);
      expect(renderOrderEmail("seller.payout_returned", told("seller.payout_returned").payload, "http://site.test").text).toContain(
        "went back to the buyer",
      );
    });

    it("never pays a sale whose refund started, even if the details arrive in between", async () => {
      const order = await finished(90);
      refundFails = true;
      await runSweeps(orderFlowConfig());
      expect(await read(order.id)).toMatchObject({ status: "payout_pending", refund_id: null });
      await onboard();
      refundFails = false;
      await expect(attemptPayout(order)).rejects.toThrow("refunded to the buyer");
      await runSweeps(orderFlowConfig());
      expect(transfers).toEqual([]);
      expect(await read(order.id)).toMatchObject({ status: "refunding", refund_id: "re_1" });
    });

    it("records the refund when a chargeback gets in first, and asks for help", async () => {
      const order = await finished(90);
      setStripeForTests({
        ...fakeStripe(),
        refunds: {
          create: async () => {
            await pool.query("UPDATE orders SET status = 'disputed' WHERE id = $1", [order.id]);
            return { id: "re_1", amount: 1 };
          },
        },
      } as unknown as Stripe);
      process.env.OPERATOR_ALERT_EMAIL = "ops@t.dev";
      try {
        await runSweeps(orderFlowConfig());
      } finally {
        delete process.env.OPERATOR_ALERT_EMAIL;
      }
      expect(await read(order.id)).toMatchObject({ status: "disputed", refund_id: "re_1" });
      expect(await alerts("missing_details_refund_failed")).toBe(1);
    });

    it("pays the seller instead when the details arrive before the last day ends", async () => {
      const order = await finished(91);
      await onboard();
      await runSweeps(orderFlowConfig());
      expect(refunds).toEqual([]);
      expect(transfers).toHaveLength(1);
      expect((await read(order.id)).transfer_id).toBe("tr_1");
    });

    it.each(["payouts_checking = true", "payouts_blocked_at = now()"])(
      "leaves it to a person, and says so in time, with %s",
      async (state) => {
        const order = await finished(76);
        await pool.query(`UPDATE sellers SET ${state} WHERE id = $1`, [seller]);
        process.env.OPERATOR_ALERT_EMAIL = "ops@t.dev";
        try {
          await runSweeps(orderFlowConfig());
          expect(await alerts("held_money_limit")).toBe(1);
          await pool.query("UPDATE order_events SET created_at = now() - interval '95 days' WHERE order_id = $1", [order.id]);
          await runSweeps(orderFlowConfig());
        } finally {
          delete process.env.OPERATOR_ALERT_EMAIL;
        }
        expect(await alerts("held_money_limit")).toBe(1);
        expect(refunds).toEqual([]);
      },
    );

    it("does nothing with the feature off", async () => {
      await finished(120);
      process.env.SELL_BEFORE_PAYOUT = "";
      await runSweeps(orderFlowConfig());
      expect(refunds).toEqual([]);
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

    it("says when the details are being checked, and sends no reminder meanwhile", async () => {
      const order = await buy(await list());
      await setStatus(order.id, "payout_pending");
      await v2("pending");
      expect(await firstSalesState(seller)).toMatchObject({ checking: true, blocked: false });
      await runSweeps(orderFlowConfig());
      const waiting = () => pool.query("SELECT 1 FROM notifications WHERE event_type = 'seller.payout_waiting'");
      expect((await waiting()).rowCount).toBe(0);
      await v2("restricted");
      expect(await firstSalesState(seller)).toMatchObject({ checking: false });
      await runSweeps(orderFlowConfig());
      expect((await waiting()).rowCount).toBe(1);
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
      const server = await listenLocal(app);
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
