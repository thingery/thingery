// Push devices and their queue against Postgres: who may turn a device on, what is queued, and
// what each answer from the push service does. Skips without a database.

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import express from "express";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { regenerateApiKey, SESSION_COOKIE, signSession } from "../src/auth.js";
import { planAccountNotification } from "../src/notify/items.js";
import { MAX_DEVICES_PER_ACCOUNT, runPushDelivery, savePushSubscription } from "../src/notify/push.js";
import type { PushMessage } from "../src/notify/push-messages.js";
import type { PushResult, PushTarget } from "../src/notify/web-push.js";
import { mountApiRoutes } from "../src/routes.js";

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

// Any 32 bytes work here; a leading 1 keeps them inside the curve's range.
const signingKey = Buffer.concat([Buffer.from([1]), crypto.randomBytes(31)]).toString("base64url");

function device(): PushTarget {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
    p256dh: ecdh.getPublicKey("base64url"),
    auth: crypto.randomBytes(16).toString("base64url"),
  };
}

describe.skipIf(!available)("push notifications", () => {
  let db: pg.Client;
  let server: Server;
  let base: string;
  let marta: string;
  let ana: string;
  let itemId: string;
  let sent: Array<{ endpoint: string; message: PushMessage }>;

  const answering = (result: PushResult) => async (target: PushTarget, message: object) => {
    sent.push({ endpoint: target.endpoint, message: message as PushMessage });
    return result;
  };
  const queued = async () => Number((await db.query("SELECT count(*) AS n FROM push_outbox")).rows[0].n);
  const devicesOf = async (accountId: string) =>
    (await db.query("SELECT endpoint FROM push_subscriptions WHERE account_id = $1", [accountId])).rows.map(
      (row) => row.endpoint as string,
    );
  const request = (method: string, accountId: string | null, body: object) =>
    fetch(`${base}/api/push/devices`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(accountId ? { cookie: `${SESSION_COOKIE}=${signSession(accountId)}` } : {}),
      },
      body: JSON.stringify(body),
    });

  /** Ana, a buyer, wrote to Marta about her item. */
  async function messageFromAna(): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO offer_messages (item_id, buyer_id, sender_id, sender_role, body)
       VALUES ($1, $2, $2, 'buyer', 'call me on 600 000 000') RETURNING id`,
      [itemId, ana],
    );
    const id = await planAccountNotification({
      recipientId: marta,
      toEmail: null,
      eventType: "seller.message_received",
      role: "seller",
      subject: "New message",
      dedupeKey: `seller.message_received:${rows[0].id}`,
      payload: { chat_id: rows[0].id, item_id: itemId, item_title: "Adidas NMD" },
    });
    return id!;
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));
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

  beforeEach(async () => {
    vi.stubEnv("WEB_PUSH_PRIVATE_KEY", signingKey);
    sent = [];
    await db.query("DELETE FROM push_subscriptions");
    const account = async (name: string) =>
      (
        await db.query<{ id: string }>(
          "INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', $2) RETURNING id",
          [`push-${crypto.randomUUID()}@example.test`, name],
        )
      ).rows[0].id;
    marta = await account("Marta");
    ana = await account("Ana");
    itemId = (
      await db.query<{ id: string }>(
        `INSERT INTO items (seller_id, title, price_cents, currency, status, shipping_tier)
         VALUES ($1, 'Adidas NMD', 3200, 'EUR', 'active', 'local') RETURNING id`,
        [marta],
      )
    ).rows[0].id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    server?.close();
    await db?.end().catch(() => {});
  });

  it("offers the key only while the feature is on, and then accepts devices", async () => {
    const key = async () => (await (await fetch(`${base}/api/push`)).json()) as { public_key: string | null };
    expect((await key()).public_key).toMatch(/^B[\w-]{86}$/);
    vi.stubEnv("WEB_PUSH_PRIVATE_KEY", "");
    expect((await key()).public_key).toBeNull();
    expect((await request("POST", marta, device())).status).toBe(503);
  });

  it("needs a session, and a real push service", async () => {
    expect((await request("POST", null, device())).status).toBe(401);
    expect((await request("DELETE", null, device())).status).toBe(401);
    expect((await request("POST", marta, { ...device(), endpoint: "https://localhost/x" })).status).toBe(400);
    expect((await request("POST", marta, { ...device(), locale: "xx" })).status).toBe(400);
    expect(await devicesOf(marta)).toEqual([]);
  });

  it("turns a device on and off, but nobody turns off another account's", async () => {
    const phone = device();
    expect((await request("POST", marta, phone)).status).toBe(201);
    expect((await request("POST", marta, phone)).status).toBe(201);
    expect(await devicesOf(marta)).toEqual([phone.endpoint]);
    expect((await request("DELETE", ana, phone)).status).toBe(200);
    expect(await devicesOf(marta)).toEqual([phone.endpoint]);
    expect((await request("DELETE", marta, phone)).status).toBe(200);
    expect(await devicesOf(marta)).toEqual([]);
  });

  it("moves a shared device to whoever turns it on last, without the other's pending news", async () => {
    const shared = device();
    await savePushSubscription(marta, shared, "en");
    await messageFromAna();
    await savePushSubscription(ana, shared, "en");
    expect(await devicesOf(marta)).toEqual([]);
    expect(await devicesOf(ana)).toEqual([shared.endpoint]);
    expect(await queued()).toBe(0);
  });

  it("keeps the most recent devices", async () => {
    const first = device();
    await savePushSubscription(marta, first, "en");
    for (let i = 0; i < MAX_DEVICES_PER_ACCOUNT; i++) await savePushSubscription(marta, device(), "en");
    const kept = await devicesOf(marta);
    expect(kept).toHaveLength(MAX_DEVICES_PER_ACCOUNT);
    expect(kept).not.toContain(first.endpoint);
  });

  it("tells every device who wrote and about what, never the message", async () => {
    await savePushSubscription(marta, device(), "en");
    await savePushSubscription(marta, device(), "it");
    await messageFromAna();
    expect(await runPushDelivery(answering("sent"))).toMatchObject({ sent: 2 });
    expect(sent.map(({ message }) => message.title).sort()).toEqual(["Ana ti ha scritto", "Ana wrote to you"]);
    expect(sent[0].message.body).toBe("Adidas NMD");
    // The whole number: random ids can hold "600".
    expect(JSON.stringify(sent)).not.toMatch(/call me|600 000/);
    expect(await queued()).toBe(0);
    await runPushDelivery(answering("sent"));
    expect(sent).toHaveLength(2);
  });

  it("names nobody by their email address", async () => {
    await db.query("UPDATE sellers SET display_name = split_part(email, '@', 1) WHERE id = $1", [ana]);
    await savePushSubscription(marta, device(), "en");
    await messageFromAna();
    await runPushDelivery(answering("sent"));
    expect(sent[0].message.title).toBe("Thingery seller wrote to you");
  });

  it("stays quiet about what was read first, or is old", async () => {
    await savePushSubscription(marta, device(), "en");
    const read = await messageFromAna();
    const old = await messageFromAna();
    await db.query("UPDATE notifications SET read_at = now() WHERE id = $1", [read]);
    await db.query("UPDATE notifications SET created_at = now() - interval '7 hours' WHERE id = $1", [old]);
    expect(await runPushDelivery(answering("sent"))).toMatchObject({ sent: 0, dropped: 2 });
    expect(await queued()).toBe(0);
  });

  it("goes mute when every session is signed out, also for what was waiting", async () => {
    await savePushSubscription(marta, device(), "en");
    await messageFromAna();
    await regenerateApiKey(marta);
    await messageFromAna();
    expect(await queued()).toBe(1);
    expect(await runPushDelivery(answering("sent"))).toMatchObject({ sent: 0, dropped: 1 });
  });

  it("forgets a device its browser dropped", async () => {
    await savePushSubscription(marta, device(), "en");
    await messageFromAna();
    await runPushDelivery(answering("gone"));
    expect(await devicesOf(marta)).toEqual([]);
    expect(await queued()).toBe(0);
  });

  it("tries again later when the service is down, and gives up in the end", async () => {
    await savePushSubscription(marta, device(), "en");
    await messageFromAna();
    await runPushDelivery(answering("retry"));
    expect(await queued()).toBe(1);
    await runPushDelivery(answering("retry"));
    expect(sent).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      await db.query("UPDATE push_outbox SET next_attempt_at = now()");
      await runPushDelivery(answering("retry"));
    }
    expect(sent).toHaveLength(5);
    expect(await queued()).toBe(0);
  });

  it("does not send twice when two sweeps run at once", async () => {
    await savePushSubscription(marta, device(), "en");
    await messageFromAna();
    await Promise.all([runPushDelivery(answering("sent")), runPushDelivery(answering("sent"))]);
    expect(sent).toHaveLength(1);
  });
});
