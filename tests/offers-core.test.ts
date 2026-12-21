// Offers core, PR 1a (spec docs/specs/price-offers.md, THI-4931/THI-4936):
// seller standing-rule settings (Y ≥ X), creation-side rules (min-offer
// floor, floor auto-reject, anti-spam limits), notifications, 72h clock.
// DB-backed: a reachable Postgres is required (same contract as
// tests/orders.test.ts).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import {
  createOffer,
  notifyOfferEvent,
  OfferError,
  saveOfferSettings,
  MAX_OFFERS_PER_BUYER_PER_DAY,
  MAX_OFFERS_PER_LISTING,
  MIN_OFFER_RATIO,
  OFFER_PENDING_HOURS,
} from "../src/offers.js";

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
    "TRUNCATE item_offers, offer_buyer_quota, order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE",
  );
});

afterAll(async () => {
  await client.end();
});

let n = 0;
/** Seeds a seller pair + one active listing; returns the ids. */
async function seedListing(opts?: { priceCents?: number; currency?: string; status?: string }): Promise<{
  sellerId: string;
  buyerId: string;
  itemId: string;
  priceCents: number;
}> {
  n += 1;
  const s = `offer-s${n}`;
  const b = `offer-b${n}`;
  const sellers = await client.query<{ id: string; email: string }>(
    "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1, $2, $3), ($4, $5, $6) RETURNING id, email",
    [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
  );
  const priceCents = opts?.priceCents ?? 10000;
  const item = await client.query<{ id: string }>(
    `INSERT INTO items (seller_id, title, price_cents, currency, status)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [sellers.rows[0].id, `Offer item ${n}`, priceCents, opts?.currency ?? "EUR", opts?.status ?? "active"],
  );
  return {
    sellerId: sellers.rows[0].id,
    buyerId: sellers.rows[1].id,
    itemId: item.rows[0].id,
    priceCents,
  };
}

async function offerRow(id: string): Promise<Record<string, any>> {
  const r = await client.query("SELECT * FROM item_offers WHERE id = $1", [id]);
  return r.rows[0];
}

// ---------------------------------------------------------------------------
// Seller standing-rule settings

describe("saveOfferSettings", () => {
  it("saves a valid pair and both rules can be cleared independently", async () => {
    const { sellerId } = await seedListing();
    await saveOfferSettings(sellerId, { floorCents: 5000, autoAcceptCents: 9000, currency: "EUR" });
    let row = await client.query("SELECT offer_floor_cents, offer_auto_accept_cents, offer_rules_currency FROM sellers WHERE id = $1", [sellerId]);
    expect(row.rows[0]).toEqual({ offer_floor_cents: 5000, offer_auto_accept_cents: 9000, offer_rules_currency: "EUR" });
    await saveOfferSettings(sellerId, { floorCents: 5000, autoAcceptCents: null, currency: "EUR" });
    row = await client.query("SELECT offer_floor_cents, offer_auto_accept_cents FROM sellers WHERE id = $1", [sellerId]);
    expect(row.rows[0]).toEqual({ offer_floor_cents: 5000, offer_auto_accept_cents: null });
  });

  it("rejects Y < X with bad_settings (the save-time validation)", async () => {
    const { sellerId } = await seedListing();
    await expect(
      saveOfferSettings(sellerId, { floorCents: 9000, autoAcceptCents: 8000, currency: "EUR" }),
    ).rejects.toMatchObject({ code: "bad_settings" });
  });

  it("rejects negative/non-integer amounts and malformed currencies", async () => {
    const { sellerId } = await seedListing();
    for (const bad of [-1, 1.5]) {
      await expect(
        saveOfferSettings(sellerId, { floorCents: bad, autoAcceptCents: null, currency: "EUR" }),
      ).rejects.toMatchObject({ code: "bad_settings" });
      await expect(
        saveOfferSettings(sellerId, { floorCents: null, autoAcceptCents: bad, currency: "EUR" }),
      ).rejects.toMatchObject({ code: "bad_settings" });
    }
    await expect(
      saveOfferSettings(sellerId, { floorCents: null, autoAcceptCents: null, currency: "euro" }),
    ).rejects.toMatchObject({ code: "bad_settings" });
  });

  it("DB check backstops Y ≥ X even if the service rule is bypassed", async () => {
    const { sellerId } = await seedListing();
    await saveOfferSettings(sellerId, { floorCents: 9000, autoAcceptCents: null, currency: "EUR" });
    await expect(
      client.query("UPDATE sellers SET offer_auto_accept_cents = 8000 WHERE id = $1", [sellerId]),
    ).rejects.toThrow(/sellers_offer_rules_check/);
  });

  it("rejects thresholds above the Postgres INTEGER ceiling as bad_settings, not a raw DB error", async () => {
    const { sellerId } = await seedListing();
    await expect(
      saveOfferSettings(sellerId, { floorCents: 2_147_483_648, autoAcceptCents: null, currency: "EUR" }),
    ).rejects.toMatchObject({ code: "bad_settings" });
    await expect(
      saveOfferSettings(sellerId, { floorCents: null, autoAcceptCents: 2_147_483_648, currency: "EUR" }),
    ).rejects.toMatchObject({ code: "bad_settings" });
  });
});

// ---------------------------------------------------------------------------
// Creation-side rules

describe("createOffer", () => {
  it("creates a pending offer with a 72h expiry and the currency snapshot", async () => {
    const { itemId, buyerId, priceCents } = await seedListing({ priceCents: 6000 });
    const { offer, autoRejected } = await createOffer({ itemId, buyerId, amountCents: 4000 });
    expect(autoRejected).toBe(false);
    expect(offer.status).toBe("pending");
    expect(offer.currency).toBe("EUR");
    expect(offer.created_by).toBe("buyer");
    const ageHours =
      (new Date(offer.expires_at).getTime() - new Date(offer.created_at).getTime()) / 3600_000;
    expect(ageHours).toBeCloseTo(OFFER_PENDING_HOURS, 3);
    const minCents = Math.floor(priceCents * MIN_OFFER_RATIO);
    expect(4000).toBeGreaterThanOrEqual(minCents);
  });

  it("notifies the seller via the existing channel, deduped per (event, offer)", async () => {
    const { itemId, sellerId, buyerId } = await seedListing();
    const { offer } = await createOffer({ itemId, buyerId, amountCents: 5000 });
    const notif = await client.query(
      "SELECT id, event_type, role, payload FROM notifications WHERE recipient_id = $1 AND event_type = 'seller.offer_received'",
      [sellerId],
    );
    expect(notif.rows).toHaveLength(1);
    expect(notif.rows[0].payload.offer_id).toBe(offer.id);
    const outbox = await client.query(
      "SELECT to_email, subject FROM email_outbox WHERE notification_id = $1",
      [notif.rows[0].id],
    );
    expect(outbox.rows).toHaveLength(1);
    expect(outbox.rows[0].to_email).toMatch(/@t\.dev$/);
    // Replay: re-planning the same event for the same offer is a no-op.
    await notifyOfferEvent({
      recipientId: sellerId, role: "seller", eventType: "seller.offer_received",
      offer, itemTitle: "Offer item x",
    });
    expect(await client.query("SELECT COUNT(*)::int AS n FROM notifications WHERE dedupe_key = $1", [`seller.offer_received:${offer.id}`])).toMatchObject({ rows: [{ n: 1 }] });
  });

  it("enforces the min-offer floor: ≥ 50% of the current listed price", async () => {
    const { itemId, buyerId, priceCents } = await seedListing({ priceCents: 10000 });
    const minCents = Math.floor(priceCents * MIN_OFFER_RATIO); // 5000
    await expect(
      createOffer({ itemId, buyerId, amountCents: minCents - 1 }),
    ).rejects.toMatchObject({ code: "offer_too_low" });
    await expect(createOffer({ itemId, buyerId, amountCents: minCents })).resolves.toBeTruthy();
  });

  it("floor rule auto-rejects below-X offers instantly, even without any agent", async () => {
    const { itemId, sellerId, buyerId } = await seedListing();
    await saveOfferSettings(sellerId, { floorCents: 8000, autoAcceptCents: null, currency: "EUR" });
    const { offer, autoRejected } = await createOffer({ itemId, buyerId, amountCents: 7999 });
    expect(autoRejected).toBe(true);
    const row = await offerRow(offer.id);
    expect(row.status).toBe("rejected");
    expect(row.decided_at).not.toBeNull();
    // Buyer is told why; the seller is NOT spammed for junk they pre-filtered.
    const buyerNote = await client.query(
      "SELECT payload FROM notifications WHERE recipient_id = $1 AND event_type = 'buyer.offer_rejected'",
      [buyerId],
    );
    expect(buyerNote.rows).toHaveLength(1);
    expect(buyerNote.rows[0].payload.reason).toBe("floor");
    // The seller's exact floor is private — the payload names the reason only.
    expect(buyerNote.rows[0].payload.floor_cents).toBeUndefined();
    const sellerNote = await client.query(
      "SELECT COUNT(*)::int AS n FROM notifications WHERE recipient_id = $1 AND event_type = 'seller.offer_received'",
      [sellerId],
    );
    expect(sellerNote.rows[0].n).toBe(0);
  });

  it("floor/auto-accept rules do not apply across currencies", async () => {
    const { itemId, sellerId, buyerId } = await seedListing({ currency: "USD", priceCents: 2000 });
    await saveOfferSettings(sellerId, { floorCents: 8000, autoAcceptCents: null, currency: "EUR" });
    const { offer, autoRejected } = await createOffer({ itemId, buyerId, amountCents: 1000 });
    expect(autoRejected).toBe(false);
    expect((await offerRow(offer.id)).status).toBe("pending");
  });

  it("rejects offers on the seller's own listing and on non-active items", async () => {
    const { itemId, sellerId, buyerId } = await seedListing({ status: "sold" });
    await expect(createOffer({ itemId, buyerId: sellerId, amountCents: 5000 })).rejects.toMatchObject({ code: "own_item" });
    await expect(createOffer({ itemId, buyerId, amountCents: 5000 })).rejects.toMatchObject({ code: "item_unavailable" });
  });

  it("rejects non-integer and negative amounts", async () => {
    const { itemId, buyerId } = await seedListing();
    for (const bad of [-100, 1.5]) {
      await expect(createOffer({ itemId, buyerId, amountCents: bad })).rejects.toMatchObject({ code: "bad_amount" });
    }
  });

  it("rejects amounts above the Postgres INTEGER ceiling as bad_amount, not a raw DB error", async () => {
    const { itemId, buyerId } = await seedListing();
    await expect(
      createOffer({ itemId, buyerId, amountCents: 2_147_483_648 }),
    ).rejects.toMatchObject({ code: "bad_amount" });
  });
});

describe("anti-spam limits", () => {
  it("at most one open offer per buyer per listing (then offer_limit_open)", async () => {
    const { itemId, buyerId } = await seedListing();
    await createOffer({ itemId, buyerId, amountCents: 5000 });
    await expect(
      createOffer({ itemId, buyerId, amountCents: 6000 }),
    ).rejects.toMatchObject({ code: "offer_limit_open" });
  });

  it(`max ${MAX_OFFERS_PER_LISTING} offers per buyer per listing total — counters and rejects included`, async () => {
    const { itemId, sellerId, buyerId } = await seedListing();
    // Every offer below the floor lands rejected (terminal), so the open-offer
    // rule never fires and the total-per-pair cap is what bites.
    await saveOfferSettings(sellerId, { floorCents: 100_000_000, autoAcceptCents: null, currency: "EUR" });
    for (let i = 0; i < MAX_OFFERS_PER_LISTING; i++) {
      const r = await createOffer({ itemId, buyerId, amountCents: 5000 });
      expect(r.autoRejected).toBe(true);
    }
    await expect(
      createOffer({ itemId, buyerId, amountCents: 5000 }),
    ).rejects.toMatchObject({ code: "offer_limit_listing" });
  });

  it(`max ${MAX_OFFERS_PER_BUYER_PER_DAY} offers per buyer per day platform-wide`, async () => {
    const { buyerId } = await seedListing();
    // Ten listings from ten different sellers: the per-pair caps never fire.
    const offers: Array<Promise<unknown>> = [];
    const items: Array<{ itemId: string }> = [];
    for (let i = 0; i < MAX_OFFERS_PER_BUYER_PER_DAY; i++) {
      items.push(await seedListing());
    }
    for (const it of items) offers.push(createOffer({ itemId: it.itemId, buyerId, amountCents: 5000 }));
    await Promise.all(offers); // concurrent on purpose: the quota upsert arbitrates
    await expect(
      createOffer({ itemId: (await seedListing()).itemId, buyerId, amountCents: 5000 }),
    ).rejects.toMatchObject({ code: "offer_limit_daily" });
    const quota = await client.query("SELECT offers FROM offer_buyer_quota WHERE buyer_id = $1", [buyerId]);
    expect(quota.rows[0].offers).toBe(MAX_OFFERS_PER_BUYER_PER_DAY);
  });
  // (No delete-cycle test: offers have no delete path at all — the offer rows
  // are the cap's ground truth and the quota table only records today's spend,
  // same reasoning as buyer_intent_quota THI-380 R2.)

  it("maps a lost 1-open race (23505 from the partial unique index) to offer_limit_open", async () => {
    const { itemId, sellerId, buyerId } = await seedListing();
    // Simulate the racing writer: an uncommitted pending insert that becomes
    // visible only after createOffer's pre-check has run — the INSERT then
    // blocks on item_offers_one_pending_per_pair and loses with 23505.
    const racer = new pg.Client({ connectionString: process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery" });
    await racer.connect();
    try {
      await racer.query("BEGIN");
      await racer.query(
        `INSERT INTO item_offers (item_id, seller_id, buyer_id, created_by, amount_cents, currency, status, expires_at)
         VALUES ($1, $2, $3, 'buyer', 5000, 'EUR', 'pending', now() + interval '72 hours')`,
        [itemId, sellerId, buyerId],
      );
      const timer = setTimeout(() => {
        racer.query("COMMIT").catch(() => undefined).finally(() => racer.end().catch(() => undefined));
      }, 200);
      timer.unref?.();
      await expect(
        createOffer({ itemId, buyerId, amountCents: 6000 }),
      ).rejects.toMatchObject({ code: "offer_limit_open" });
    } finally {
      // createOffer rolled back; the racer either committed or ended above.
      await client.query("SELECT 1"); // sanity: pool still usable
    }
  });
});
