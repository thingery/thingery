// Selling before payout setup (spec docs/specs/sell-before-payout.md).
//
// A seller who told us their country may make a few card sales before giving
// their bank and identity details. The buyer pays the platform as always; the
// money of a finished sale waits on the platform until the seller can be paid.
//
// One rule, two shapes: `cardReadySql` for the queries that already join the
// seller, `firstSalesState` for one seller. Both read the same limits and the
// same conditions. With the flag off, `cardReadySql` is exactly the onboarded
// check and nothing here changes what any surface answers.

import { orderFlowConfig, type OrderFlowConfig } from "./config.js";
import { pool } from "./db.js";

type Queryable = Pick<typeof pool, "query">;
type FirstSalesConfig = Pick<OrderFlowConfig, "cardOnlyMode" | "firstSales">;

/** Sales that use up the limit. One that was cancelled or refunded does not, unless the money went
 *  back because the seller never gave their details: else they could sell on without ever doing it. */
const countsTowardsLimitSql = (order: string) =>
  `(${order}.status NOT IN ('cancelled','refunded') OR ${markedForRefundSql(order)})`;

/** The feature belongs to card-only deployments: elsewhere a seller without
 *  payout setup already sells off-platform. */
export function firstSalesEnabled(cfg: FirstSalesConfig = orderFlowConfig()): boolean {
  return cfg.cardOnlyMode && cfg.firstSales.enabled;
}

const onboardedSql = (seller: string) =>
  `(${seller}.stripe_account_id IS NOT NULL AND ${seller}.stripe_onboarded_at IS NOT NULL)`;

/** The seller still has to give their details, and can. */
export const needsDetailsSql = (seller: string) =>
  `(NOT ${onboardedSql(seller)} AND ${seller}.payouts_blocked_at IS NULL)`;

/** Where the seller lives: what they told us, else their saved address. The
 *  same order decides the country of their payout account (src/stripe.ts). */
export const statedCountrySql = (seller: string) =>
  `COALESCE(${seller}.selling_country,
    (SELECT a.country FROM account_addresses a WHERE a.account_id = ${seller}.id
      ORDER BY a.is_default DESC, a.last_used_at DESC NULLS LAST, a.created_at DESC LIMIT 1))`;

/** Who may sell before payout setup, limits aside. */
const mayStartSellingSql = (seller: string) =>
  `(${statedCountrySql(seller)} IS NOT NULL
    AND ${seller}.email_verified_at IS NOT NULL
    AND ${seller}.payouts_blocked_at IS NULL
    AND NOT ${seller}.payout_takeover_block)`;

/** SQL boolean: a card can be charged for this seller at this price. Arguments
 *  are SQL expressions written in this codebase (aliases, columns), never input. */
export function cardReadySql(
  seller: string,
  sale: { priceCents: string; currency: string },
  cfg: FirstSalesConfig = orderFlowConfig(),
): string {
  if (!firstSalesEnabled(cfg)) return onboardedSql(seller);
  const { maxSales, maxCents } = cfg.firstSales;
  return `(${onboardedSql(seller)} OR (
    ${mayStartSellingSql(seller)}
    AND ${sale.currency} = 'EUR'
    AND (SELECT count(*) < ${maxSales} AND COALESCE(sum(fs.price_cents), 0) + ${sale.priceCents} <= ${maxCents}
           FROM orders fs
          WHERE fs.seller_id = ${seller}.id AND fs.payment_mode = 'stripe'
            AND ${countsTowardsLimitSql("fs")})))`;
}

/** The sale a listing query asks about: the listed price of alias `i`. */
export const ITEM_SALE = { priceCents: "i.price_cents", currency: "i.currency" };

/** SQL for the country the gate checks: Stripe's answer first, else what the seller told us. */
export function sellerCountrySql(seller: string, cfg: FirstSalesConfig = orderFlowConfig()): string {
  return firstSalesEnabled(cfg)
    ? `COALESCE(${seller}.stripe_account_country, ${statedCountrySql(seller)})`
    : `${seller}.stripe_account_country`;
}

/** Two buyers paying at once must not both take the last allowed sale: the
 *  count and the insert happen under one lock per seller. Released with the
 *  transaction. A seller who can be paid has no limit, so takes no lock. */
export async function lockFirstSales(sellerId: string, db: Queryable): Promise<void> {
  if (!firstSalesEnabled()) return;
  await db.query(
    `SELECT pg_advisory_xact_lock(hashtext('first_sales:' || s.id::text))
       FROM sellers s WHERE s.id = $1 AND NOT ${onboardedSql("s")}`,
    [sellerId],
  );
}

/** Money of a finished sale has nowhere to go yet: normal here, not a failure. */
export async function waitsForSellerDetails(sellerId: string, db: Queryable = pool): Promise<boolean> {
  if (!firstSalesEnabled()) return false;
  const { rows } = await db.query<{ waits: boolean }>(
    `SELECT NOT ${onboardedSql("s")} AS waits FROM sellers s WHERE s.id = $1`,
    [sellerId],
  );
  return rows[0]?.waits === true;
}

/** When the buyer paid. The payment provider's limit for holding money counts
 *  from here. The order's own date is a few hours earlier at most. */
export const paidAtSql = (order: string) =>
  `COALESCE((SELECT min(paid.created_at) FROM order_events paid
      WHERE paid.order_id = ${order}.id AND paid.event_type = 'transition'
        AND paid.from_status = 'pending' AND paid.to_status = 'sold'), ${order}.created_at)`;

/** Money of a finished sale that nobody has received yet. */
export const waitingMoneySql = (order: string) =>
  `(${order}.status = 'payout_pending' AND ${order}.payment_mode = 'stripe'
    AND ${order}.transfer_id IS NULL AND ${order}.refund_id IS NULL)`;

/** The sale was marked to go back to the buyer: it must never be paid out,
 *  even if the seller's details arrive a moment later. */
export const markedForRefundSql = (order: string) =>
  `EXISTS (SELECT 1 FROM order_events mark WHERE mark.dedupe_key = 'missing_details_refund:' || ${order}.id)`;

/** With this many days left before the refund, the seller is reminded daily and sees the date. */
export const LAST_DAYS = 15;

/** Marks the sales whose seller ran out of time. The mark is written before
 *  any money moves, and it is what stops a payout of the same sale. */
export async function markOverdueForRefund(now: Date, cfg: OrderFlowConfig, db: Queryable = pool): Promise<void> {
  await db.query(
    `INSERT INTO order_events (order_id, event_type, actor_type, reason, dedupe_key)
     SELECT o.id, 'missing_details_refund', 'system', 'the seller did not give their payout details in time',
            'missing_details_refund:' || o.id
       FROM orders o JOIN sellers s ON s.id = o.seller_id
      WHERE ${waitingMoneySql("o")} AND ${needsDetailsSql("s")} AND NOT s.payouts_checking
        AND ${paidAtSql("o")} <= $1::timestamptz - make_interval(days => $2)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [now, cfg.firstSales.refundDays],
  );
}

export interface FirstSalesState {
  /** Where the seller lives, or null when we still have to ask. */
  country: string | null;
  /** Stripe turned payouts off or rejected the account: no more sales for now. */
  blocked: boolean;
  /** Stripe has the details and is checking them. */
  checking: boolean;
  /** Sales made so far, and what is left of the limits. */
  sales: number;
  sales_left: number;
  cents_left: number;
  /** Finished sales whose money waits for the seller's details. */
  waiting_sales: number;
  waiting_cents: number;
  /** In the last days: the sale that runs out of time first, and when it goes back to the buyer. */
  next_refund: { on: string; amount_cents: number } | null;
}

/** What the seller sees about their sales before payout setup. Null once they
 *  can be paid, and on deployments without the feature. */
export async function firstSalesState(sellerId: string): Promise<FirstSalesState | null> {
  const cfg = orderFlowConfig();
  if (!firstSalesEnabled(cfg)) return null;
  const { rows } = await pool.query<{
    onboarded: boolean;
    country: string | null;
    blocked: boolean;
    checking: boolean;
    sales: number;
    sold_cents: number;
    waiting_sales: number;
    waiting_cents: number;
    refund_on: Date | null;
    refund_cents: number | null;
  }>(
    `SELECT ${onboardedSql("s")} AS onboarded,
            ${sellerCountrySql("s", cfg)} AS country,
            s.payouts_blocked_at IS NOT NULL AS blocked,
            s.payouts_checking AS checking,
            t.sales, t.sold_cents, t.waiting_sales, t.waiting_cents,
            r.refund_on, r.refund_cents
       FROM sellers s
       CROSS JOIN LATERAL (
              SELECT count(*) FILTER (WHERE ${countsTowardsLimitSql("o")})::int AS sales,
                     COALESCE(sum(o.price_cents) FILTER (WHERE ${countsTowardsLimitSql("o")}), 0)::int AS sold_cents,
                     count(*) FILTER (WHERE o.status = 'payout_pending' AND o.transfer_id IS NULL)::int AS waiting_sales,
                     COALESCE(sum(o.price_cents + o.shipping_price_cents)
                       FILTER (WHERE o.status = 'payout_pending' AND o.transfer_id IS NULL), 0)::int AS waiting_cents
                FROM orders o
               WHERE o.seller_id = s.id AND o.payment_mode = 'stripe') t
       LEFT JOIN LATERAL (
              SELECT ${paidAtSql("o")} + make_interval(days => $2) AS refund_on,
                     o.price_cents + o.shipping_price_cents AS refund_cents
                FROM orders o
               WHERE o.seller_id = s.id AND ${waitingMoneySql("o")} AND NOT ${markedForRefundSql("o")}
                 AND ${needsDetailsSql("s")} AND NOT s.payouts_checking
                 AND ${paidAtSql("o")} <= now() - make_interval(days => $2 - $3)
               ORDER BY 1 LIMIT 1) r ON true
      WHERE s.id = $1`,
    [sellerId, cfg.firstSales.refundDays, LAST_DAYS],
  );
  const row = rows[0];
  if (!row || row.onboarded) return null;
  return {
    country: row.country,
    blocked: row.blocked,
    checking: row.checking,
    sales: row.sales,
    sales_left: Math.max(0, cfg.firstSales.maxSales - row.sales),
    cents_left: Math.max(0, cfg.firstSales.maxCents - row.sold_cents),
    waiting_sales: row.waiting_sales,
    waiting_cents: row.waiting_cents,
    next_refund:
      row.refund_on && row.refund_cents !== null
        ? { on: row.refund_on.toISOString(), amount_cents: row.refund_cents }
        : null,
  };
}
