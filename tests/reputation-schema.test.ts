// External seller reputation — DDL guard regression (THI-859; S1 spec THI-857
// rev 2 §4.2 + S3 delta THI-4064 rev 2 Δ6/Δ7, rollout PR 2). Proves the
// reputation schema loads on a live database and re-applies idempotently,
// every CHECK fires on its illegal shape (D5 platform↔verification pairing,
// status enum without `pending`), both partial unique invariants hold
// (D3/T5 one live claim per external identity; review A3 one identity per
// (seller, platform)), the Δ7 `external_ids` column lands with its default,
// snapshot NOT NULLs behave, and the sellers→identities→snapshots FK chain
// cascades as the spec states (T8). DB-backed, skip-guarded without
// Postgres (CI runs it); applies db/schema.sql itself — all statements are
// idempotent CREATE ... IF NOT EXISTS.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

describe.skipIf(!available)("reputation schema — DDL guards (THI-859 spec §4.2, delta Δ6/Δ7)", () => {
  let db: pg.Client;
  const runTag = crypto.randomBytes(4).toString("hex");
  let sellerId = "";

  // Per-test extra seller; upsert so repeat calls reuse the same row.
  async function ensureSeller(email: string): Promise<string> {
    await db.query(
      `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', $2)
       ON CONFLICT (email) DO NOTHING`,
      [email, "Reputation Schema Test Shop"],
    );
    const s = await db.query<{ id: string }>(`SELECT id FROM sellers WHERE email = $1`, [email]);
    return s.rows[0].id;
  }

  async function insertIdentity(
    over: Record<string, unknown> = {},
    email?: string,
  ): Promise<string> {
    const sid = email ? await ensureSeller(email) : sellerId;
    const row = {
      seller_id: sid,
      platform: "vinted",
      external_user_id: `ext-${runTag}-0`,
      handle: `shop-${runTag}`,
      profile_url: "https://www.vinted.it/member/1",
      verified_via: "about_code",
      status: "verified",
      verified_at: new Date(),
      evidence_hash: "aa".repeat(32),
      ...over,
    };
    const r = await db.query<{ id: string }>(
      `INSERT INTO seller_external_identities
         (seller_id, platform, external_user_id, handle, profile_url, verified_via, status,
          verified_at, evidence_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [row.seller_id, row.platform, row.external_user_id, row.handle, row.profile_url,
       row.verified_via, row.status, row.verified_at, row.evidence_hash],
    );
    return r.rows[0].id;
  }

  async function insertSnapshot(identityId: string, over: Record<string, unknown> = {}): Promise<void> {
    const row = {
      score_native: "4.900",
      score_scale: "5.000",
      positive_pct: "98.40",
      review_count: 12,
      member_since: null,
      captured_at: new Date(),
      source_payload_hash: "bb".repeat(32),
      ...over,
    };
    await db.query(
      `INSERT INTO reputation_snapshots
         (identity_id, score_native, score_scale, positive_pct, review_count, member_since,
          captured_at, source_payload_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [identityId, row.score_native, row.score_scale, row.positive_pct, row.review_count,
       row.member_since, row.captured_at, row.source_payload_hash],
    );
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));
    const s = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', $2) RETURNING id`,
      [`thi859-${runTag}@example.test`, "Reputation Schema Test Shop"],
    );
    sellerId = s.rows[0].id;
  });

  afterAll(async () => {
    // Snapshots cascade; identities cascade; delete explicitly anyway.
    await db.query(
      `DELETE FROM reputation_snapshots WHERE identity_id IN
         (SELECT id FROM seller_external_identities WHERE seller_id = $1)`,
      [sellerId],
    );
    await db.query(`DELETE FROM seller_external_identities WHERE seller_id = $1`, [sellerId]);
    await db.query(`DELETE FROM sellers WHERE email LIKE $1`, [`thi859-${runTag}%`]);
    await db.end();
  });

  it("schema re-applies idempotently and both tables exist with Δ7 defaulted", async () => {
    // Idempotency (delta §9: fresh + legacy apply) — re-running the whole
    // schema.sql must not error; on this DB it is the second apply.
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));
    const id = await insertIdentity({ external_user_id: `ext-${runTag}-dflt` });
    const col = await db.query<{ external_ids: unknown }>(
      `SELECT external_ids FROM seller_external_identities WHERE id = $1`,
      [id],
    );
    expect(col.rows[0].external_ids).toEqual({}); // Δ7 default
    await db.query(`DELETE FROM seller_external_identities WHERE id = $1`, [id]);
  });

  it.each([
    ["vinted with about_code", "vinted", "about_code"],
    ["ebay with oauth", "ebay", "oauth"],
  ])("accepts %s (D5 pairing)", async (_label, platform, verifiedVia) => {
    const id = await insertIdentity({
      platform,
      verified_via: verifiedVia,
      external_user_id: `ext-${runTag}-${platform}`,
    });
    expect(id).toBeTruthy();
    await db.query(`DELETE FROM seller_external_identities WHERE id = $1`, [id]);
  });

  it.each([
    ["vinted with oauth", "vinted", "oauth"],
    ["ebay with about_code", "ebay", "about_code"],
    ["unknown platform", "craigslist", "about_code"],
  ])("rejects %s (D5 pairing CHECK)", async (_label, platform, verifiedVia) => {
    await expect(
      insertIdentity({ platform, verified_via: verifiedVia, external_user_id: `ext-${runTag}-bad` }),
    ).rejects.toThrow();
  });

  it("rejects a pending status — rows are born verified (R4)", async () => {
    await expect(
      insertIdentity({ status: "pending", external_user_id: `ext-${runTag}-pending` }),
    ).rejects.toThrow();
  });

  it("enforces one live claim per external identity (D3/T5) and frees the slot on revoke", async () => {
    const ext = `ext-${runTag}-uniq`;
    const first = await insertIdentity({ external_user_id: ext });
    // Second live claim on the same external identity must fail.
    await expect(
      insertIdentity({ external_user_id: ext }, `thi859-b-${runTag}@example.test`),
    ).rejects.toThrow();
    // Takeover mechanics (§4.7): terminalize the first, then the slot frees.
    await db.query(`UPDATE seller_external_identities SET status = 'revoked' WHERE id = $1`, [first]);
    const second = await insertIdentity({ external_user_id: ext }, `thi859-b-${runTag}@example.test`);
    expect(second).toBeTruthy();
    // Terminal rows keep the audit row (no tombstone, no delete).
    const audit = await db.query<{ status: string }>(
      `SELECT status FROM seller_external_identities WHERE id = $1`,
      [first],
    );
    expect(audit.rows[0].status).toBe("revoked");
  });

  it("enforces at most one live identity per (seller, platform) (A3)", async () => {
    const id = await insertIdentity({ external_user_id: `ext-${runTag}-a3` });
    await expect(
      insertIdentity({ external_user_id: `ext-${runTag}-a3-other` }),
    ).rejects.toThrow();
    // Same seller, other platform is fine (no badge-wall exception for vinted+ebay).
    const other = await insertIdentity({
      platform: "ebay",
      verified_via: "oauth",
      external_user_id: `ext-${runTag}-a3-ebay`,
    });
    expect(other).toBeTruthy();
    await db.query(`DELETE FROM seller_external_identities WHERE id IN ($1,$2)`, [id, other]);
  });

  it("snapshots: review_count defaults to 0; captured_at and source_payload_hash are mandatory (D4)", async () => {
    const id = await insertIdentity({ external_user_id: `ext-${runTag}-snap` });
    await db.query(
      `INSERT INTO reputation_snapshots (identity_id, captured_at, source_payload_hash)
       VALUES ($1,$2,$3)`,
      [id, new Date(), "bb".repeat(32)],
    );
    const row = await db.query<{ review_count: number }>(
      `SELECT review_count FROM reputation_snapshots WHERE identity_id = $1`,
      [id],
    );
    expect(row.rows[0].review_count).toBe(0); // review_count DEFAULT 0
    await expect(
      db.query(
        `INSERT INTO reputation_snapshots (identity_id, source_payload_hash) VALUES ($1,$2)`,
        [id, "cc".repeat(32)],
      ),
    ).rejects.toThrow(); // captured_at missing
    await expect(
      db.query(
        `INSERT INTO reputation_snapshots (identity_id, captured_at) VALUES ($1,$2)`,
        [id, new Date()],
      ),
    ).rejects.toThrow(); // source_payload_hash missing
    await db.query(`DELETE FROM seller_external_identities WHERE id = $1`, [id]);
  });

  it("seller deletion cascades through identities and snapshots (T8)", async () => {
    const cascadeEmail = `thi859-c-${runTag}@example.test`;
    const id = await insertIdentity({ external_user_id: `ext-${runTag}-casc` }, cascadeEmail);
    await insertSnapshot(id);
    const s = await db.query<{ id: string }>(
      `SELECT id FROM sellers WHERE email = $1`,
      [cascadeEmail],
    );
    await db.query(`DELETE FROM sellers WHERE id = $1`, [s.rows[0].id]);
    const snaps = await db.query(`SELECT 1 FROM reputation_snapshots WHERE identity_id = $1`, [id]);
    expect(snaps.rowCount).toBe(0);
    const ids = await db.query(`SELECT 1 FROM seller_external_identities WHERE id = $1`, [id]);
    expect(ids.rowCount).toBe(0);
  });
});

// T1 containment amendment (THI-858; spec rev 4 Part III §3.2 — DDL guards):
// the ops-held suppression table pins its platform CHECK to the
// ReputationPlatform union (RC3), bounds reason_ref (RC3), and enforces at
// most one ACTIVE suppression per (platform, external_user_id) — the slot
// frees on clear, and re-suppression inserts a fresh row (§3.4 upsert shape).
describe.skipIf(!available)("reputation schema — suppression DDL guards (Part III §3.2)", () => {
  let db: pg.Client;
  const runTag2 = crypto.randomBytes(4).toString("hex");

  async function insertSuppression(over: Record<string, unknown> = {}): Promise<string> {
    const row = {
      platform: "vinted",
      external_user_id: `ext-${runTag2}-s0`,
      reason_ref: `case-${runTag2}`,
      suppress_until: null as string | null,
      created_by: "ops-actor-1",
      ...over,
    };
    const r = await db.query<{ id: string }>(
      `INSERT INTO seller_identity_suppressions
         (platform, external_user_id, reason_ref, suppress_until, created_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [row.platform, row.external_user_id, row.reason_ref, row.suppress_until, row.created_by],
    );
    return r.rows[0].id;
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));
  });

  afterAll(async () => {
    await db.query(`DELETE FROM seller_identity_suppressions WHERE external_user_id LIKE $1`,
      [`ext-${runTag2}-%`]);
    await db.end();
  });

  it("lands with defaults and re-applies idempotently", async () => {
    const id = await insertSuppression({ external_user_id: `ext-${runTag2}-dflt` });
    const row = await db.query<{ cleared_at: string | null; cleared_by: string | null }>(
      `SELECT cleared_at, cleared_by FROM seller_identity_suppressions WHERE id = $1`, [id]);
    expect(row.rows[0].cleared_at).toBeNull();
    expect(row.rows[0].cleared_by).toBeNull();
    await db.query(`DELETE FROM seller_identity_suppressions WHERE id = $1`, [id]);
  });

  it.each(["wallapop", "craigslist", ""])(
    "rejects a platform outside the ReputationPlatform union (RC3): %s",
    async (platform) => {
      await expect(
        insertSuppression({ platform, external_user_id: `ext-${runTag2}-plat` }),
      ).rejects.toThrow();
    },
  );

  it.each(["", "x".repeat(129)])(
    "rejects an out-of-bounds reason_ref (RC3 length bound): %s",
    async (reason) => {
      await expect(
        insertSuppression({ reason_ref: reason, external_user_id: `ext-${runTag2}-reason` }),
      ).rejects.toThrow();
    },
  );

  it("accepts the boundary reason_ref of exactly 128 chars", async () => {
    const id = await insertSuppression({
      reason_ref: "x".repeat(128),
      external_user_id: `ext-${runTag2}-reason-ok`,
    });
    expect(id).toBeTruthy();
    await db.query(`DELETE FROM seller_identity_suppressions WHERE id = $1`, [id]);
  });

  it("enforces at most one active suppression per identity; clear frees the slot (§3.4)", async () => {
    const ext = `ext-${runTag2}-uniq`;
    const first = await insertSuppression({ external_user_id: ext });
    // Second active row on the same identity must fail (partial unique).
    await expect(insertSuppression({ external_user_id: ext, reason_ref: `case-2-${runTag2}` }))
      .rejects.toThrow();
    // Suppressing a different platform for the same external id is independent.
    const otherPlatform = await insertSuppression({
      platform: "ebay",
      external_user_id: ext,
      reason_ref: `case-3-${runTag2}`,
    });
    expect(otherPlatform).toBeTruthy();
    // Clear the first: the slot frees and a re-suppression is a fresh row (§3.4).
    await db.query(
      `UPDATE seller_identity_suppressions SET cleared_at = now(), cleared_by = 'ops-actor-2'
        WHERE id = $1`, [first],
    );
    const resuppressed = await insertSuppression({ external_user_id: ext, reason_ref: `case-4-${runTag2}` });
    expect(resuppressed).not.toBe(first);
    // History: three rows for the vinted identity — one cleared, two… only one active.
    const rows = await db.query(
      `SELECT id, cleared_at FROM seller_identity_suppressions
        WHERE platform = 'vinted' AND external_user_id = $1`, [ext],
    );
    expect(rows.rowCount).toBe(2);
    const active = rows.rows.filter((r: { cleared_at: string | null }) => r.cleared_at === null);
    expect(active).toHaveLength(1);
    await db.query(
      `DELETE FROM seller_identity_suppressions WHERE (platform = 'vinted' AND external_user_id = $1)
        OR id = $2`, [ext, otherPlatform],
    );
  });

  it("keeps suppress_until NULL indefinite and accepts a bounded expiry", async () => {
    const id = await insertSuppression({
      suppress_until: new Date(Date.now() + 86_400_000),
      external_user_id: `ext-${runTag2}-until`,
    });
    expect(id).toBeTruthy();
    await db.query(`DELETE FROM seller_identity_suppressions WHERE id = $1`, [id]);
  });
});
