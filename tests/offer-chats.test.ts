// The chat about an item (docs/specs/offer-chats.md). DB-backed, same contract as
// tests/offers-web-routes.test.ts: a reachable Postgres is required, and every fixture is
// unique to the run, so suites sharing the database stay apart.

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import express from "express";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession } from "../src/auth.js";
import { renderOrderEmail } from "../src/notify/templates.js";
import { MAX_NEW_CHATS_PER_BUYER_PER_DAY, MESSAGE_EMAIL_DELAY_MINUTES, MESSAGES_PER_OFFER_CHAT_PER_SENDER, messageSeller, sendOfferMessage } from "../src/offer-chats.js";
import { RateLimiter } from "../src/rate-limit.js";
import { mountApiRoutes } from "../src/routes.js";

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

describe.skipIf(!available)("offer chats", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  // Letters around every digit: eight digits in a name look like a phone number, and those are masked.
  const tag = [...crypto.randomBytes(4).toString("hex")].join("x");
  let n = 0;
  // Fresh people and a fresh item per test: caps and markers are per pair.
  let seller = "";
  let buyer = "";
  let stranger = "";
  let item = "";

  const account = async (label: string) =>
    (
      await db.query<{ id: string }>(
        "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3) RETURNING id",
        [`thg_${tag}-${label}-${n}`, `${label} ${tag}`, `${tag}-${label}-${n}@example.test`],
      )
    ).rows[0].id;
  const listing = async () =>
    (
      await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
         VALUES ($1, $2, 10000, 'EUR', 'active', 'local') RETURNING id`,
        [seller, `Chat item ${tag}`],
      )
    ).rows[0].id;

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    const schema = readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8");
    // Twice: the whole file runs again on every deploy.
    await db.query(schema);
    await db.query(schema);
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
    await db?.end().catch(() => {});
  });
  beforeEach(async () => {
    n += 1;
    [seller, buyer, stranger] = [await account("seller"), await account("buyer"), await account("stranger")];
    item = await listing();
  });

  const bearer = (id: string) => ({ authorization: `Bearer thgs_${signSession(id)}` });
  const get = async (url: string, who?: string) => {
    const res = await fetch(`${base}${url}`, { headers: who ? bearer(who) : {} });
    return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() };
  };
  const post = async (url: string, body: unknown, headers: Record<string, string>) => {
    const res = await fetch(`${base}${url}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const offer = async (cents = 8000, who = buyer) =>
    (await post("/api/offers", { item_id: item, amount_cents: cents }, bearer(who))).body.offer.id as string;
  const say = (id: string, body: string, who: string) =>
    post(`/api/offer-chats/${id}/messages`, { body }, bearer(who));

  it("opens with the offer, and both parties read the same chat from their own side", async () => {
    const id = await offer();
    expect((await say(id, "Hi! I can pick them up.", buyer)).status).toBe(201);

    const forSeller = await get("/api/offer-chats", seller);
    expect(forSeller.cache).toBe("no-store");
    expect(forSeller.body.chats).toHaveLength(1);
    expect(forSeller.body.chats[0]).toMatchObject({
      id,
      role: "seller",
      counterpart_name: `buyer ${tag}`,
      unread: 2, // the offer and the message
      order_id: null,
      can_send: true,
      last_message: { preview: "Hi! I can pick them up.", sender_role: "buyer" },
      latest_offer: { id, amount_cents: 8000, status: "pending", created_by: "buyer" },
    });
    expect((await get("/api/offer-chats", buyer)).body.chats[0]).toMatchObject({ role: "buyer", unread: 0 });

    const open = await get(`/api/offer-chats/${id}`, seller);
    expect(open.body.offers[0].expires_in_seconds).toBeGreaterThan(71 * 3600);
    expect(open.body.messages).toMatchObject([{ body: "Hi! I can pick them up.", sender_role: "buyer" }]);
    expect(JSON.stringify(open.body)).not.toContain("@example.test");
  });

  it("clears the unread count when read, and only then", async () => {
    const id = await offer();
    await get(`/api/offer-chats/${id}?mark_read=false`, seller);
    expect((await get("/api/offer-chats", seller)).body.chats[0].unread).toBe(1);
    await get(`/api/offer-chats/${id}`, seller);
    expect((await get("/api/offer-chats", seller)).body.chats[0].unread).toBe(0);

    // An answer to the buyer's offer is news for the buyer, not for who answered.
    await get(`/api/offer-chats/${id}`, buyer);
    await post(`/api/offers/${id}/respond`, { action: "reject" }, bearer(seller));
    expect((await get("/api/offer-chats", buyer)).body.chats[0].unread).toBe(1);
    expect((await get("/api/offer-chats", seller)).body.chats[0].unread).toBe(0);
  });

  it("keeps one chat through a counteroffer, reachable by either offer", async () => {
    const id = await offer();
    const { body } = await post(
      `/api/offers/${id}/respond`,
      { action: "counter", amount_cents: 9000 },
      bearer(seller),
    );
    const chats = (await get("/api/offer-chats", buyer)).body.chats;
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ id, unread: 1, latest_offer: { amount_cents: 9000, created_by: "seller" } });
    const viaCounter = await get(`/api/offer-chats/${body.counter.id}`, buyer);
    expect(viaCounter.body.chat.id).toBe(id);
    expect(viaCounter.body.offers.map((o: { status: string }) => o.status)).toEqual(["countered", "pending"]);
  });

  describe("the seller's own offer", () => {
    const price = (id: string, cents: unknown, who = seller) =>
      post(`/api/offer-chats/${id}/offers`, { amount_cents: cents }, bearer(who));
    const respond = (id: string, action: string, who: string) =>
      post(`/api/offers/${id}/respond`, { action }, bearer(who));

    it("follows a declined offer, and the buyer can answer it", async () => {
      const id = await offer(8000);
      await respond(id, "reject", seller);
      const made = await price(id, 9000);
      expect(made.status).toBe(201);
      expect(made.body.offer).toMatchObject({
        amount_cents: 9000, created_by: "seller", status: "pending", parent_offer_id: null,
      });

      const chat = (await get(`/api/offer-chats/${id}`, buyer)).body;
      expect(chat.chat.id).toBe(id);
      expect(chat.offers.map((o: { status: string }) => o.status)).toEqual(["rejected", "pending"]);

      const notice = await db.query(
        `SELECT n.event_type, n.payload, e.subject FROM notifications n
           JOIN email_outbox e ON e.notification_id = n.id
          WHERE n.recipient_id = $1 AND n.event_type = 'buyer.offer_received'`,
        [buyer],
      );
      expect(notice.rows).toHaveLength(1);
      expect(notice.rows[0].payload).toMatchObject({ offer_id: made.body.offer.id, amount_cents: 9000 });

      const counter = await post(
        `/api/offers/${made.body.offer.id}/respond`, { action: "counter", amount_cents: 8500 }, bearer(buyer),
      );
      expect(counter.status).toBe(200);
      expect(counter.body.counter).toMatchObject({ created_by: "buyer", parent_offer_id: made.body.offer.id });
    });

    it("answers a question, and follows a withdrawn or expired offer", async () => {
      const asked = (await post("/api/offer-chats", { item_id: item, body: "Any marks?" }, bearer(buyer))).body.chat_id;
      const first = await price(asked, 9500);
      expect(first.status).toBe(201);
      expect((await respond(first.body.offer.id, "withdraw", seller)).status).toBe(200);
      const second = await price(asked, 9000);
      expect(second.status).toBe(201);
      await db.query("UPDATE item_offers SET status = 'expired', decided_at = now() WHERE id = $1", [second.body.offer.id]);
      expect((await price(asked, 8500)).status).toBe(201);
    });

    it("waits while another offer is on the table, even when sent twice at once", async () => {
      const id = await offer(8000);
      expect(await price(id, 9000)).toMatchObject({ status: 422, body: { code: "offer_limit_open" } });
      await respond(id, "reject", seller);
      const both = await Promise.all([price(id, 9000), price(id, 9000)]);
      expect(both.map(({ status }) => status).sort()).toEqual([201, 422]);
      // The refused one used up nothing of the day's allowance.
      const used = await db.query("SELECT offers FROM offer_buyer_quota WHERE buyer_id = $1", [seller]);
      expect(used.rows).toEqual([{ offers: 1 }]);
    });

    it("is the seller's alone, inside a chat they have", async () => {
      const id = await offer(8000);
      await respond(id, "reject", seller);
      expect(await price(id, 9000, buyer)).toMatchObject({ status: 403, body: { code: "not_recipient" } });
      expect(await price(id, 9000, stranger)).toMatchObject({ status: 404, body: { code: "not_found" } });
      expect((await price(crypto.randomUUID(), 9000)).status).toBe(404);
      expect((await price("nope", 9000)).status).toBe(404);
      const cookie = { cookie: `${SESSION_COOKIE}=${signSession(seller)}` };
      expect((await post(`/api/offer-chats/${id}/offers`, { amount_cents: 9000 }, cookie)).status).toBe(401);
    });

    it("stays within the listed price and needs the listing on sale", async () => {
      const id = await offer(8000);
      await respond(id, "reject", seller);
      for (const bad of [0, -1, 1.5, "9000", undefined]) expect((await price(id, bad)).status).toBe(400);
      expect(await price(id, 10001)).toMatchObject({ status: 422, body: { code: "bad_amount" } });
      await db.query("UPDATE items SET status = 'sold' WHERE id = $1", [item]);
      expect(await price(id, 9000)).toMatchObject({ status: 409, body: { code: "item_unavailable" } });
    });

    it("counts toward the item's limit for that buyer", async () => {
      const id = await offer(8000);
      await respond(id, "reject", seller);
      for (let made = 1; made < 5; made += 1) {
        const next = await price(id, 9000);
        expect(next.status).toBe(201);
        await respond(next.body.offer.id, "reject", buyer);
      }
      expect(await price(id, 9000)).toMatchObject({ status: 422, body: { code: "offer_limit_listing" } });
    });
  });

  it("answers a stranger, a missing chat and a malformed id with one 404", async () => {
    const id = await offer();
    const answers = [
      await get(`/api/offer-chats/${id}`, stranger),
      await get(`/api/offer-chats/${crypto.randomUUID()}`, stranger),
      await get("/api/offer-chats/not-an-id", stranger),
      await say(id, "hello", stranger),
    ];
    for (const { status, body } of answers) {
      expect(status).toBe(404);
      expect(body).toEqual({ error: "Chat not found.", code: "not_found" });
    }
    expect((await get("/api/offer-chats", stranger)).body.chats).toEqual([]);
    expect((await get(`/api/offer-chats/${id}`)).status).toBe(401);
  });

  it("keeps two buyers of one item apart", async () => {
    const mine = await offer();
    const theirs = await offer(7000, stranger);
    await say(theirs, "only for the seller", stranger);
    expect((await get("/api/offer-chats", seller)).body.chats).toHaveLength(2);
    expect((await get(`/api/offer-chats/${mine}`, buyer)).body.messages).toEqual([]);
    expect((await get(`/api/offer-chats/${theirs}`, buyer)).status).toBe(404);
  });

  it("does not take a cookie for a write", async () => {
    const id = await offer();
    const cookie = { cookie: `${SESSION_COOKIE}=${signSession(buyer)}` };
    expect((await post(`/api/offer-chats/${id}/messages`, { body: "hi" }, cookie)).status).toBe(401);
  });

  it("covers contact details for both sides, preview included, until there is an order", async () => {
    const id = await offer();
    const sent = await say(id, "My number is 912 345 678", buyer);
    expect(sent.body.message.body).toBe("My number is •••");
    for (const who of [buyer, seller]) {
      const all = JSON.stringify([
        (await get(`/api/offer-chats/${id}`, who)).body,
        (await get("/api/offer-chats", who)).body,
      ]);
      expect(all).toContain("My number is •••");
      // With its space: a random id can hold the three digits alone.
      expect(all).not.toContain("345 678");
    }
  });

  it("hands over to the order: earlier part readable there, sending closed here", async () => {
    const id = await offer();
    await say(id, "My number is 912 345 678", buyer);
    const accepted = await post(`/api/offers/${id}/respond`, { action: "accept" }, bearer(seller));
    expect(accepted.status).toBe(200);
    const orderId = accepted.body.order_id as string;

    expect((await get("/api/offer-chats", buyer)).body.chats[0]).toMatchObject({
      order_id: orderId,
      can_send: false,
    });
    expect((await say(id, "still here?", buyer)).body).toMatchObject({ code: "forbidden" });

    const before = await get(`/api/orders/${orderId}/offer-chat`, seller);
    expect(before.body.offers).toMatchObject([{ id, status: "accepted", order_id: orderId }]);
    expect(before.body.messages[0].body).toBe("My number is 912 345 678");
    expect((await get(`/api/orders/${orderId}/offer-chat`, stranger)).status).toBe(404);

    // The unpaid order fell through and the listing came back: a new offer reopens the chat.
    await db.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [orderId]);
    await db.query("UPDATE item_offers SET status = 'expired_unpaid' WHERE id = $1", [id]);
    await db.query("UPDATE items SET status = 'active' WHERE id = $1", [item]);
    const next = await offer(8500);
    const reopened = await get(`/api/offer-chats/${next}`, buyer);
    expect(reopened.body.chat).toMatchObject({ id, order_id: null, can_send: true });
    expect(reopened.body.messages[0].body).toBe("My number is •••");
    // The old order still shows only what came before it.
    expect((await get(`/api/orders/${orderId}/offer-chat`, buyer)).body.offers).toHaveLength(1);
  });

  it("has nothing to show for an order made without an offer", async () => {
    const id = await offer();
    const { body } = await post(`/api/offers/${id}/respond`, { action: "accept" }, bearer(seller));
    await db.query("DELETE FROM item_offers WHERE id = $1", [id]);
    expect((await get(`/api/orders/${body.order_id}/offer-chat`, buyer)).status).toBe(404);
  });

  it("closes when the listing is gone, and stays readable", async () => {
    const id = await offer();
    await db.query("UPDATE items SET status = 'sold' WHERE id = $1", [item]);
    expect((await say(id, "hi", buyer)).status).toBe(409);
    expect((await get(`/api/offer-chats/${id}`, buyer)).body.chat.can_send).toBe(false);
  });

  it("bounds messages per person and per hour, even when sent at once", async () => {
    const id = await offer();
    const roomy = new RateLimiter(1000, 60_000);
    const results = await Promise.allSettled(
      Array.from({ length: MESSAGES_PER_OFFER_CHAT_PER_SENDER + 4 }, (_, i) =>
        sendOfferMessage({ offerId: id, senderId: buyer, body: `m${i}` }, roomy),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(MESSAGES_PER_OFFER_CHAT_PER_SENDER);
    await expect(
      sendOfferMessage({ offerId: id, senderId: seller, body: "one" }, new RateLimiter(0, 60_000)),
    ).rejects.toMatchObject({ code: "rate_limited" });
  });

  const ask = (body: string, who = buyer, about = item) =>
    post("/api/offer-chats", { item_id: about, body }, bearer(who));
  const notices = async (who: string) =>
    (
      await db.query<{ event_type: string; payload: Record<string, string>; read_at: Date | null; to_email: string; subject: string; status: string; wait: number }>(
        `SELECT n.event_type, n.payload, n.read_at, e.to_email, e.subject, e.status,
                EXTRACT(EPOCH FROM e.next_attempt_at - e.created_at)::int / 60 AS wait
           FROM notifications n JOIN email_outbox e ON e.notification_id = n.id
          WHERE n.recipient_id = $1 AND n.event_type LIKE '%.message_received' ORDER BY n.created_at`,
        [who],
      )
    ).rows;

  it("starts with a buyer's question, and a later offer joins the same chat", async () => {
    const asked = await ask("Any marks? Call 912 345 678");
    expect(asked.status).toBe(201);
    expect(asked.body.message.body).toBe("Any marks? Call •••");
    const id = asked.body.chat_id as string;

    for (const [who, role, unread] of [[seller, "seller", 1], [buyer, "buyer", 0]] as const) {
      const { chats } = (await get("/api/offer-chats", who)).body;
      expect(chats).toHaveLength(1);
      expect(chats[0]).toMatchObject({ id, role, unread, latest_offer: null, currency: "EUR", can_send: true });
      // Only the preview: a random id can hold the same digits.
      expect(chats[0].last_message.preview).toBe("Any marks? Call •••");
    }
    expect((await say(id, "None at all.", seller)).status).toBe(201);
    expect((await ask("Thanks!")).body.chat_id).toBe(id);

    const offerId = await offer();
    const whole = (await get(`/api/offer-chats/${offerId}`, buyer)).body;
    expect(whole.chat).toMatchObject({ id, latest_offer: { id: offerId } });
    expect(whole.messages).toHaveLength(3);
    expect((await get("/api/offer-chats", seller)).body.chats).toHaveLength(1);
  });

  it("finds the chat about one item, and only that one", async () => {
    const id = (await ask("hi")).body.chat_id;
    const other = await listing();
    expect((await get(`/api/offer-chats?item_id=${item}`, buyer)).body.chats).toMatchObject([{ id }]);
    expect((await get(`/api/offer-chats?item_id=${other}`, buyer)).body.chats).toEqual([]);
    expect((await get(`/api/offer-chats?item_id=${item}`, stranger)).body.chats).toEqual([]);
    expect((await get("/api/offer-chats?item_id=nope", buyer)).status).toBe(400);
  });

  it("keeps a chat without offers private, and only a buyer can start one", async () => {
    const id = (await ask("hi")).body.chat_id;
    expect((await get(`/api/offer-chats/${id}`, stranger)).status).toBe(404);
    expect((await say(id, "hi", stranger)).status).toBe(404);
    expect((await ask("hi", seller)).status).toBe(409);
    expect((await ask("hi", buyer, crypto.randomUUID())).status).toBe(404);
    const cookie = { cookie: `${SESSION_COOKIE}=${signSession(buyer)}` };
    expect((await post("/api/offer-chats", { item_id: item, body: "hi" }, cookie)).status).toBe(401);
    expect((await ask("   ")).status).toBe(400);
  });

  it("starts no chat about a listing that is gone", async () => {
    await db.query("UPDATE items SET status = 'sold' WHERE id = $1", [item]);
    expect((await ask("hi")).status).toBe(409);
    expect((await get("/api/offer-chats", buyer)).body.chats).toEqual([]);
  });

  it("hands a chat without offers over to the order", async () => {
    const id = (await ask("My number is 912 345 678")).body.chat_id;
    const orderId = (
      await db.query<{ id: string }>(
        `INSERT INTO orders (item_id, buyer_id, seller_id, price_cents, currency, fulfillment)
         VALUES ($1, $2, $3, 10000, 'EUR', 'pickup') RETURNING id`,
        [item, buyer, seller],
      )
    ).rows[0].id;
    expect((await get("/api/offer-chats", buyer)).body.chats[0]).toMatchObject({ order_id: orderId, can_send: false });
    expect((await ask("still here?")).status).toBe(409);
    expect((await say(id, "still here?", seller)).status).toBe(409);
    const before = (await get(`/api/orders/${orderId}/offer-chat`, seller)).body;
    expect(before).toMatchObject({ offers: [], messages: [{ body: "My number is 912 345 678" }] });
  });

  it("bounds the new chats of a day, even when started at once; known chats stay open", async () => {
    const roomy = new RateLimiter(1000, 60_000);
    const items = await Promise.all(Array.from({ length: MAX_NEW_CHATS_PER_BUYER_PER_DAY + 2 }, listing));
    const results = await Promise.allSettled(
      items.map((itemId) => messageSeller({ itemId, buyerId: buyer, body: "hi" }, roomy)),
    );
    const started = items.filter((_, i) => results[i].status === "fulfilled");
    expect(started).toHaveLength(MAX_NEW_CHATS_PER_BUYER_PER_DAY);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "rate_limited" });
    }
    await expect(messageSeller({ itemId: started[0], buyerId: buyer, body: "again" }, roomy)).resolves.toBeDefined();
  });

  it("starts one chat when the first message is sent twice at once", async () => {
    const [a, b] = await Promise.all([ask("one"), ask("two")]);
    expect(a.body.chat_id).toBe(b.body.chat_id);
    const { rows } = await db.query("SELECT chats FROM offer_buyer_quota WHERE buyer_id = $1", [buyer]);
    expect(rows).toEqual([{ chats: 1 }]);
  });

  it("tells the other party once per run of messages, without what was written", async () => {
    const id = (await ask("secret one")).body.chat_id;
    await say(id, "secret two", buyer);
    const [notice, ...rest] = await notices(seller);
    expect(rest).toEqual([]);
    expect(notice).toMatchObject({
      event_type: "seller.message_received",
      payload: { chat_id: id, item_id: item, item_title: `Chat item ${tag}` },
      read_at: null,
      to_email: `${tag}-seller-${n}@example.test`,
      status: "pending",
      wait: MESSAGE_EMAIL_DELAY_MINUTES,
    });
    expect(JSON.stringify(notice)).not.toContain("secret");
    expect(await notices(buyer)).toEqual([]);

    // Opening the chat reads the notice, and the next message is news again.
    await get(`/api/offer-chats/${id}`, seller);
    expect((await notices(seller))[0].read_at).not.toBeNull();
    // Read before the email left, so it never does.
    expect((await notices(seller))[0].status).toBe("skipped");
    await say(id, "three", buyer);
    expect((await notices(seller)).map(({ status }) => status)).toEqual(["skipped", "pending"]);
    // So is one that follows their own answer.
    await say(id, "answer", seller);
    await say(id, "four", buyer);
    expect(await notices(seller)).toHaveLength(3);
    expect(await notices(buyer)).toMatchObject([{ event_type: "buyer.message_received" }]);

    const email = renderOrderEmail(notice.event_type, notice.payload, "https://example.test");
    expect(email.subject).toBe(notice.subject);
    for (const part of [email.text, email.html]) {
      expect(part).toContain(`https://example.test/account/offers/${id}`);
    }
  });

  it.each([[""], ["   "], ["x".repeat(2001)]])("refuses the body %#", async (body) => {
    const id = await offer();
    expect((await say(id, body, buyer)).status).toBe(400);
  });
});
