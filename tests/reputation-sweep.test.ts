// Reputation retention sweeps (spec docs/specs/external-seller-reputation.md
// rev 4, S1 §4.9 R5 + S3 §8 PR-5): K=10 snapshot cap per identity, terminal
// (revoked/unlinked) identity rows pruned at 180 d with their snapshots via
// cascade. Each rule deletes only what is past its window / beyond the cap
// and keeps everything live. Requires Postgres.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import pg from "pg";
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

describe.skipIf(!available)("reputation retention sweeps (§4.9 R5, K=10)", () => {
  let db: pg.Client;
  const runTag = crypto.randomBytes(4).toString("hex");
  // A3 (§4.2): at most one live identity per (seller, platform) — so every
  // fixture identity gets its own seller. Each entry pairs a created seller
  // with the identity planted for it.
  let fixtures: { sellerId: string; identityId: string }[] = [];
  // 12-snapshot identity → keep newest 10, prune the 2 oldest.
  let overflowId: string;
  let oldestSnapshotIds: string[];
  // Exactly 10 snapshots → nothing pruned.
  let atCapId: string;
  // Terminal rows: unlinked 200 d old (prune), unlinked 100 d (keep),
  // revoked 190 d (prune), verified but 400 d old (keep — live statuses
  // never age out), revoked 100 d (keep).
  let staleUnlinkedId: string;
  let freshUnlinkedId: string;
  let staleRevokedId: string;
  let oldVerifiedId: string;
  let freshRevokedId: string;

  async function insertIdentity(
    status: "verified" | "revoked" | "unlinked",
    updatedAgeDays: number,
    externalUserIdSuffix: string,
  ): Promise<{ sellerId: string; identityId: string }> {
    const seller = await db.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name) VALUES ($1, 'Rep Sweep Tester') RETURNING id`,
      [`thg_repsweep_${runTag}_${externalUserIdSuffix}`],
    );
    const row = await db.query<{ id: string }>(
      `INSERT INTO seller_external_identities
         (seller_id, platform, external_user_id, handle, profile_url,
          verified_via, status, verified_at, last_refreshed_at, evidence_hash,
          created_at, updated_at)
       VALUES ($1, 'vinted', $2, 'sweep-handle', 'https://vinted.example/members/sweep',
               'about_code', $3, now() - interval '300 days', now() - interval '10 days',
               $4, now() - interval '300 days', now() - ($5 || ' days')::interval)
       RETURNING id`,
      [
        seller.rows[0].id,
        `sweep_uid_${runTag}_${externalUserIdSuffix}`,
        status,
        crypto.randomBytes(32).toString("hex"),
        String(updatedAgeDays),
      ],
    );
    return { sellerId: seller.rows[0].id, identityId: row.rows[0].id };
  }

  async function insertSnapshots(identityId: string, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const row = await db.query<{ id: string }>(
        `INSERT INTO reputation_snapshots
           (identity_id, score_native, score_scale, positive_pct, review_count,
            captured_at, source_payload_hash)
         VALUES ($1, 4.900, 5.000, 98.60, $2, now() - ($3 || ' days')::interval, $4)
         RETURNING id`,
        [identityId, 1000 + i, String(i), crypto.randomBytes(32).toString("hex")],
      );
      ids.push(row.rows[0].id);
    }
    return ids;
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();

    const planted = async (
      status: "verified" | "revoked" | "unlinked",
      ageDays: number,
      tag: string,
      snapshotCount: number,
    ): Promise<{ sellerId: string; identityId: string; snapshotIds: string[] }> => {
      const ids = await insertIdentity(status, ageDays, tag);
      const snapshotIds = await insertSnapshots(ids.identityId, snapshotCount);
      fixtures.push(ids);
      return { ...ids, snapshotIds };
    };

    const overflow = await planted("verified", 1, "overflow", 12);
    overflowId = overflow.identityId;
    // Inserted i days ago for i = 0..11 → oldest two are i = 11, 10.
    oldestSnapshotIds = overflow.snapshotIds.slice(10);

    atCapId = (await planted("verified", 2, "atcap", 10)).identityId;
    staleUnlinkedId = (await planted("unlinked", 200, "staleunlink", 3)).identityId;
    freshUnlinkedId = (await planted("unlinked", 100, "freshunlink", 2)).identityId;
    staleRevokedId = (await planted("revoked", 190, "stalerevoke", 2)).identityId;
    freshRevokedId = (await planted("revoked", 100, "freshrevoke", 0)).identityId;
    oldVerifiedId = (await planted("verified", 400, "oldverified", 1)).identityId;
  });

  afterAll(async () => {
    const ids = fixtures.map((f) => f.sellerId);
    if (ids.length > 0) await db.query(`DELETE FROM sellers WHERE id = ANY($1::uuid[])`, [ids]);
    await db.end();
  });

  it("prunes snapshot overflow beyond K=10 but never below it", async () => {
    await runReputationSweeps();

    const kept = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM reputation_snapshots WHERE identity_id = $1`,
      [overflowId],
    );
    expect(Number(kept.rows[0].n)).toBe(10);

    const pruned = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM reputation_snapshots WHERE id = ANY($1::uuid[])`,
      [oldestSnapshotIds],
    );
    expect(Number(pruned.rows[0].n)).toBe(0);
  });

  it("keeps an identity sitting exactly at the K=10 cap", async () => {
    const kept = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM reputation_snapshots WHERE identity_id = $1`,
      [atCapId],
    );
    expect(Number(kept.rows[0].n)).toBe(10);
  });

  it("prunes terminal rows past 180 d together with their snapshots, keeps younger ones", async () => {
    await runReputationSweeps();

    const gone = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM seller_external_identities WHERE id = ANY($1::uuid[])`,
      [[staleUnlinkedId, staleRevokedId]],
    );
    expect(Number(gone.rows[0].n)).toBe(0);

    // Snapshots went with the rows via ON DELETE CASCADE.
    const orphaned = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM reputation_snapshots WHERE identity_id = $1`,
      [staleUnlinkedId],
    );
    expect(Number(orphaned.rows[0].n)).toBe(0);

    const kept = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM seller_external_identities WHERE id = ANY($1::uuid[])`,
      [[freshUnlinkedId, freshRevokedId, oldVerifiedId]],
    );
    expect(Number(kept.rows[0].n)).toBe(3);

    // A live (verified) row never ages out of the terminal rule, however old.
    const oldVerifiedSnapshots = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM reputation_snapshots WHERE identity_id = $1`,
      [oldVerifiedId],
    );
    expect(Number(oldVerifiedSnapshots.rows[0].n)).toBe(1);
  });

  it("is idempotent — a second run changes nothing", async () => {
    const sellerIds = fixtures.map((f) => f.sellerId);
    const countAll = async () => {
      const r = await db.query<{ identities: string; snapshots: string }>(
        `SELECT
           (SELECT count(*) FROM seller_external_identities WHERE seller_id = ANY($1::uuid[])) AS identities,
           (SELECT count(*) FROM reputation_snapshots s
              JOIN seller_external_identities i ON i.id = s.identity_id
              WHERE i.seller_id = ANY($1::uuid[])) AS snapshots`,
        [sellerIds],
      );
      return r.rows[0];
    };
    const before = await countAll();
    await runReputationSweeps();
    const after = await countAll();
    expect(after).toEqual(before);
  });
});
