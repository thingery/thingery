// Identity-suppression claim gates + O7 ops revoke (THI-858; spec
// docs/specs/external-seller-reputation.md rev 4 Part III §3–§6).
//
// Why this exists (Part III §1): About-codes are deterministic and never
// expire, so an adjudicated impersonator keeps a durable re-take capability —
// revocation alone cannot contain them. The containment lever is refusing
// *claims per identity*: every claim gate (C1 mint / C2 confirm / C3
// transfer) checks this table, and the claim INSERTs are guarded so a
// suppression landing mid-verification cannot slip through (§3.3).
//
// Rules pinned by the spec:
//  - Fail-closed (§3.3): a suppression-lookup failure reports "active", so
//    the caller refuses with the same `identity_unavailable` response as a
//    real hit — refusal must never become a suppression oracle. The infra
//    failure surfaces through standard error telemetry only (no per-failure
//    security event — no flood).
//  - Uniform refusal (§3.3): suppression hit, lookup failure, and
//    C1-unavailable are indistinguishable to the caller; internal cause
//    lives in logs only.
//  - Ids-only events (§4): never log handle, external_user_id, profile_url,
//    or the issued code (S1 §4.8 never-log rule).
//  - O7 (§3.1): single guarded UPDATE `verified → revoked`; terminal rows
//    throw (typed, no-op). Ops executes set/clear/O7 through the security-docs
//    runbook (§5); the helpers here are the mechanics the runbook and tests
//    share — no seller-facing or MCP path exists (§6).
//
// Repo split (spec header): gate mechanics + tests are public; the platform
// verifier consumes C1/C2 pre-checks through core HTTP
// (GET /api/me/external-identities/claim-status, routes.ts), never PG.

import type { Pool, PoolClient } from "pg";
import { logSecurityEvent, type ExternalPlatform } from "./security-events.js";

/** The single active-suppression predicate every gate uses (Part III §3.2):
 *  active ⇔ cleared_at IS NULL AND (suppress_until IS NULL OR suppress_until > now()).
 *  `$1` binds platform, `$2` binds external_user_id. */
export const ACTIVE_SUPPRESSION_PREDICATE = `cleared_at IS NULL
    AND (suppress_until IS NULL OR suppress_until > now())`;

/**
 * Suppression lookup with the failure case surfaced separately (Part III
 * §3.3): `active` = real hit, `failed` = lookup error (fail-closed — refuse,
 * but no refusal security event: "the infra failure surfaces only through
 * standard error telemetry, no per-failure security event — no flood"),
 * `clear` = no active suppression.
 */
export type SuppressionState = "active" | "failed" | "clear";

export async function suppressionState(
  db: Pool | PoolClient,
  platform: ExternalPlatform,
  externalUserId: string,
): Promise<SuppressionState> {
  try {
    const r = await db.query<{ active: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM seller_identity_suppressions
          WHERE platform = $1 AND external_user_id = $2
            AND ${ACTIVE_SUPPRESSION_PREDICATE}
       ) AS active`,
      [platform, externalUserId],
    );
    return r.rows[0]?.active === true ? "active" : "clear";
  } catch (e) {
    // Fail Securely: the caller refuses exactly as for an active hit; the
    // infra cause stays in error telemetry, never in a seller-facing shape.
    console.error(
      JSON.stringify({
        suppression_lookup_failed: true,
        platform,
        message: (e as Error).message,
      }),
    );
    return "failed";
  }
}

/**
 * Fail-closed boolean form of {@link suppressionState} for internal gates
 * where the event distinction is made elsewhere: `true` (= refuse the claim)
 * on an active hit AND on lookup failure — the two are externally
 * indistinguishable.
 */
export async function identitySuppressionActive(
  db: Pool | PoolClient,
  platform: ExternalPlatform,
  externalUserId: string,
): Promise<boolean> {
  return (await suppressionState(db, platform, externalUserId)) !== "clear";
}

/**
 * Guarded claim INSERT (Part III §3.3): the C2/C3 INSERT runs
 * `INSERT … SELECT … WHERE NOT EXISTS (<active predicate>)`, so a suppression
 * landing between the route's read and the insert yields 0 rows and the whole
 * transaction rolls back — the check-then-act race closed at statement time.
 *
 * `$1..$10` mirror the plain claim INSERT in routes.ts (seller_id, platform,
 * external_user_id, handle, profile_url, verified_via, badge_opt_in,
 * verified_at, evidence_hash, external_ids). Returns the inserted row's id,
 * or null when the guard refused (caller rolls back and refuses uniformly).
 */
export const GUARDED_CLAIM_INSERT = `INSERT INTO seller_external_identities
   (seller_id, platform, external_user_id, handle, profile_url,
    verified_via, status, badge_opt_in, verified_at,
    last_refreshed_at, evidence_hash, external_ids)
 SELECT $1,$2,$3,$4,$5,$6,'verified',$7,$8,now(),$9,$10
 WHERE NOT EXISTS (
   SELECT 1 FROM seller_identity_suppressions
    WHERE platform = $2 AND external_user_id = $3
      AND ${ACTIVE_SUPPRESSION_PREDICATE}
 )
 RETURNING id`;

/**
 * O7 — ops revoke transition (Part III §3.1): `verified → revoked` on the one
 * named row; `revoked`/`unlinked` rows (or an unknown id) throw a typed error
 * — a no-op revoke is never silent. Emits `external_identity_ops_revoked`
 * (ctx.sellerId = the affected/revoked seller; ids and the case ref only).
 * Runbook-invoked (§5); the identity-wide set-time revoke sweep is the
 * runbook's set transaction (§3.4), not this single-row helper.
 */
export async function opsRevokeIdentityById(
  db: Pool | PoolClient,
  identityId: string,
  reasonRef: string,
): Promise<{ sellerId: string; platform: ExternalPlatform }> {  const r = await db.query<{ seller_id: string; platform: ExternalPlatform }>(
    `UPDATE seller_external_identities
        SET status = 'revoked', updated_at = now()
      WHERE id = $1 AND status = 'verified'
      RETURNING seller_id, platform`,
    [identityId],
  );
  if (!r.rows[0]) {
    // Typed, no-op: O7 is illegal on terminal rows (§3.1) — the caller (runbook
    // or recovery tooling) must know the row already left the live set.
    const cur = await db.query<{ status: string | null }>(
      `SELECT status FROM seller_external_identities WHERE id = $1`,
      [identityId],
    );
    const status = cur.rows[0]?.status ?? null;
    throw new Error(
      status === null
        ? `O7 illegal: identity ${identityId} not found`
        : `O7 illegal: identity ${identityId} is already terminal (${status})`,
    );
  }
  const { seller_id: sellerId, platform } = r.rows[0];
  logSecurityEvent(
    { type: "external_identity_ops_revoked", platform, reason_ref: reasonRef },
    { sellerId },
  );
  return { sellerId, platform };
}

export type OpsSetSuppressionInput = {
  platform: ExternalPlatform;
  externalUserId: string;
  /** Security case reference (1–128 chars, RC3) — the linkage key. */
  reasonRef: string;
  /** Ops actor slug recorded in `created_by` (§3.2). */
  createdBy: string;
  /** Optional bounded expiry; NULL = indefinite (§3.4). */
  until?: Date | null;
};

/**
 * Ops suppression set (Part III §3.4) — one transaction:
 *  1. upsert the suppression row; an ALREADY-active row just moves
 *     `suppress_until` (§3.4 idempotent re-set, no duplicate — the partial
 *     unique is the conflict target); a CLEARED history keeps its rows and
 *     re-suppression inserts a fresh one;
 *  2. revoke every live (`verified`) row for that identity — the identity-wide
 *     set-time sweep, so display/MCP reads die with the claim.
 *
 * Every write emits its typed event (§5): `external_identity_suppression_set`
 * once, plus `external_identity_ops_revoked` per revoked seller (ctx.sellerId
 * = the affected seller). Ids/slugs only — never the handle or
 * external_user_id (§4.8). Runbook-invoked (§5); no seller-facing path.
 */
export async function opsSetIdentitySuppression(
  db: Pool,
  input: OpsSetSuppressionInput,
): Promise<{ revokedSellerIds: string[] }> {
  const { platform, externalUserId, reasonRef, createdBy, until = null } = input;
  if (reasonRef.length < 1 || reasonRef.length > 128) {
    throw new Error(`O-set illegal: reason_ref must be 1..128 chars (RC3)`);
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO seller_identity_suppressions
         (platform, external_user_id, reason_ref, created_by, suppress_until)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (platform, external_user_id) WHERE cleared_at IS NULL
       DO UPDATE SET suppress_until = EXCLUDED.suppress_until`,
      [platform, externalUserId, reasonRef, createdBy, until],
    );
    const revoked = await client.query<{ seller_id: string }>(
      `UPDATE seller_external_identities
          SET status = 'revoked', updated_at = now()
        WHERE platform = $1 AND external_user_id = $2 AND status = 'verified'
        RETURNING seller_id`,
      [platform, externalUserId],
    );
    await client.query("COMMIT");
    for (const row of revoked.rows) {
      logSecurityEvent(
        { type: "external_identity_ops_revoked", platform, reason_ref: reasonRef },
        { sellerId: row.seller_id },
      );
    }
    logSecurityEvent(
      { type: "external_identity_suppression_set", platform, reason_ref: reasonRef, indefinite: until === null },
    );
    return { revokedSellerIds: revoked.rows.map((r) => r.seller_id) };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Ops suppression clear (Part III §3.4): stamps `cleared_at`/`cleared_by` on
 * the active row (freeing the active-unique slot; re-claim then goes through
 * the normal C1/C2 gates with a fresh code + full re-verification). A no-op
 * when nothing is active (no event — §5 covers writes, not no-ops). Emits
 * `external_identity_suppression_cleared`; ids/slugs only (§4.8).
 */
export async function opsClearIdentitySuppression(
  db: Pool | PoolClient,
  platform: ExternalPlatform,
  externalUserId: string,
  clearedBy: string,
  reasonRef: string,
): Promise<{ cleared: boolean }> {
  const r = await db.query<{ id: string }>(
    `UPDATE seller_identity_suppressions
        SET cleared_at = now(), cleared_by = $3
      WHERE platform = $1 AND external_user_id = $2
        AND ${ACTIVE_SUPPRESSION_PREDICATE}
      RETURNING id`,
    [platform, externalUserId, clearedBy],
  );
  if (!r.rows[0]) return { cleared: false };
  logSecurityEvent(
    { type: "external_identity_suppression_cleared", platform, reason_ref: reasonRef },
  );
  return { cleared: true };
}
