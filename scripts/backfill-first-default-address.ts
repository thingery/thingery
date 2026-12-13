// THI-2787: one-shot backfill promoting the default flag on accounts that
// hold exactly one saved address and no default (option A, accepted 2026-12-04, spec
// docs/specs/seller-default-address.md §6). Accounts created after the
// THI-2787 code lands are promoted by saveAddress itself; this script only
// sweeps the legacy population, so its candidate set only shrinks —
// idempotent and replay-safe by construction (after promotion the HAVING
// predicate no longer matches).
//
// Content-free logging: counts and account ids only — never labels, names,
// streets or postal codes (docs/security.md PII minimization). The count is
// always printed, even at 0 — a silent no-op run must never look like
// unverified success.
//
// Unlike backfill-embeddings there is no credential gate: the script needs
// nothing beyond the app's database role. --dry-run prints the affected
// account count plus sample ids and exits without writing (house pattern:
// scripts/backfill-embeddings.ts).
//
// Usage: npm run backfill:address-default [-- --dry-run]

import { pathToFileURL } from "node:url";
import { pool } from "../src/db.js";

const DRY_RUN = process.argv.includes("--dry-run");

/** Accounts with exactly one saved address and no default. */
const HAVING_SQL = `
  SELECT account_id
  FROM account_addresses
  GROUP BY account_id
  HAVING count(*) = 1 AND count(*) FILTER (WHERE is_default) = 0`;

/**
 * Account ids this backfill would promote right now. `scope` limits the
 * scan to the given accounts — an isolation seam for the test suite (tests
 * pass their seeded ids so parallel test files never see each other's
 * transient fixtures); the CLI runs unscoped and sweeps everything.
 */
export async function candidates(scope?: string[]): Promise<string[]> {
  const scoped = scope !== undefined && scope.length > 0;
  const sql = scoped
    ? `SELECT account_id FROM (${HAVING_SQL}) c WHERE c.account_id = ANY($1)`
    : `SELECT account_id FROM (${HAVING_SQL}) c`;
  const { rows } = await pool.query<{ account_id: string }>(sql, scoped ? [scope] : []);
  return rows.map((r) => r.account_id);
}

/**
 * Promotes every candidate's single address to the default; returns the
 * number of address rows updated. Same `scope` seam as `candidates`.
 */
export async function promote(scope?: string[]): Promise<number> {
  const scoped = scope !== undefined && scope.length > 0;
  const sql = scoped
    ? `UPDATE account_addresses a
       SET is_default = true, updated_at = now()
       FROM (${HAVING_SQL}) s
       WHERE a.account_id = s.account_id AND a.account_id = ANY($1)`
    : `UPDATE account_addresses a
       SET is_default = true, updated_at = now()
       FROM (${HAVING_SQL}) s
       WHERE a.account_id = s.account_id`;
  const res = await pool.query(sql, scoped ? [scope] : []);
  return res.rowCount ?? 0;
}

async function main(): Promise<void> {
  const ids = await candidates();
  console.log(
    `[address-default] ${ids.length} account(s) with exactly one saved address and no default`,
  );
  if (DRY_RUN) {
    for (const id of ids.slice(0, 5)) console.log(`[address-default] would promote ${id}`);
    console.log("[address-default] dry run — nothing written");
    return;
  }
  const n = await promote();
  console.log(`[address-default] promoted ${n} address row(s) to default`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main()
    .then(() => pool.end())
    .then(() => process.exit(0))
    .catch((e: unknown) => {
      console.error(`[address-default] failed: ${e instanceof Error ? e.message : e}`);
      process.exit(1);
    });
}
