// THI-3837: listItemReviews — the item-scoped public read feeding the item
// page's Product JSON-LD (src/web-pages.ts). Covers the data-side arms of the
// issue's test plan: (c) the published-status filter (hidden moderation rows
// are invisible), the aggregate math (average/count over published only, one
// decimal) and the read-time F1 + THI-3462 first-name mask (public payloads
// never carry an email-derived or contact-bearing name). DB-backed,
// skip-guarded without Postgres, harness as tests/order-reviews-read.test.ts.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listItemReviews, MASKED_BUYER_FIRST_NAME } from "../src/reviews.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

describe.skipIf(!available)("item reviews JSON-LD read (THI-3837, src/reviews.ts listItemReviews)", () => {
  let db: pg.Client;
  const runTag = crypto.randomBytes(4).toString("hex");
  const createdSellerIds: string[] = [];
  const createdOrderIds: string[] = [];
  let sellerId = "";

  async function mkSeller(name: string, email?: string): Promise<string> {
    const r = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', $2) RETURNING id`,
      [email ?? `thi3837-${runTag}-${crypto.randomUUID().slice(0, 8)}@example.test`, name],
    );
    createdSellerIds.push(r.rows[0].id);
    return r.rows[0].id;
  }

  /** Seeds one review (any status) on a fresh completed order. */
  async function seedReview(opts: {
    itemId: string;
    buyer: string;
    rating: number;
    createdAt: Date;
    text?: string | null;
    status?: "published" | "hidden";
    firstName?: string;
  }): Promise<string> {
    const order = await db.query<{ id: string }>(
      `INSERT INTO orders (item_id, seller_id, buyer_id, price_cents, shipping_price_cents, currency, fulfillment, payment_mode, status)
       VALUES ($1, $2, $3, 100, 0, 'EUR', 'pickup', 'off_platform', 'completed') RETURNING id`,
      [opts.itemId, sellerId, opts.buyer],
    );
    createdOrderIds.push(order.rows[0].id);
    const r = await db.query<{ id: string }>(
      `INSERT INTO order_reviews (order_id, seller_id, buyer_id, item_id, rating, text, status, buyer_first_name, item_title, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Film camera', $9) RETURNING id`,
      [
        order.rows[0].id,
        sellerId,
        opts.buyer,
        opts.itemId,
        opts.rating,
        opts.text ?? null,
        opts.status ?? "published",
        opts.firstName ?? "Luca",
        opts.createdAt,
      ],
    );
    return r.rows[0].id;
  }

  async function mkItem(): Promise<string> {
    const r = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, category) VALUES ($1, 'Film camera', 100, 'other') RETURNING id`,
      [sellerId],
    );
    return r.rows[0].id;
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));
    sellerId = await mkSeller("Marta Seller");
  });

  afterAll(async () => {
    // Cleanup in FK order: reviews → orders → items → sellers.
    if (createdOrderIds.length > 0) {
      await db.query(`DELETE FROM order_reviews WHERE order_id = ANY($1)`, [createdOrderIds]);
      await db.query(`DELETE FROM orders WHERE id = ANY($1)`, [createdOrderIds]);
    }
    await db.query(`DELETE FROM items WHERE seller_id = ANY($1)`, [createdSellerIds]);
    await db.query(`DELETE FROM sellers WHERE id = ANY($1)`, [createdSellerIds]);
    await db.end();
  });

  it("published filter + aggregate math: hidden rows invisible to list, count and average", async () => {
    const itemId = await mkItem();
    const buyerA = await mkSeller("Anna Alpha");
    const buyerB = await mkSeller("Bruno Beta");
    const t0 = new Date("2026-11-01T12:00:00Z");
    const hidden = await seedReview({ itemId, buyer: buyerA, rating: 1, createdAt: t0, status: "hidden", text: "moderated away" });
    const old = await seedReview({ itemId, buyer: buyerA, rating: 5, createdAt: new Date(t0.getTime() + 60_000) });
    const newest = await seedReview({ itemId, buyer: buyerB, rating: 4, createdAt: new Date(t0.getTime() + 120_000) });

    const result = await listItemReviews(itemId);
    expect(result.count).toBe(2); // hidden excluded from the aggregate denominator
    expect(result.average).toBe(4.5); // (5+4)/2 — the rating-1 hidden row never counts
    expect(result.reviews.map((r) => r.id)).toEqual([newest, old]); // newest first
    expect(result.reviews.some((r) => r.id === hidden)).toBe(false);
    expect(JSON.stringify(result)).not.toContain("moderated away");
    for (const review of result.reviews) {
      expect(review.item_title).toBe("Film camera");
      expect(review.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });

  it("read-time F1 + THI-3462 mask: email-derived first names never reach the public payload", async () => {
    const itemId = await mkItem();
    // Signup defaults display_name to the email local-part, so legacy rows can
    // carry a handle as the stored snapshot — mask input via the buyer's email.
    const handleBuyer = await mkSeller("Handle Buyer", `thi3837-sneaky-${runTag}@example.test`);
    const normalBuyer = await mkSeller("Normal Buyer");

    const t0 = new Date("2026-11-05T12:00:00Z");
    await seedReview({ itemId, buyer: handleBuyer, rating: 3, createdAt: t0, firstName: `thi3837-sneaky-${runTag}` });
    await seedReview({ itemId, buyer: normalBuyer, rating: 5, createdAt: new Date(t0.getTime() + 60_000), firstName: "Luca" });

    const result = await listItemReviews(itemId);
    expect(result.reviews).toHaveLength(2);
    expect(result.reviews.find((r) => r.rating === 3)!.first_name).toBe(MASKED_BUYER_FIRST_NAME);
    expect(result.reviews.find((r) => r.rating === 5)!.first_name).toBe("Luca");
    expect(JSON.stringify(result)).not.toContain(`thi3837-sneaky-${runTag}`);
  });

  it("malformed id and unknown id return the empty shape (fail-open for the item page)", async () => {
    expect(await listItemReviews("not-a-uuid")).toEqual({ average: null, count: 0, reviews: [] });
    expect(await listItemReviews(crypto.randomUUID())).toEqual({ average: null, count: 0, reviews: [] });
  });
});
