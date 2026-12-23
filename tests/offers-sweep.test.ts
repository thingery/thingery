// Offers deadline sweeps (spec docs/specs/price-offers.md §Time side):
// 72h pending expiry, payment-window fall-through (accepted + cancelled
// order → expired_unpaid), orphan repair. DB-backed: a reachable Postgres
// is required (same contract as tests/offers-core.test.ts).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { runOffersSweeps } from "../src/offers-sweep.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");

let client: pg.Client;

beforeAll(async () => {
  client = new pg.Client({
    connectionString: process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery",
  });
  await client.connect();
  await client.query(readFileSync(schemaPath, "utf8"));
  await client.query(
    "TRUNCATE item_offers, offer_buyer_quota, notifications, email_outbox, order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE",
  );
});

afterAll(async () => {
  await client.end();
});

let n = 0;
async function seedListing(): Promise<{ sellerId: string; buyerId: string; itemId: string }> {
  n += 1;
  const s = `offer-sweep-s${n}`;
  const b = `offer-sweep-b${n}`;
  const sellers = await client.query<{ id: string }>(
    "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3), ($4, $5, $6) RETURNING id",
    [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
  );
  const item = await client.query<{ id: string }>(
    `INSERT INTO items (seller_id, title, price_cents, currency, status)
     VALUES ($1, $2, 10000, 'EUR', 'active') RETURNING id`,
    [sellers.rows[0].id, `Sweep item ${n}`],
  );
  return { sellerId: sellers.rows[0].id, buyerId: sellers.rows[1].id, itemId: item.rows[0].id };
}

interface OfferSeed {
  status?: string;
  hoursAgoExpires?: number; // negative = expires in the future
  withOrder?: { status: string };
  orphan?: boolean;
  decidedHoursAgo?: number;
  updatedAtHoursAgo?: number; // default: 2 for orphans (repair window elapsed), else 0
}

async function seedOffer(pair: { sellerId: string; buyerId: string; itemId: string }, seed: OfferSeed = {}) {
  const expiresAt = seed.hoursAgoExpires === undefined
    ? new Date(Date.now() + 72 * 3_600_000)
    : new Date(Date.now() - seed.hoursAgoExpires * 3_600_000);
  let orderId: string | null = null;
  if (seed.withOrder) {
    const ord = await client.query<{ id: string }>(
      `INSERT INTO orders (item_id, seller_id, buyer_id, status, price_cents, currency, fulfillment,
                           payment_deadline, status_changed_at)
       VALUES ($1, $2, $3, $4, 8000, 'EUR', 'shipping',
               now() - interval '25 hours', now() - interval '25 hours')
       RETURNING id`,
      [pair.itemId, pair.sellerId, pair.buyerId, seed.withOrder.status],
    );
    orderId = ord.rows[0].id;
  }
  const decided = seed.decidedHoursAgo === undefined ? null : seed.decidedHoursAgo;
  const offer = await client.query<{ id: string; status: string; decided_at: Date | null }>(
    `INSERT INTO item_offers (item_id, seller_id, buyer_id, created_by, amount_cents, currency,
                              status, order_id, expires_at, decided_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'buyer', 8000, 'EUR', $4, $5, $6,
             CASE WHEN $7::int IS NULL THEN NULL ELSE now() - ($7::int * interval '1 hour') END,
             now(),
             now() - (CASE WHEN $8::int IS NULL THEN
               CASE WHEN $9::bool THEN 2 ELSE 0 END
             ELSE $8::int END * interval '1 hour'))
     RETURNING id, status, decided_at`,
    [
      pair.itemId, pair.sellerId, pair.buyerId,
      seed.status ?? "pending", seed.orphan ? null : orderId, expiresAt, decided,
      seed.updatedAtHoursAgo ?? null, !!seed.orphan,
    ],
  );
  return offer.rows[0];
}

async function offerById(id: string) {
  const { rows } = await client.query<{ id: string; status: string; decided_at: Date | null }>(
    "SELECT id, status, decided_at FROM item_offers WHERE id = $1",
    [id],
  );
  return rows[0];
}

async function notificationsFor(offerId: string) {
  const { rows } = await client.query<{ event_type: string }>(
    "SELECT event_type FROM notifications WHERE dedupe_key LIKE $1 ORDER BY event_type",
    [`%:${offerId}`],
  );
  return rows.map((r) => r.event_type);
}

describe("offers sweep — rule 1 (72h pending expiry)", () => {
  it("expires due pending offers, stamps decided_at, notifies both parties", async () => {
    const pair = await seedListing();
    const due = await seedOffer(pair, { hoursAgoExpires: 1 });
    const freshPair = await seedListing();
    const fresh = await seedOffer(freshPair, {});

    const report = await runOffersSweeps();
    expect(report["1-offer-expired"]).toMatchObject({ acted: 1, skipped: 0, errored: 0 });

    const expired = await offerById(due.id);
    expect(expired.status).toBe("expired");
    expect(expired.decided_at).not.toBeNull();
    expect(await offerById(fresh.id)).toMatchObject({ status: "pending", decided_at: null });
    expect(await notificationsFor(due.id)).toEqual(["buyer.offer_expired", "seller.offer_expired"]);
    expect(await notificationsFor(fresh.id)).toEqual([]);
  });

  it("is idempotent — replays no-op and never duplicate notifications", async () => {
    const pair = await seedListing();
    const offer = await seedOffer(pair, { hoursAgoExpires: 2 });

    await runOffersSweeps();
    const first = await notificationsFor(offer.id);
    expect(first).toEqual(["buyer.offer_expired", "seller.offer_expired"]);

    const report = await runOffersSweeps();
    // second run: the offer is no longer pending, so rule 1 sees no candidates
    expect(report["1-offer-expired"]?.acted ?? 0).toBe(0);
    expect(await notificationsFor(offer.id)).toEqual(first);
    expect((await offerById(offer.id)).status).toBe("expired");
  });
});

describe("offers sweep — rule 2 (payment-window fall-through)", () => {
  it("flips accepted offers with a cancelled (unpaid) order to expired_unpaid + notifies", async () => {
    const pair = await seedListing();
    const timedOut = await seedOffer(pair, { status: "accepted", withOrder: { status: "cancelled" }, decidedHoursAgo: 25 });
    const liveOrder = await seedOffer(pair, { status: "accepted", withOrder: { status: "pending" }, decidedHoursAgo: 1, hoursAgoExpires: -1 });

    const report = await runOffersSweeps();
    expect(report["2-payment-timeout"]).toMatchObject({ acted: 1 });

    expect((await offerById(timedOut.id)).status).toBe("expired_unpaid");
    expect(await notificationsFor(timedOut.id)).toEqual(["buyer.offer_payment_timeout", "seller.offer_payment_timeout"]);
    // order still inside its payment window → offer untouched
    expect((await offerById(liveOrder.id)).status).toBe("accepted");
    expect(await notificationsFor(liveOrder.id)).toEqual([]);
  });
});

describe("offers sweep — rule 3 (orphan repair)", () => {
  it("reverts old accepted orphans to pending; stale ones expire in the same run", async () => {
    const pair = await seedListing();
    const stale = await seedOffer(pair, { status: "accepted", orphan: true, decidedHoursAgo: 3, hoursAgoExpires: 1 });

    const report = await runOffersSweeps();
    expect(report["3-orphan-repair"]).toMatchObject({ acted: 1 });
    // repaired to pending, then rule 1 catches the stale expires_at
    expect((await offerById(stale.id)).status).toBe("expired");
    expect(await notificationsFor(stale.id)).toEqual(["buyer.offer_expired", "seller.offer_expired"]);
  });

  it("skips fresh orphans and orphans blocked by a newer pending sibling", async () => {
    const pairA = await seedListing();
    const fresh = await seedOffer(pairA, { status: "accepted", orphan: true, decidedHoursAgo: 0, hoursAgoExpires: -10, updatedAtHoursAgo: 0 });

    const pairB = await seedListing();
    const blocked = await seedOffer(pairB, { status: "accepted", orphan: true, decidedHoursAgo: 3, hoursAgoExpires: -10 });
    await seedOffer(pairB, { status: "pending", hoursAgoExpires: -10 }); // sibling holds the one-pending slot

    await runOffersSweeps();
    expect((await offerById(fresh.id)).status).toBe("accepted"); // younger than 1h
    expect((await offerById(blocked.id)).status).toBe("accepted"); // sibling collision — left alone
  });
});
