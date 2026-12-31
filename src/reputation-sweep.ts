// Reputation retention sweeps (spec docs/specs/external-seller-reputation.md
// rev 4 — S1 §4.9 R5 + S3 §8 PR-5 / §4.3 note): snapshot history is bounded
// to the newest K=10 rows per identity (OQ3, confirmed at S1 review);
// terminal identity rows (revoked / unlinked) and their snapshots are pruned
// 180 days after going terminal — consent withdrawal (unlink/revoke) ends
// display immediately (routes) and erases the third-party-derived data on
// this bounded schedule; the ids-only security events (§4.8) remain the
// durable audit trail. Retention-only per S3 §4.3: refresh scheduling is
// platform-side and decay is derived at read time, so core sweeps re-emit
// nothing. These rules run unconditionally: the display kill switch (§4.10)
// pauses display but "deletes nothing and stops no capture/decay", so
// retention must not be gated on it. Mirrors src/intent-sweep.ts: bounded,
// idempotent rules run at boot and hourly; a failing rule logs and does not
// stop the others.

import { pool } from "./db.js";

// K=10: snapshots are append-only (never rewrite captured_at — T6: history
// is the decay evidence), so retention prunes only the overflow beyond the
// newest 10 per identity. Tie-break on id keeps the rule deterministic when
// two snapshots share a captured_at (same-tick appends).
const SNAPSHOT_KEEP = 10;

const RULES: { name: string; sql: string }[] = [
  {
    name: "reputation_snapshot_k10_retention",
    sql: `DELETE FROM reputation_snapshots
          WHERE id IN (
            SELECT id FROM (
              SELECT id, row_number() OVER (PARTITION BY identity_id
                                            ORDER BY captured_at DESC, id DESC) AS rn
              FROM reputation_snapshots
            ) ranked
            WHERE ranked.rn > ${SNAPSHOT_KEEP}
          )`,
  },
  {
    // R5 (§4.9): terminal rows are immutable once revoked/unlinked (no
    // transition leaves a terminal status — C3 takeover inserts a fresh
    // verified row instead of resurrecting the old one), so updated_at is
    // the go-terminal time; snapshots go with the row via ON DELETE
    // CASCADE. 180 days, aligned with the intent-match "any" precedent.
    name: "reputation_terminal_rows_180d",
    sql: `DELETE FROM seller_external_identities
          WHERE status IN ('revoked', 'unlinked')
            AND updated_at < now() - interval '180 days'`,
  },
  {
    // T1 containment amendment (THI-858, Part III §3.5): a set
    // `suppress_until` deactivates automatically on expiry — the sweep
    // stamps `cleared_at = suppress_until` for audit cleanliness, which
    // frees the active-unique slot so claims are allowed again. The gate
    // predicate already ignores expired rows; this stamps the audit field.
    name: "reputation_suppression_expiry_stamp",
    sql: `UPDATE seller_identity_suppressions
             SET cleared_at = suppress_until, cleared_by = 'suppress_until_expiry'
           WHERE cleared_at IS NULL
             AND suppress_until IS NOT NULL
             AND suppress_until <= now()`,
  },
  {
    // Part III §3.5: cleared rows are pruned 180 days after `cleared_at`
    // (aligned with the terminal-row precedent, riding the same sweep);
    // active rows persist (indefinite by construction). Ids-only events
    // remain the durable audit trail.
    name: "reputation_suppression_cleared_180d",
    sql: `DELETE FROM seller_identity_suppressions
          WHERE cleared_at IS NOT NULL
            AND cleared_at < now() - interval '180 days'`,
  },
];

/** Runs every rule once. Bounded, idempotent, safe at boot and to re-run;
 * a failing rule logs and does not stop the others. */
export async function runReputationSweeps(): Promise<void> {
  for (const rule of RULES) {
    try {
      await pool.query(rule.sql);
    } catch (e) {
      console.error(JSON.stringify({ sweep_error: rule.name, message: (e as Error).message }));
    }
  }
}

/** Boot run + hourly interval (unref'd: never keeps the process alive). */
export function startReputationSweepTimer(): void {
  runReputationSweeps().catch(() => {});
  const timer = setInterval(() => {
    runReputationSweeps().catch(() => {});
  }, 60 * 60 * 1000);
  timer.unref();
}
