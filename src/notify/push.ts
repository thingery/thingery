// Push notifications (docs/specs/push-notifications.md): each device that turned them on is a row
// in push_subscriptions, and each notification still to be sent to one is a row in push_outbox.
// Rows are queued in the transaction that plans the notification and removed once settled. The
// feature is off, and nothing can subscribe, until WEB_PUSH_PRIVATE_KEY is set.

import type { PoolClient } from "pg";
import { webPushConfig } from "../config.js";
import { pool } from "../db.js";
import { partyDisplayName } from "../display-names.js";
import { captureServerException } from "../posthog-events.js";
import { pushesEvent, pushMessage, type PushLocale } from "./push-messages.js";
import { sendWebPush, type PushResult, type PushTarget, type WebPushKeys } from "./web-push.js";

/** A person's phones and computers. The device unused the longest makes room for a new one. */
export const MAX_DEVICES_PER_ACCOUNT = 10;

/**
 * Turns this device on for the account. The browser has one subscription, so a device where someone
 * else was signed in before moves to the new account. It lasts as long as the account's sessions:
 * whatever signs out every session (a new API key, a password reset) silences its devices too.
 */
export async function savePushSubscription(
  accountId: string,
  target: PushTarget,
  locale: PushLocale,
): Promise<void> {
  await pool.query(
    `INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth, locale, session_epoch)
     SELECT id, $2, $3, $4, $5, session_epoch FROM sellers WHERE id = $1
     ON CONFLICT (endpoint) DO UPDATE
       SET account_id = EXCLUDED.account_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
           locale = EXCLUDED.locale, session_epoch = EXCLUDED.session_epoch, confirmed_at = now()`,
    [accountId, target.endpoint, target.p256dh, target.auth, locale],
  );
  // What was queued for the device's previous account must not reach the new one.
  await pool.query(
    `DELETE FROM push_outbox o USING push_subscriptions s, notifications n
      WHERE s.endpoint = $1 AND o.subscription_id = s.id AND n.id = o.notification_id
        AND n.recipient_id <> s.account_id`,
    [target.endpoint],
  );
  await pool.query(
    `DELETE FROM push_subscriptions WHERE id IN (
       SELECT id FROM push_subscriptions WHERE account_id = $1
        ORDER BY confirmed_at DESC, id OFFSET $2)`,
    [accountId, MAX_DEVICES_PER_ACCOUNT],
  );
}

export async function deletePushSubscription(accountId: string, endpoint: string): Promise<void> {
  await pool.query("DELETE FROM push_subscriptions WHERE account_id = $1 AND endpoint = $2", [
    accountId,
    endpoint,
  ]);
}

/** Queues a planned notification for each of the recipient's devices, on the caller's transaction. */
export async function queuePush(
  db: PoolClient,
  notificationId: string,
  plan: { recipientId: string; eventType: string; payload: Record<string, unknown> },
): Promise<void> {
  if (!pushesEvent(plan.eventType, plan.payload)) return;
  await db.query(
    `INSERT INTO push_outbox (notification_id, subscription_id)
     SELECT $1, s.id FROM push_subscriptions s JOIN sellers a ON a.id = s.account_id
      WHERE s.account_id = $2 AND s.session_epoch = a.session_epoch
     ON CONFLICT DO NOTHING`,
    [notificationId, plan.recipientId],
  );
}

const BATCH = 50;
const MAX_ATTEMPTS = 5;
/** Longer than one request can take, so no other sweep picks the row up meanwhile. */
const RETRY_AFTER_MINUTES = 1;
/** News this old is left to the email and the site: a late burst helps nobody. */
const MAX_AGE_HOURS = 6;

interface DueRow {
  notification_id: string;
  subscription_id: string;
  attempts: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  locale: PushLocale;
  /** Still worth sending: unread, recent, and the device's session was not signed out. */
  wanted: boolean;
  event_type: string;
  order_id: string | null;
  payload: Record<string, unknown>;
  counterpart_name: string | null;
  counterpart_email: string | null;
}

export type PushReport = Record<PushResult | "dropped", number>;

type Send = (target: PushTarget, message: object) => Promise<PushResult>;

/**
 * Sends what is due. Claiming a row moves its next attempt ahead before anything is sent, so two
 * servers never send the same row at once, and a crash means one more try, not a lost notification.
 */
export async function runPushDelivery(send: Send): Promise<PushReport> {
  const report: PushReport = { sent: 0, gone: 0, rejected: 0, retry: 0, dropped: 0 };
  const { rows } = await pool.query<DueRow>(
    `WITH due AS (
       UPDATE push_outbox SET attempts = attempts + 1,
              next_attempt_at = now() + make_interval(mins => $2 * (attempts + 1))
        WHERE (notification_id, subscription_id) IN (
          SELECT notification_id, subscription_id FROM push_outbox
           WHERE next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING notification_id, subscription_id, attempts
     )
     SELECT due.*, s.endpoint, s.p256dh, s.auth, s.locale,
            n.event_type, n.order_id, n.payload,
            (n.read_at IS NULL AND n.created_at > now() - make_interval(hours => $3)
              AND n.recipient_id = s.account_id AND s.session_epoch = me.session_epoch) AS wanted,
            other.display_name AS counterpart_name, other.email AS counterpart_email
       FROM due
       JOIN push_subscriptions s ON s.id = due.subscription_id
       JOIN sellers me ON me.id = s.account_id
       JOIN notifications n ON n.id = due.notification_id
       LEFT JOIN items i ON i.id = (n.payload->>'item_id')::uuid
       LEFT JOIN orders o ON o.id = COALESCE(n.order_id, (n.payload->>'order_id')::uuid)
       LEFT JOIN item_offers f ON f.id = COALESCE(n.payload->>'offer_id', n.payload->>'chat_id')::uuid
       LEFT JOIN offer_messages m ON m.id = (n.payload->>'chat_id')::uuid
       LEFT JOIN sellers other ON other.id = CASE WHEN n.role = 'buyer'
         THEN COALESCE(o.seller_id, i.seller_id)
         ELSE COALESCE(o.buyer_id, f.buyer_id, m.buyer_id) END`,
    [BATCH, RETRY_AFTER_MINUTES, MAX_AGE_HOURS],
  );
  await Promise.all(
    rows.map(async (row) => {
      const message = row.wanted
        ? pushMessage(
            {
              eventType: row.event_type,
              orderId: row.order_id,
              payload: row.payload,
              counterpartName: partyDisplayName(row.counterpart_name ?? "", row.counterpart_email) || "Thingery",
            },
            row.locale,
          )
        : null;
      const result = message ? await send(row, message) : "dropped";
      report[result]++;
      if (result === "gone") {
        await pool.query("DELETE FROM push_subscriptions WHERE id = $1", [row.subscription_id]);
      } else if (result !== "retry" || row.attempts >= MAX_ATTEMPTS) {
        await pool.query("DELETE FROM push_outbox WHERE notification_id = $1 AND subscription_id = $2", [
          row.notification_id,
          row.subscription_id,
        ]);
      }
    }),
  );
  return report;
}

/** Often enough to feel immediate. An empty pass is one lookup in a small index. */
const SWEEP_INTERVAL_MS = 5_000;

export function startPushTimer(keys: WebPushKeys | null = webPushConfig()): () => void {
  if (!keys) return () => {};
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const report = await runPushDelivery((target, message) => sendWebPush(keys, target, message));
      if (Object.values(report).some((count) => count > 0)) {
        console.log(`[notify-push] ${JSON.stringify(report)}`);
      }
    } catch (err) {
      console.error("[notify-push] sweep failed:", err);
      captureServerException(err, { job: "notify-push" });
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), SWEEP_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
