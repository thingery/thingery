// Reminders to a seller whose sale is finished and who has not given their
// payout details yet (docs/specs/sell-before-payout.md). One notice per seller,
// for all their waiting money, counted from the sale that has waited longest.

import { notifyConfig, orderFlowConfig, type OrderFlowConfig } from "../config.js";
import { pool } from "../db.js";
import { firstSalesEnabled, needsDetailsSql } from "../first-sales.js";
import { planAccountNotification } from "./items.js";
import { renderSellerPayoutWaiting } from "./templates.js";

/** Days after the first finished sale. */
export const REMINDER_DAYS = [0, 3, 7, 14, 30] as const;

/** Plans the reminder due now for each seller. After a gap only the latest one
 *  goes out, never several at once. Returns how many were planned. */
export async function planPayoutWaitingReminders(
  cfg: OrderFlowConfig = orderFlowConfig(),
  now: Date = new Date(),
): Promise<number> {
  if (!firstSalesEnabled(cfg)) return 0;
  const { rows } = await pool.query<{
    seller_id: string;
    email: string | null;
    order_id: string;
    item_id: string;
    item_title: string;
    currency: string;
    since: Date;
    sales: number;
    amount_cents: number;
  }>(
    `SELECT DISTINCT ON (o.seller_id)
            o.seller_id, s.email, o.id AS order_id, o.item_id, i.title AS item_title, o.currency,
            o.status_changed_at AS since,
            count(*) OVER seller::int AS sales,
            sum(o.price_cents + o.shipping_price_cents) OVER seller::int AS amount_cents
       FROM orders o
       JOIN sellers s ON s.id = o.seller_id
       JOIN items i ON i.id = o.item_id
      WHERE o.status = 'payout_pending' AND o.payment_mode = 'stripe'
        AND o.transfer_id IS NULL AND o.refund_id IS NULL
        AND ${needsDetailsSql("s")} AND NOT s.payouts_checking
     WINDOW seller AS (PARTITION BY o.seller_id)
      ORDER BY o.seller_id, o.status_changed_at, o.id`,
  );
  const { publicBaseUrl } = notifyConfig();
  let planned = 0;
  for (const row of rows) {
    const days = (now.getTime() - row.since.getTime()) / 86_400_000;
    const step = REMINDER_DAYS.filter((day) => day <= days).at(-1) ?? 0;
    const id = await planAccountNotification({
      recipientId: row.seller_id,
      toEmail: row.email,
      eventType: "seller.payout_waiting",
      role: "seller",
      subject: renderSellerPayoutWaiting(publicBaseUrl).subject,
      payload: {
        order_id: row.order_id,
        item_id: row.item_id,
        item_title: row.item_title,
        amount_cents: row.amount_cents,
        currency: row.currency,
        sales: row.sales,
      },
      dedupeKey: `payout_waiting:${row.order_id}:${step}`,
    });
    if (id) planned += 1;
  }
  return planned;
}
