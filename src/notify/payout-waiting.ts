// Reminders to a seller whose sale is finished and who has not given their
// payout details yet (docs/specs/sell-before-payout.md). One notice per seller,
// for all their waiting money, counted from the sale that has waited longest. In
// the last days before the money goes back to the buyer there is one every day,
// about the sale that runs out of time first.

import { notifyConfig, orderFlowConfig, type OrderFlowConfig } from "../config.js";
import { pool } from "../db.js";
import { firstSalesEnabled, markedForRefundSql, needsDetailsSql, paidAtSql, waitingMoneySql } from "../first-sales.js";
import { planAccountNotification } from "./items.js";
import { renderSellerPayoutWaiting } from "./templates.js";

/** Days after the first finished sale. */
export const REMINDER_DAYS = [0, 3, 7, 14, 30] as const;

/** With this many days left before the refund, the reminder is daily. */
export const LAST_DAYS = 15;

const DAY = 86_400_000;

interface WaitingSale {
  seller_id: string;
  email: string | null;
  order_id: string;
  item_id: string;
  item_title: string;
  currency: string;
  amount_cents: number;
  since: Date;
  paid_at: Date;
}

/** Plans the reminder due now for each seller. After a gap only the latest one
 *  goes out, never several at once. Returns how many were planned. */
export async function planPayoutWaitingReminders(
  cfg: OrderFlowConfig = orderFlowConfig(),
  now: Date = new Date(),
): Promise<number> {
  if (!firstSalesEnabled(cfg)) return 0;
  const { rows } = await pool.query<WaitingSale>(
    `SELECT o.seller_id, s.email, o.id AS order_id, o.item_id, i.title AS item_title, o.currency,
            o.price_cents + o.shipping_price_cents AS amount_cents,
            o.status_changed_at AS since, ${paidAtSql("o")} AS paid_at
       FROM orders o
       JOIN sellers s ON s.id = o.seller_id
       JOIN items i ON i.id = o.item_id
      WHERE ${waitingMoneySql("o")} AND NOT ${markedForRefundSql("o")}
        AND ${needsDetailsSql("s")} AND NOT s.payouts_checking
      ORDER BY o.seller_id, o.status_changed_at, o.id`,
  );
  let planned = 0;
  const sellers = new Set(rows.map((row) => row.seller_id));
  for (const sellerId of sellers) {
    const sales = rows.filter((row) => row.seller_id === sellerId);
    if (await planReminder(sales, cfg.firstSales.refundDays, now)) planned += 1;
  }
  return planned;
}

/** `sales`: the waiting sales of one seller, the longest wait first. */
async function planReminder(sales: WaitingSale[], refundDays: number, now: Date): Promise<boolean> {
  const firstPaid = sales.reduce((first, sale) => (sale.paid_at < first.paid_at ? sale : first));
  const daysSincePaid = Math.floor((now.getTime() - firstPaid.paid_at.getTime()) / DAY);
  const lastDays = daysSincePaid >= refundDays - LAST_DAYS;
  const sale = lastDays ? firstPaid : sales[0];
  const waited = (now.getTime() - sale.since.getTime()) / DAY;
  const step = lastDays ? `day${daysSincePaid}` : (REMINDER_DAYS.filter((day) => day <= waited).at(-1) ?? 0);
  const refundOn = lastDays ? new Date(sale.paid_at.getTime() + refundDays * DAY).toISOString() : undefined;
  const id = await planAccountNotification({
    recipientId: sale.seller_id,
    toEmail: sale.email,
    eventType: "seller.payout_waiting",
    role: "seller",
    subject: renderSellerPayoutWaiting(notifyConfig().publicBaseUrl, refundOn ? { itemTitle: sale.item_title, refundOn } : undefined).subject,
    payload: {
      order_id: sale.order_id,
      item_id: sale.item_id,
      item_title: sale.item_title,
      amount_cents: lastDays ? sale.amount_cents : sales.reduce((sum, one) => sum + one.amount_cents, 0),
      currency: sale.currency,
      sales: lastDays ? 1 : sales.length,
      ...(refundOn ? { refund_on: refundOn } : {}),
    },
    dedupeKey: `payout_waiting:${sale.order_id}:${step}`,
  });
  return Boolean(id);
}
