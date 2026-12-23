// Offers deadline sweeps (spec docs/specs/price-offers.md §Time side,
// THI-4936). Mirrors src/orders-sweep.ts / src/intent-sweep.ts: bounded,
// idempotent rules at boot + interval; a failing rule logs and does not stop
// the others.
//
// Rules (run order 3 → 1 → 2 so a repaired orphan is expired in the same
// tick when it is already stale):
//   3 — orphan repair: `accepted` with `order_id IS NULL` older than 1h →
//       back to `pending` (log-only, no notifications; a crash between the
//       accept CAS and the order link leaves this state, §Order handoff).
//   1 — pending past `expires_at` (72h) → `expired`, notify both parties.
//   2 — `accepted` whose linked order is `cancelled` (unpaid by
//       construction — payment moves an order out of `pending` before any
//       cancel transition can fire) → `expired_unpaid`, notify both. The
//       order's own cancellation is orders-sweep rule 1's job.
//
// Idempotency: every transition is a conditional UPDATE (CAS) — replays,
// sweep retries and concurrent tool races lose cleanly; notifications dedupe
// per (event_type, offer_id) inside notifyOfferEvent.

import { pool } from "./db.js";
import { orderFlowConfig, type OrderFlowConfig } from "./config.js";
import { itemTitle, notifyOfferEvent, type OfferRow } from "./offers.js";

const ORPHAN_REPAIR_AFTER_MS = 3_600_000; // 1h (spec §Order handoff)

export interface OffersSweepReport {
  [rule: string]: { acted: number; skipped: number; errored: number };
}

function tally(report: OffersSweepReport, rule: string, outcome: "acted" | "skipped" | "errored") {
  report[rule] ??= { acted: 0, skipped: 0, errored: 0 };
  report[rule][outcome]++;
}

/** Rule 1: due pending offers expire (72h) and both parties are notified. */
async function rule1ExpirePending(report: OffersSweepReport, now: Date) {
  const { rows } = await pool.query<OfferRow>(
    "SELECT * FROM item_offers WHERE status = 'pending' AND expires_at < $1 ORDER BY expires_at",
    [now],
  );
  for (const offer of rows) {
    try {
      // decided_at: expiry is the offer's first non-pending stamp (orphan
      // repairs keep the earlier one — informational only).
      const cas = await pool.query<OfferRow>(
        `UPDATE item_offers
            SET status = 'expired', decided_at = COALESCE(decided_at, now())
          WHERE id = $1 AND status = 'pending'
          RETURNING *`,
        [offer.id],
      );
      if (!cas.rows[0]) {
        tally(report, "1-offer-expired", "skipped"); // raced loss — CAS guard held
        continue;
      }
      tally(report, "1-offer-expired", "acted");
      const title = await itemTitle(cas.rows[0].item_id);
      await notifyBoth(cas.rows[0], title, "offer_expired", "1-offer-expired", report);
    } catch (err) {
      console.error(JSON.stringify({ sweep_error: "offers:1-offer-expired", offer_id: offer.id, message: (err as Error).message }));
      tally(report, "1-offer-expired", "errored");
    }
  }
}

/** Rule 2: accepted offers whose order fell through unpaid → expired_unpaid. */
async function rule2PaymentTimeout(report: OffersSweepReport) {
  const { rows } = await pool.query<OfferRow>(
    `SELECT o.* FROM item_offers o
       JOIN orders ord ON ord.id = o.order_id
      WHERE o.status = 'accepted' AND ord.status = 'cancelled'
      ORDER BY ord.status_changed_at`,
  );
  for (const offer of rows) {
    try {
      const cas = await pool.query<OfferRow>(
        `UPDATE item_offers SET status = 'expired_unpaid'
          WHERE id = $1 AND status = 'accepted'
          RETURNING *`,
        [offer.id],
      );
      if (!cas.rows[0]) {
        tally(report, "2-payment-timeout", "skipped");
        continue;
      }
      tally(report, "2-payment-timeout", "acted");
      const title = await itemTitle(cas.rows[0].item_id);
      await notifyBoth(cas.rows[0], title, "offer_payment_timeout", "2-payment-timeout", report);
    } catch (err) {
      console.error(JSON.stringify({ sweep_error: "offers:2-payment-timeout", offer_id: offer.id, message: (err as Error).message }));
      tally(report, "2-payment-timeout", "errored");
    }
  }
}

/** Rule 3: accepted-without-order orphans older than 1h go back to pending
 * (log-only repair — no notifications). The NOT EXISTS guard respects the
 * one-pending-per-pair unique index: if the buyer opened a fresh offer on
 * the listing meanwhile, the orphan is left alone (skipped) — the fresh
 * chain owns the listing now. */
async function rule3RepairOrphans(report: OffersSweepReport, now: Date) {
  const { rows } = await pool.query<OfferRow>(
    `SELECT * FROM item_offers
      WHERE status = 'accepted' AND order_id IS NULL AND updated_at < $1
      ORDER BY updated_at`,
    [new Date(now.getTime() - ORPHAN_REPAIR_AFTER_MS)],
  );
  for (const offer of rows) {
    try {
      const cas = await pool.query<OfferRow>(
        `UPDATE item_offers SET status = 'pending'
          WHERE id = $1 AND status = 'accepted' AND order_id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM item_offers p
               WHERE p.item_id = item_offers.item_id
                 AND p.buyer_id = item_offers.buyer_id
                 AND p.status = 'pending')
          RETURNING *`,
        [offer.id],
      );
      tally(report, "3-orphan-repair", cas.rows[0] ? "acted" : "skipped");
    } catch (err) {
      console.error(JSON.stringify({ sweep_error: "offers:3-orphan-repair", offer_id: offer.id, message: (err as Error).message }));
      tally(report, "3-orphan-repair", "errored");
    }
  }
}

/** Both parties, best-effort each — one party's mail failure must not eat
 * the other's notice. notifyOfferEvent dedupes per (event_type, offer_id). */
async function notifyBoth(
  offer: OfferRow,
  title: string,
  eventType: "offer_expired" | "offer_payment_timeout",
  rule: string,
  report: OffersSweepReport,
): Promise<void> {
  const parties: { id: string; role: "buyer" | "seller" }[] = [
    { id: offer.buyer_id, role: "buyer" },
    { id: offer.seller_id, role: "seller" },
  ];
  for (const party of parties) {
    try {
      await notifyOfferEvent({
        recipientId: party.id,
        role: party.role,
        eventType: `${party.role}.${eventType}`,
        offer,
        itemTitle: title,
      });
    } catch (err) {
      console.error(JSON.stringify({ sweep_error: `offers:${rule}:notify`, offer_id: offer.id, role: party.role, message: (err as Error).message }));
      tally(report, rule, "errored");
    }
  }
}

/** Runs every rule once. Bounded, idempotent, safe at boot and to re-run;
 * a failing offer logs and does not stop the others. */
export async function runOffersSweeps(now: Date = new Date()): Promise<OffersSweepReport> {
  const report: OffersSweepReport = {};
  await rule3RepairOrphans(report, now);
  await rule1ExpirePending(report, now);
  await rule2PaymentTimeout(report);
  return report;
}

/** Boot run + interval (same cadence as the order deadline sweeps — rule 2
 * chases orders-sweep rule 1's cancellations). Re-entrant-safe; unref'd. */
export function startOffersSweepTimer(cfg: OrderFlowConfig = orderFlowConfig()): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runOffersSweeps();
    } catch {
      // runOffersSweeps already isolates rule failures; never throw from a timer.
    } finally {
      running = false;
    }
  };
  void tick(); // boot run
  const timer = setInterval(() => void tick(), cfg.sweepIntervalMinutes * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
