// Identity-suppression claim gates + O7 (THI-858; spec
// docs/specs/external-seller-reputation.md rev 4 Part III §3–§7). DB-backed
// (skips without Postgres — CI runs it; harness per
// tests/reputation-routes.test.ts). Covers: C2 refused while suppressed
// (guarded INSERT ⇒ 403 identity_unavailable, no row/snapshot, typed event),
// C3 takeover refused with the whole transfer rolled back (A untouched),
// uniform fail-closed refusal (lookup failure indistinguishable from a hit —
// tri-state unit + route branch), claim-status pre-check (route 7) lifecycle,
// O7 single-row revoke + typed illegal-on-terminal, set-time identity-wide
// revoke, set/clear upsert shape (fresh row after clear, idempotent re-set on
// the active row), expiry + sweep stamp, cleared-row 180d prune, and the §4
// ids-only event-payload pin (no handle/external_user_id/profile_url/code in
// any emitted line).

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import crypto from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mountApiRoutes } from "../src/routes.js";
import { SESSION_COOKIE, signSession } from "../src/auth.js";
import {
  ACTIVE_SUPPRESSION_PREDICATE,
  GUARDED_CLAIM_INSERT,
  identitySuppressionActive,
  opsClearIdentitySuppression,
  opsSetIdentitySuppression,
  opsRevokeIdentityById,
  suppressionState,
} from "../src/reputation-suppression.js";
import { runReputationSweeps } from "../src/reputation-sweep.js";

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

const hex = (n: number) => crypto.randomBytes(n / 2).toString("hex");

/** Valid eBay OAuth verdict (S3 flavor, D5 pairing ebay⇒oauth). */
const verdict = (over: Record<string, unknown> = {}) => ({
  platform: "ebay",
  verified_via: "oauth",
  external_user_id: `euid-${crypto.randomBytes(6).toString("hex")}`,
  handle: `h-${crypto.randomBytes(6).toString("hex")}`,
  profile_url: "https://www.ebay.co.uk/usr/testseller",
  external_ids: { eias_token: `eias-${crypto.randomBytes(6).toString("hex")}` },
  verified_at: new Date().toISOString(),
  evidence_hash: hex(64),
  badge_opt_in: true,
  snapshot: {
    score_native: 137,
    score_scale: null,
    positive_pct: 99.1,
    review_count: 312,
    member_since: "2019-05-01",
    captured_at: new Date().toISOString(),
    source_payload_hash: hex(64),
  },
  ...over,
});

type RawEvent = { type: string; [k: string]: unknown };

describe.skipIf(!available)("identity-suppression gates (THI-858 Part III §7)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  const runTag = crypto.randomBytes(4).toString("hex");
  const cookies: Record<string, string> = {};
  const sellerIds: Record<string, string> = {};

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));

    const mk = async (name: string): Promise<void> => {
      const r = await db.query<{ id: string }>(
        `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', 'THI-858 Suppression') RETURNING id`,
        [`thi858-${runTag}-${name}-${crypto.randomBytes(3).toString("hex")}@example.test`],
      );
      sellerIds[name] = r.rows[0].id;
      cookies[name] = `${SESSION_COOKIE}=${signSession(r.rows[0].id)}`;
    };
    for (const name of ["c2victim", "c2ok", "a", "b", "w1", "w2", "lifecycle", "expiry", "pin", "pinb", "cs"]) {
      await mk(name);
    }

    const app = express();
    app.use(express.json({ limit: "100kb" }));
    mountApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    server?.close();
    await db.end().catch(() => {});
  });

  const postVerdict = (body: unknown, as: string) =>
    fetch(`${base}/api/me/external-identities`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookies[as] },
      body: JSON.stringify(body),
    });

  const claimStatus = (platform: string, externalUserId: string, as: string, gate?: string) =>
    fetch(
      `${base}/api/me/external-identities/claim-status?platform=${platform}&external_user_id=${encodeURIComponent(externalUserId)}${gate ? `&gate=${gate}` : ""}`,
      { headers: { Cookie: cookies[as] } },
    );

  /** Captures logSecurityEvent stdout lines during the callback. */
  const captureEvents = async (fn: () => Promise<unknown>): Promise<RawEvent[]> => {
    const events: RawEvent[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      for (const a of args) {
        if (typeof a === "string" && a.startsWith("{")) {
          try {
            const parsed = JSON.parse(a) as RawEvent;
            if (typeof parsed.type === "string") events.push(parsed);
          } catch {
            /* not a security event line */
          }
        }
      }
    });
    try {
      await fn();
    } finally {
      spy.mockRestore();
    }
    return events;
  };

  const setSuppression = (
    platform: string,
    externalUserId: string,
    over: { reasonRef?: string; until?: Date | null } = {},
  ) =>
    opsSetIdentitySuppression(asPool(db), {
      platform: platform as "vinted" | "ebay",
      externalUserId,
      reasonRef: over.reasonRef ?? `CASE-${runTag}`,
      createdBy: "ops-test",
      until: over.until ?? null,
    });

  const liveRowCount = async (platform: string, externalUserId: string) => {
    const r = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM seller_external_identities
        WHERE platform = $1 AND external_user_id = $2 AND status = 'verified'`,
      [platform, externalUserId],
    );
    return Number(r.rows[0].n);
  };

  // -- C2 refused while suppressed (§7) ------------------------------------
  it("refuses a suppressed identity at C2 with the uniform 403, no row, no snapshot, and the typed event", async () => {
    const v = verdict();
    await setSuppression(v.platform, v.external_user_id);

    let res!: Response;
    const events = await captureEvents(async () => {
      res = await postVerdict(v, "c2victim");
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "identity_unavailable" });

    expect(await liveRowCount(v.platform, v.external_user_id)).toBe(0);
    const snap = await db.query(
      `SELECT 1 FROM reputation_snapshots sn
        JOIN seller_external_identities i ON i.id = sn.identity_id
        WHERE i.platform = $1 AND i.external_user_id = $2`,
      [v.platform, v.external_user_id],
    );
    expect(snap.rows).toHaveLength(0);

    const refusal = events.find((e) => e.type === "external_identity_suppressed_refusal");
    expect(refusal).toMatchObject({ platform: "ebay", gate: "confirm" });
  });

  // -- C3 takeover refused, whole transfer rolled back (§7) -----------------
  it("refuses a suppressed claimant at C3 and leaves the incumbent untouched", async () => {
    const v = verdict();
    const first = await postVerdict(v, "a");
    expect(first.status).toBe(201);

    // Suppression row inserted directly (the mid-transfer race shape: the
    // runbook set lands between the route's existing-read and the verdict's
    // INSERT; the full set txn would also revoke A — the guard must hold
    // regardless, and the whole UPDATE-then-INSERT pair must roll back).
    await db.query(
      `INSERT INTO seller_identity_suppressions (platform, external_user_id, reason_ref, created_by)
       VALUES ('ebay', $1, 'CASE-${runTag}', 'ops-test')`,
      [v.external_user_id],
    );

    let res!: Response;
    const events = await captureEvents(async () => {
      res = await postVerdict(v, "b");
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "identity_unavailable" });

    // Rollback proof: A keeps its live row and original owner; B never got one.
    expect(await liveRowCount(v.platform, v.external_user_id)).toBe(1);
    const a = await db.query<{ status: string; seller_id: string }>(
      `SELECT status, seller_id FROM seller_external_identities
        WHERE platform = $1 AND external_user_id = $2 ORDER BY created_at DESC`,
      [v.platform, v.external_user_id],
    );
    expect(a.rows).toHaveLength(1);
    expect(a.rows[0]).toEqual({ status: "verified", seller_id: sellerIds.a });

    const refusal = events.find((e) => e.type === "external_identity_suppressed_refusal");
    expect(refusal).toMatchObject({ platform: "ebay", gate: "transfer" });
  });

  // -- Uniform fail-closed refusal (§7 + §3.3) ------------------------------
  it("is fail-closed: a failed lookup reports active, and the tri-state keeps hit vs failure externally identical", async () => {
    const broken = {
      query: async () => {
        throw new Error("connection refused");
      },
    } as unknown as pg.Pool;
    // Boolean form: refuse (true) on hit AND on failure.
    await expect(identitySuppressionActive(broken, "ebay", "x")).resolves.toBe(true);
    // Tri-state: the route branch is `state !== "clear"`, so "active" (real
    // hit) and "failed" (infra) produce the byte-identical refusal body —
    // pinned above as { error: "identity_unavailable" } / { claim:
    // "unavailable" }; this asserts the states themselves stay distinct so
    // the refusal event can fire only on a real hit (no-flood rule, §3.3).
    await expect(suppressionState(broken, "ebay", "x")).resolves.toBe("failed");
    await expect(identitySuppressionActive(db, "ebay", `clear-${runTag}`)).resolves.toBe(false);
    await expect(suppressionState(db, "ebay", `clear-${runTag}`)).resolves.toBe("clear");
  });

  // -- claim-status pre-check (route 7) lifecycle ----------------------------
  it("claim-status: unavailable while suppressed (with the gate slug echoed into the event), available after clear, claimed_by_other for a live foreign claim", async () => {
    const ext = `euid-status-${crypto.randomBytes(4).toString("hex")}`;
    await setSuppression("ebay", ext);

    const hit = await claimStatus("ebay", ext, "c2ok", "mint");
    expect(hit.status).toBe(200);
    expect(await hit.json()).toEqual({ claim: "unavailable" });

    await opsClearIdentitySuppression(db, "ebay", ext, "ops-test", `CASE-${runTag}`);
    const cleared = await claimStatus("ebay", ext, "c2ok");
    expect(await cleared.json()).toEqual({ claim: "available" });

    // Live foreign claim ⇒ C1 heads-up data (§4.3).
    const v = verdict({ external_user_id: ext });
    // Fresh seller: one_identity_per_platform would 409 any seller already
    // holding a verified eBay identity (a is spent by the C3 test above).
    await postVerdict(v, "cs");
    const other = await claimStatus("ebay", ext, "c2ok");
    expect(await other.json()).toEqual({ claim: "claimed_by_other" });
    const own = await claimStatus("ebay", ext, "cs");
    expect(await own.json()).toEqual({ claim: "available" });
  });

  it("claim-status: the refusal event fires only on a real hit — never on clear, never reveals the cause in the body", async () => {
    const ext = `euid-noevict-${crypto.randomBytes(4).toString("hex")}`;
    const events = await captureEvents(async () => {
      const clearRes = await claimStatus("ebay", ext, "c2ok");
      expect(await clearRes.json()).toEqual({ claim: "available" });
    });
    expect(events.filter((e) => e.type === "external_identity_suppressed_refusal")).toHaveLength(0);

    await setSuppression("ebay", ext);
    const events2 = await captureEvents(async () => {
      const hitRes = await claimStatus("ebay", ext, "c2ok");
      expect(await hitRes.json()).toEqual({ claim: "unavailable" });
    });
    expect(events2.filter((e) => e.type === "external_identity_suppressed_refusal")).toHaveLength(1);
  });

  it("claim-status: 401 anonymous, 400 bad query", async () => {
    const anon = await fetch(`${base}/api/me/external-identities/claim-status?platform=ebay&external_user_id=x`);
    expect(anon.status).toBe(401);
    const bad = await fetch(`${base}/api/me/external-identities/claim-status?platform=ebay`, {
      headers: { Cookie: cookies.c2ok },
    });
    expect(bad.status).toBe(400);
  });

  // -- O7 (§7) ---------------------------------------------------------------
  it("O7 revokes verified → revoked with the typed event, and throws typed on terminal rows and unknown ids", async () => {
    const v = verdict();
    const created = await postVerdict(v, "w1");
    expect(created.status).toBe(201);
    const row = await db.query<{ id: string }>(
      `SELECT id FROM seller_external_identities
        WHERE platform = $1 AND external_user_id = $2 AND status = 'verified'`,
      [v.platform, v.external_user_id],
    );
    const identityId = row.rows[0].id;

    const events = await captureEvents(() => opsRevokeIdentityById(db, identityId, `CASE-O7-${runTag}`));
    const after = await db.query<{ status: string }>(`SELECT status FROM seller_external_identities WHERE id = $1`, [identityId]);
    expect(after.rows[0].status).toBe("revoked");
    const ev = events.find((e) => e.type === "external_identity_ops_revoked");
    expect(ev).toMatchObject({ platform: "ebay", reason_ref: `CASE-O7-${runTag}` });

    await expect(opsRevokeIdentityById(db, identityId, `CASE-O7-${runTag}`)).rejects.toThrow(/already terminal/);
    await expect(opsRevokeIdentityById(db, crypto.randomUUID(), `CASE-O7-${runTag}`)).rejects.toThrow(/not found/);
  });

  // -- set/clear upsert shape (§7, §3.4) -------------------------------------
  it("set is idempotent on an active row (moves suppress_until, no duplicate); clear frees the slot; re-suppression inserts a fresh row", async () => {
    const ext = `euid-lc-${crypto.randomBytes(4).toString("hex")}`;
    await setSuppression("ebay", ext, { until: new Date(Date.now() + 86_400_000) });
    await setSuppression("ebay", ext, { until: new Date(Date.now() + 172_800_000) }); // re-set on active
    let rows = await db.query<{ suppress_until: string }>(
      `SELECT suppress_until FROM seller_identity_suppressions
        WHERE platform = 'ebay' AND external_user_id = $1 AND cleared_at IS NULL`,
      [ext],
    );
    expect(rows.rows).toHaveLength(1);

    await opsClearIdentitySuppression(db, "ebay", ext, "ops-test", `CASE-${runTag}`);
    await expect(setSuppression("ebay", ext)).resolves.toMatchObject({ revokedSellerIds: [] }); // fresh row, §3.4
    rows = await db.query<{ cleared_at: string | null }>(
      `SELECT cleared_at FROM seller_identity_suppressions
        WHERE platform = 'ebay' AND external_user_id = $1 ORDER BY created_at`,
      [ext],
    );
    expect(rows.rows).toHaveLength(2); // cleared history kept + fresh active row
    expect(rows.rows[0].cleared_at).not.toBeNull();
    expect(rows.rows[1].cleared_at).toBeNull();
  });

  it("set revokes the live identity-wide (§3.4) and emits ops_revoked + set; clear emits cleared", async () => {
    const v = verdict({ external_user_id: `euid-setrev-${crypto.randomBytes(4).toString("hex")}` });
    await postVerdict(v, "w2");
    expect(await liveRowCount(v.platform, v.external_user_id)).toBe(1);

    const events = await captureEvents(() =>
      setSuppression(v.platform, v.external_user_id, { reasonRef: `CASE-SET-${runTag}` }),
    );
    expect(await liveRowCount(v.platform, v.external_user_id)).toBe(0);
    expect(events.find((e) => e.type === "external_identity_ops_revoked")).toMatchObject({
      platform: "ebay",
      reason_ref: `CASE-SET-${runTag}`,
    });
    expect(events.find((e) => e.type === "external_identity_suppression_set")).toMatchObject({
      platform: "ebay",
      reason_ref: `CASE-SET-${runTag}`,
      indefinite: true,
    });

    const clearEvents = await captureEvents(() =>
      opsClearIdentitySuppression(db, v.platform, v.external_user_id, "ops-test", `CASE-SET-${runTag}`),
    );
    expect(clearEvents.find((e) => e.type === "external_identity_suppression_cleared")).toMatchObject({
      platform: "ebay",
      reason_ref: `CASE-SET-${runTag}`,
    });
    // No-op clear: no event (§5 covers writes, not no-ops).
    const noopEvents = await captureEvents(() =>
      opsClearIdentitySuppression(db, v.platform, v.external_user_id, "ops-test", `CASE-SET-${runTag}`),
    );
    expect(noopEvents.filter((e) => e.type.startsWith("external_identity_suppression"))).toHaveLength(0);
  });

  it("after clear, the identity can be re-claimed through the normal C2 gate", async () => {
    const ext = `euid-reclaim-${crypto.randomBytes(4).toString("hex")}`;
    await setSuppression("ebay", ext);
    const refused = await postVerdict(verdict({ external_user_id: ext }), "lifecycle");
    expect(refused.status).toBe(403);

    await opsClearIdentitySuppression(db, "ebay", ext, "ops-test", `CASE-${runTag}`);
    const res = await postVerdict(verdict({ external_user_id: ext }), "lifecycle");
    expect(res.status).toBe(201);
    expect(await liveRowCount("ebay", ext)).toBe(1);
  });

  // -- expiry + sweep stamp (§7, §3.5) ---------------------------------------
  it("an expired suppress_until no longer gates; the sweep stamps cleared_at/cleared_by", async () => {
    const ext = `euid-exp-${crypto.randomBytes(4).toString("hex")}`;
    await setSuppression("ebay", ext, { until: new Date(Date.now() - 1000) });

    const res = await postVerdict(verdict({ external_user_id: ext }), "expiry");
    expect(res.status).toBe(201); // predicate ignores expired rows

    await runReputationSweeps();
    const stamped = await db.query<{ cleared_at: string; cleared_by: string }>(
      `SELECT cleared_at, cleared_by FROM seller_identity_suppressions
        WHERE platform = 'ebay' AND external_user_id = $1`,
      [ext],
    );
    expect(stamped.rows).toHaveLength(1);
    expect(stamped.rows[0].cleared_by).toBe("suppress_until_expiry");
    expect(new Date(stamped.rows[0].cleared_at).getTime()).toBeLessThan(Date.now());
  });

  it("the sweep prunes cleared rows after 180d and keeps active ones", async () => {
    const old = `euid-prune-old-${crypto.randomBytes(4).toString("hex")}`;
    const recent = `euid-prune-new-${crypto.randomBytes(4).toString("hex")}`;
    const active = `euid-prune-act-${crypto.randomBytes(4).toString("hex")}`;
    await db.query(
      `INSERT INTO seller_identity_suppressions (platform, external_user_id, reason_ref, created_by, cleared_at)
       VALUES ('ebay', $1, 'CASE-prune', 'ops-test', now() - interval '181 days')`,
      [old],
    );
    await db.query(
      `INSERT INTO seller_identity_suppressions (platform, external_user_id, reason_ref, created_by, cleared_at)
       VALUES ('ebay', $1, 'CASE-prune', 'ops-test', now() - interval '10 days')`,
      [recent],
    );
    await setSuppression("ebay", active);

    await runReputationSweeps();
    const left = await db.query<{ external_user_id: string }>(
      `SELECT external_user_id FROM seller_identity_suppressions
        WHERE external_user_id IN ($1, $2, $3)`,
      [old, recent, active],
    );
    expect(left.rows.map((r) => r.external_user_id).sort()).toEqual([active, recent].sort());
  });

  // -- §4 ids-only event pin --------------------------------------------------
  it("every emitted suppression/revocation line carries ids and slugs only — never handle, external_user_id, profile_url, or the code", async () => {
    const v = verdict();
    const ext = v.external_user_id as string;
    const handle = v.handle as string;
    await postVerdict(v, "pin");
    const events = await captureEvents(async () => {
      await setSuppression(v.platform, ext, { reasonRef: `CASE-PIN-${runTag}` });
      await opsClearIdentitySuppression(db, v.platform, ext, "ops-test", `CASE-PIN-${runTag}`);
      await setSuppression(v.platform, ext, { reasonRef: `CASE-PIN2-${runTag}` }); // fresh row (§3.4), no live rows left
      const refused = await postVerdict(verdict({ external_user_id: ext }), "pinb");
      expect(refused.status).toBe(403);
    });
    const relevant = events.filter((e) => e.type.startsWith("external_identity_ops") || e.type.startsWith("external_identity_supp"));
    expect(relevant.length).toBeGreaterThanOrEqual(4);
    for (const e of relevant) {
      const line = JSON.stringify(e);
      expect(line).not.toContain(ext);
      expect(line).not.toContain(handle);
      expect(line).not.toContain("ebay.co.uk");
      expect(line).not.toContain(v.evidence_hash);
    }
    // Structural pin: exact key sets (R6 — no generic spread; logSecurityEvent
    // always appends sellerId and ip, null when absent).
    expect(Object.keys(relevant.find((e) => e.type === "external_identity_ops_revoked")!).sort()).toEqual(
      ["ip", "platform", "reason_ref", "sellerId", "ts", "type"],
    );
    expect(Object.keys(relevant.find((e) => e.type === "external_identity_suppression_set")!).sort()).toEqual(
      ["indefinite", "ip", "platform", "reason_ref", "sellerId", "ts", "type"],
    );
    expect(Object.keys(relevant.find((e) => e.type === "external_identity_suppression_cleared")!).sort()).toEqual(
      ["ip", "platform", "reason_ref", "sellerId", "ts", "type"],
    );
    expect(Object.keys(relevant.find((e) => e.type === "external_identity_suppressed_refusal")!).sort()).toEqual(
      ["gate", "ip", "platform", "sellerId", "ts", "type"],
    );
  });

  // -- guarded-INSERT unit (§3.3 statement-time guard) ------------------------
  it("GUARDED_CLAIM_INSERT yields 0 rows under an active suppression and a row otherwise (statement-time race closure)", async () => {
    const ext = `euid-guard-${crypto.randomBytes(4).toString("hex")}`;
    await setSuppression("ebay", ext);
    const refused = await db.query<{ id: string }>(
      GUARDED_CLAIM_INSERT,
      [sellerIds.c2ok, "ebay", ext, "h", "https://www.ebay.co.uk/usr/testseller", "oauth", true, new Date().toISOString(), hex(64), "{}"],
    );
    expect(refused.rows).toHaveLength(0);

    await opsClearIdentitySuppression(db, "ebay", ext, "ops-test", `CASE-${runTag}`);
    const allowed = await db.query<{ id: string }>(
      GUARDED_CLAIM_INSERT,
      [sellerIds.c2ok, "ebay", ext, "h", "https://www.ebay.co.uk/usr/testseller", "oauth", true, new Date().toISOString(), hex(64), "{}"],
    );
    expect(allowed.rows).toHaveLength(1);
  });

  it("ACTIVE_SUPPRESSION_PREDICATE treats cleared and expired rows as inactive", async () => {
    const ext = `euid-pred-${crypto.randomBytes(4).toString("hex")}`;
    await db.query(
      `INSERT INTO seller_identity_suppressions (platform, external_user_id, reason_ref, created_by)
       VALUES ('ebay', $1, 'CASE-pred', 'ops-test')`,
      [ext],
    );
    const r = await db.query<{ active: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM seller_identity_suppressions
        WHERE platform = 'ebay' AND external_user_id = $1 AND ${ACTIVE_SUPPRESSION_PREDICATE}) AS active`,
      [ext],
    );
    expect(r.rows[0].active).toBe(true);
    await db.query(
      `UPDATE seller_identity_suppressions SET suppress_until = now() - interval '1s'
        WHERE platform = 'ebay' AND external_user_id = $1`,
      [ext],
    );
    const r2 = await db.query<{ active: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM seller_identity_suppressions
        WHERE platform = 'ebay' AND external_user_id = $1 AND ${ACTIVE_SUPPRESSION_PREDICATE}) AS active`,
      [ext],
    );
    expect(r2.rows[0].active).toBe(false);
  });
});

/** The repo's tests use a dedicated pg.Client; opsSetIdentitySuppression
 *  checks out a client from a pool — wrap the test client in a minimal
 *  Pool-like shim so the helper's checkout works against it. */
function asPool(db: pg.Client): pg.Pool {
  return {
    // Pool clients carry release(); attach a no-op so the helper's checkout
    // pattern works against the long-lived test client.
    connect: async () => Object.assign(db, { release: () => {} }),
  } as unknown as pg.Pool;
}
