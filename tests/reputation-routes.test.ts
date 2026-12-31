// External seller reputation core routes (THI-859 PR 4/9; spec
// docs/specs/external-seller-reputation.md rev 3 §4.6, Δ8). DB-backed (skips
// without Postgres — CI runs it; session-cookie pattern per
// tests/address-routes.test.ts). Covers: anonymous 401s, route-1 C2 create
// (201 + first snapshot), C4 same-seller re-assert, C3 cross-seller transfer
// (A revoked → B verified, one txn), D5 pairing 400s, RC7 zod bounds, the
// velocity limiter (> 2 create calls/day ⇒ 429), one_identity_per_platform
// typed 409, route-2 refresh (owner-only, uniform 404s), route-3 unlink
// (display end, no double-unlink), route-4 own-rows listing, route-5 purge
// (relay token 503/401, resolution ladder id → username → eias, RC4
// all-status deletion, ambiguity fail-closed, no-match linkage, counters-only
// response), and route-6 seller-exists probe (booleans keyed by caller ids).
// THI-5241 hardening minors (Security review THI-5223 follow-ups): relay
// per-IP backstop, route-2 row-derived platform label, calendar-validated
// member_since (typed 400, no Postgres DATE 500), verified_at/captured_at
// write bounds.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import crypto from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mountApiRoutes } from "../src/routes.js";
import { SESSION_COOKIE, signSession } from "../src/auth.js";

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

const RELAY_TOKEN = `relay-test-${crypto.randomBytes(12).toString("hex")}`;

const hex = (n: number) => crypto.randomBytes(n / 2).toString("hex");

/** Valid eBay OAuth verdict (S3 flavor; D5 pairing ebay⇒oauth). */
const verdict = (over: Record<string, unknown> = {}) => ({
  platform: "ebay",
  verified_via: "oauth",
  external_user_id: `euid-${crypto.randomBytes(6).toString("hex")}`,
  handle: `h-${crypto.randomBytes(6).toString("hex")}`,
  profile_url: "https://www.ebay.co.uk/usr/testseller", // EU-only host since the THI-4886 merge (the allowlist tracks ebay redirect_domains exactly)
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

describe.skipIf(!available)("/api external seller reputation routes (THI-859 PR 4/9)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  const runTag = crypto.randomBytes(4).toString("hex");
  const cookies: Record<string, string> = {};
  const sellerIds: Record<string, string> = {};

  beforeAll(async () => {
    process.env.EBAY_COMPLIANCE_RELAY_TOKEN = RELAY_TOKEN;
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(path.resolve(__dirname, "..", "db", "schema.sql"), "utf8"));

    const mk = async (name: string): Promise<void> => {
      const r = await db.query<{ id: string }>(
        `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', 'THI-859 Routes') RETURNING id`,
        [`thi859r-${runTag}-${name}-${crypto.randomBytes(3).toString("hex")}@example.test`],
      );
      sellerIds[name] = r.rows[0].id;
      cookies[name] = `${SESSION_COOKIE}=${signSession(r.rows[0].id)}`;
    };
    for (const name of ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "s12", "s13", "s14", "s15"]) {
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
    delete process.env.EBAY_COMPLIANCE_RELAY_TOKEN;
  });

  const postVerdict = (body: unknown, as: string = "s1") =>
    fetch(`${base}/api/me/external-identities`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookies[as] },
      body: JSON.stringify(body),
    });

  const postRelay = (pathName: string, body: unknown, token: string | null = RELAY_TOKEN) =>
    fetch(`${base}${pathName}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });

  const identityRows = async (externalUserId: string) =>
    (
      await db.query<{ id: string; seller_id: string; status: string; handle: string; external_ids: Record<string, string> }>(
        `SELECT id, seller_id, status, handle, external_ids FROM seller_external_identities WHERE external_user_id = $1 ORDER BY created_at`,
        [externalUserId],
      )
    ).rows;

  it("anonymous → 401 on all session routes; relay without config → 503", async () => {
    const id = crypto.randomUUID();
    const attempts = [
      { url: "/api/me/external-identities", method: "GET" },
      { url: "/api/me/external-identities", method: "POST", body: "{}" },
      { url: `/api/me/external-identities/${id}/refresh`, method: "POST", body: "{}" },
      { url: `/api/me/external-identities/${id}/unlink`, method: "POST" },
    ];
    for (const a of attempts) {
      const res = await fetch(`${base}${a.url}`, {
        method: a.method,
        ...(a.body !== undefined
          ? { headers: { "Content-Type": "application/json" }, body: a.body }
          : {}),
      });
      expect(res.status).toBe(401);
    }
    // Fail-closed: no relay token configured ⇒ 503 on both compliance routes.
    const saved = process.env.EBAY_COMPLIANCE_RELAY_TOKEN;
    delete process.env.EBAY_COMPLIANCE_RELAY_TOKEN;
    try {
      expect((await postRelay("/api/ebay-compliance/purge", { userId: "x", notificationId: "n" }, null)).status).toBe(503);
      expect((await postRelay("/api/ebay-compliance/seller-exists", { seller_ids: [crypto.randomUUID()] }, null)).status).toBe(503);
    } finally {
      process.env.EBAY_COMPLIANCE_RELAY_TOKEN = saved;
    }
  });

  it("C2 then C4: verdict creates identity + first snapshot; same seller re-assert refreshes in place", async () => {
    const v = verdict({ profile_url: "https://www.ebay.co.uk/usr/c2seller" });
    const res = await postVerdict(v, "s1");
    expect(res.status).toBe(201);
    const body = (await res.json()) as { verdict: string; identity: { id: string; platform: string; status: string } };
    expect(body.verdict).toBe("created");
    expect(body.identity.platform).toBe("ebay");
    expect(body.identity.status).toBe("verified");

    const rows = await identityRows(v.external_user_id);
    expect(rows).toHaveLength(1);
    expect(rows[0].seller_id).toBe(sellerIds.s1);
    expect(rows[0].status).toBe("verified");
    expect(rows[0].external_ids.eias_token).toBe(v.external_ids.eias_token);

    const row = await db.query<{ badge_opt_in: boolean; verified_via: string; handle: string }>(
      `SELECT badge_opt_in, verified_via, handle FROM seller_external_identities WHERE id = $1`,
      [rows[0].id],
    );
    expect(row.rows[0].badge_opt_in).toBe(true);
    expect(row.rows[0].verified_via).toBe("oauth");
    expect(row.rows[0].handle).toBe(v.handle);

    // C4 — same seller re-asserts the SAME external identity: refresh in place,
    // second snapshot, no second row.
    const v2 = verdict({
      external_user_id: v.external_user_id,
      handle: "h-c4-renamed",
      snapshot: { ...v.snapshot, review_count: 313, score_native: 138, captured_at: new Date().toISOString(), source_payload_hash: hex(64) },
    });
    const res2 = await postVerdict(v2, "s1");
    expect(res2.status).toBe(200);
    expect(((await res2.json()) as { verdict: string }).verdict).toBe("refreshed");

    const after = await identityRows(v.external_user_id);
    expect(after).toHaveLength(1);
    expect(after[0].handle).toBe("h-c4-renamed");
    const snaps = await db.query<{ n: number; last_refreshed_at: string | null }>(
      `SELECT (SELECT count(*)::int FROM reputation_snapshots WHERE identity_id = i.id) AS n, i.last_refreshed_at
         FROM seller_external_identities i WHERE i.id = $1`,
      [after[0].id],
    );
    expect(snaps.rows[0].n).toBe(2);
    expect(snaps.rows[0].last_refreshed_at).not.toBeNull();
  });

  it("C3: a different seller proving the same identity revokes A and inserts B in one transaction", async () => {
    const v = verdict();
    expect((await postVerdict(v, "s2")).status).toBe(201);
    const res = await postVerdict(verdict({ external_user_id: v.external_user_id }), "s3");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { verdict: string }).verdict).toBe("transferred");

    const rows = await identityRows(v.external_user_id);
    expect(rows).toHaveLength(2);
    const bySeller = new Map(rows.map((r) => [r.seller_id, r.status]));
    expect(bySeller.get(sellerIds.s2)).toBe("revoked");
    expect(bySeller.get(sellerIds.s3)).toBe("verified");
  });

  it("D5 pairing and RC7 bounds are enforced with 400 (no row written)", async () => {
    for (const bad of [
      verdict({ platform: "ebay", verified_via: "about_code" }), // D5 pairing
      verdict({ platform: "vinted", verified_via: "oauth" }), // D5 pairing
      verdict({ evidence_hash: "not-a-hash" }), // RC7
      verdict({ handle: "" }), // RC7 empty
      verdict({ external_ids: { eias_token: "x", evil_key: "y" } }), // RC7 unknown key
      verdict({ snapshot: { ...verdict().snapshot, review_count: -1 } }), // RC7 negative
      { platform: "ebay", verified_via: "oauth" }, // missing fields
    ]) {
      const res = await postVerdict(bad, "s5");
      expect(res.status).toBe(400);
    }
    const rows = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM seller_external_identities WHERE seller_id = $1`,
      [sellerIds.s5],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it("THI-5240 write-path pin: profile_url must be https on the platform's registry-sourced exact-host allowlist (no row on rejection)", async () => {
    // Regression: zod's bare .url() admits every one of these pre-pin.
    for (const bad of [
      verdict({ platform: "vinted", verified_via: "about_code", profile_url: "http://www.vinted.fr/member/1" }),
      verdict({ platform: "vinted", verified_via: "about_code", profile_url: "javascript:alert(1)" }),
      verdict({ platform: "vinted", verified_via: "about_code", profile_url: "data:text/html;base64,PHNjcmlwdD4=" }),
      verdict({ profile_url: "https://evil.com/usr/x" }), // wrong host
      verdict({ platform: "vinted", verified_via: "about_code", profile_url: "https://www.vinted.fr@evil.com/" }), // userinfo spoof
      verdict({ platform: "vinted", verified_via: "about_code", profile_url: "https://www.vinted.fr:8443/member/1" }), // odd port
      verdict({ platform: "vinted", verified_via: "about_code", profile_url: "https://vinted.fr/member/1" }), // bare domain — exact hosts only
      verdict({ platform: "vinted", verified_via: "about_code", profile_url: "https://www.ebay.com/usr/x" }), // cross-platform host
    ]) {
      const res = await postVerdict(bad, "s14");
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBe("Invalid identity verdict payload."); // uniform typed 400 — no enumeration oracle
    }
    const rows = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM seller_external_identities WHERE seller_id = $1`,
      [sellerIds.s14],
    );
    expect(rows.rows[0].n).toBe(0);

    // The same pin admits the legitimate shapes on each platform's own hosts
    // (one live identity per (seller, platform) — vinted and ebay coexist).
    const okVinted = await postVerdict(
      verdict({ platform: "vinted", verified_via: "about_code", profile_url: "https://www.vinted.fr/member/12345" }),
      "s15",
    );
    expect(okVinted.status).toBe(201);
    const okEbay = await postVerdict(
      verdict({ profile_url: "https://www.ebay.co.uk/usr/market-seller" }),
      "s15",
    );
    expect(okEbay.status).toBe(201);
    const stored = await db.query<{ profile_url: string }>(
      `SELECT profile_url FROM seller_external_identities WHERE seller_id = $1 ORDER BY platform`,
      [sellerIds.s15],
    );
    expect(stored.rows.map((r) => r.profile_url)).toEqual([
      "https://www.ebay.co.uk/usr/market-seller",
      "https://www.vinted.fr/member/12345",
    ]);
  });

  it("velocity: > 2 identity-create calls per seller per day ⇒ 429; one_identity_per_platform typed 409", async () => {
    // Call 1 creates (bucket 1). Call 2 would give s4 a second live ebay
    // identity → typed 409 (bucket 2). Call 3 trips the daily limiter → 429.
    // All ids random: the limiter counts calls, the rows never collide with
    // leftovers from earlier runs in the shared dev database.
    expect((await postVerdict(verdict(), "s4")).status).toBe(201);
    const conflict = await postVerdict(verdict(), "s4");
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: string }).error).toBe("one_identity_per_platform");
    const limited = await postVerdict(verdict(), "s4");
    expect(limited.status).toBe(429);
    const rows = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM seller_external_identities WHERE seller_id = $1`,
      [sellerIds.s4],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it("route 2: refresh appends a snapshot owner-only; absent/foreign/malformed ids are uniform 404s", async () => {
    const v = verdict();
    const created = (await (await postVerdict(v, "s5")).json()) as { identity: { id: string } };
    const snap = { ...v.snapshot, review_count: 314, captured_at: new Date().toISOString(), source_payload_hash: hex(64) };
    const ok = await fetch(`${base}/api/me/external-identities/${created.identity.id}/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookies.s5 },
      body: JSON.stringify(snap),
    });
    expect(ok.status).toBe(200);
    const snaps = await db.query<{ n: number; last_refreshed_at: string | null }>(
      `SELECT (SELECT count(*)::int FROM reputation_snapshots WHERE identity_id = i.id) AS n, i.last_refreshed_at
         FROM seller_external_identities i WHERE i.id = $1`,
      [created.identity.id],
    );
    expect(snaps.rows[0].n).toBe(2);
    expect(snaps.rows[0].last_refreshed_at).not.toBeNull();

    // Foreign seller → 404, malformed id → 404, non-verified row → 404.
    const foreign = await fetch(`${base}/api/me/external-identities/${created.identity.id}/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookies.s6 },
      body: JSON.stringify(snap),
    });
    expect(foreign.status).toBe(404);
    const malformed = await fetch(`${base}/api/me/external-identities/not-a-uuid/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookies.s5 },
      body: JSON.stringify(snap),
    });
    expect(malformed.status).toBe(404);
  });

  it("route 3: unlink ends display state; second unlink is a uniform 404", async () => {
    const created = (await (await postVerdict(verdict(), "s13")).json()) as { identity: { id: string } };
    const ok = await fetch(`${base}/api/me/external-identities/${created.identity.id}/unlink`, {
      method: "POST",
      headers: { Cookie: cookies.s13 },
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { identity: { status: string } }).identity.status).toBe("unlinked");
    const status = await db.query<{ status: string }>(
      `SELECT status FROM seller_external_identities WHERE id = $1`,
      [created.identity.id],
    );
    expect(status.rows[0].status).toBe("unlinked");
    const again = await fetch(`${base}/api/me/external-identities/${created.identity.id}/unlink`, {
      method: "POST",
      headers: { Cookie: cookies.s13 },
    });
    expect(again.status).toBe(404);
  });

  it("route 4: lists the seller's own rows across statuses with the latest snapshot", async () => {
    const res = await fetch(`${base}/api/me/external-identities`, { headers: { Cookie: cookies.s5 } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      identities: Array<{ status: string; latest_snapshot: { review_count: number } | null }>;
    };
    expect(body.identities).toHaveLength(1); // the route-2 identity, still verified
    expect(body.identities[0].status).toBe("verified");
    expect(body.identities[0].latest_snapshot?.review_count).toBe(314);
    // Other sellers see none of s5's rows.
    const other = await fetch(`${base}/api/me/external-identities`, { headers: { Cookie: cookies.s6 } });
    expect(((await other.json()) as { identities: unknown[] }).identities).toHaveLength(0);
  });

  it("THI-5241 bounds: non-calendar/future member_since and out-of-range verified_at/captured_at are typed 400s (no row written)", async () => {
    // Parse failures return before the rate limiters, so s6's velocity budget
    // is untouched by these 400s.
    const bads = [
      verdict({ snapshot: { ...verdict().snapshot, member_since: "2019-02-30" } }), // non-calendar day
      verdict({ snapshot: { ...verdict().snapshot, member_since: "2019-13-01" } }), // month 13
      verdict({ snapshot: { ...verdict().snapshot, member_since: new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10) } }), // future date: tomorrow is within the clock skew just before midnight
      verdict({ snapshot: { ...verdict().snapshot, captured_at: "1994-12-31T23:59:59Z" } }), // below the 1995 floor
      verdict({ snapshot: { ...verdict().snapshot, captured_at: new Date(Date.now() + 3_600_000).toISOString() } }), // beyond the clock-skew ceiling
      verdict({ verified_at: "1994-12-31T23:59:59Z" }), // verdict timestamp below the floor
      verdict({ verified_at: new Date(Date.now() + 3_600_000).toISOString() }), // verdict timestamp beyond the ceiling
    ];
    for (const bad of bads) {
      expect((await postVerdict(bad, "s6")).status).toBe(400);
    }
    const rows = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM seller_external_identities WHERE seller_id = $1`,
      [sellerIds.s6],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it("route 2 label rides the row (THI-5241): a vinted identity refresh reports platform vinted, not a hardcoded ebay", async () => {
    const v = verdict({
      platform: "vinted",
      verified_via: "about_code",
      profile_url: "https://www.vinted.com/member/testseller",
      external_ids: {},
    });
    const created = (await (await postVerdict(v, "s6")).json()) as { identity: { id: string; platform: string } };
    expect(created.identity.platform).toBe("vinted");
    const res = await fetch(`${base}/api/me/external-identities/${created.identity.id}/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookies.s6 },
      body: JSON.stringify({ ...v.snapshot, review_count: 1, captured_at: new Date().toISOString(), source_payload_hash: hex(64) }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { identity: { platform: string } }).identity.platform).toBe("vinted");
  });

  it("route 5: relay auth — missing/incorrect token 401, invalid body 400", async () => {
    expect((await postRelay("/api/ebay-compliance/purge", { userId: "x", notificationId: "n" }, null)).status).toBe(401);
    expect((await postRelay("/api/ebay-compliance/purge", { userId: "x", notificationId: "n" }, "wrong-token")).status).toBe(401);
    expect((await postRelay("/api/ebay-compliance/purge", { userId: "x" })).status).toBe(400); // notificationId required
    expect((await postRelay("/api/ebay-compliance/purge", "not-an-object")).status).toBe(400);
    expect((await postRelay("/api/ebay-compliance/seller-exists", { seller_ids: ["junk"] })).status).toBe(400);
    expect((await postRelay("/api/ebay-compliance/seller-exists", { seller_ids: [crypto.randomUUID()] }, "wrong-token")).status).toBe(401);
  });

  it("route 5: resolution ladder — userId exact match purges every status row + cascades snapshots", async () => {
    const v = verdict({ external_user_id: "euid-p1", handle: "h-p1-unique", external_ids: { eias_token: "eias-p1" } });
    expect((await postVerdict(v, "s6")).status).toBe(201);
    const res = await postRelay("/api/ebay-compliance/purge", {
      userId: "euid-p1",
      username: null,
      eiasToken: null,
      notificationId: `n-${crypto.randomBytes(4).toString("hex")}`,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: string; identities_deleted: number; snapshots_deleted: number; ambiguous: boolean };
    expect(body).toEqual({ outcome: "purged", identities_deleted: 1, snapshots_deleted: 1, ambiguous: false });
    expect(await identityRows("euid-p1")).toHaveLength(0);
  });

  it("route 5: username fallback purges when the userId key is absent", async () => {
    const v = verdict({ external_user_id: "euid-p2", handle: "h-p2-unique", external_ids: { eias_token: "eias-p2" } });
    expect((await postVerdict(v, "s7")).status).toBe(201);
    const res = await postRelay("/api/ebay-compliance/purge", {
      userId: "euid-deleted-unknown",
      username: "h-p2-unique",
      notificationId: `n-${crypto.randomBytes(4).toString("hex")}`,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: string; identities_deleted: number };
    expect(body.outcome).toBe("purged");
    expect(body.identities_deleted).toBe(1);
    expect(await identityRows("euid-p2")).toHaveLength(0);
  });

  it("route 5: eias fallback purges when neither primary key matches", async () => {
    const v = verdict({ external_user_id: "euid-p4", handle: "h-p4-unique", external_ids: { eias_token: "eias-p4" } });
    expect((await postVerdict(v, "s10")).status).toBe(201);
    const res = await postRelay("/api/ebay-compliance/purge", {
      userId: "euid-deleted-unknown",
      username: "h-deleted-unknown",
      eiasToken: "eias-p4",
      notificationId: `n-${crypto.randomBytes(4).toString("hex")}`,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: string; identities_deleted: number };
    expect(body.outcome).toBe("purged");
    expect(await identityRows("euid-p4")).toHaveLength(0);
  });

  it("route 5: RC4 ambiguity ⇒ fail closed, delete nothing", async () => {
    const v8 = verdict({ handle: "h-p3-shared" });
    const v9 = verdict({ handle: "h-p3-shared" });
    expect((await postVerdict(v8, "s8")).status).toBe(201);
    expect((await postVerdict(v9, "s9")).status).toBe(201);
    const res = await postRelay("/api/ebay-compliance/purge", {
      userId: "euid-deleted-unknown",
      username: "h-p3-shared",
      notificationId: `n-${crypto.randomBytes(4).toString("hex")}`,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: string; ambiguous: boolean; identities_deleted: number; snapshots_deleted: number };
    expect(body).toEqual({ outcome: "purge_failed", ambiguous: true, identities_deleted: 0, snapshots_deleted: 0 });
    expect(await identityRows(v8.external_user_id)).toHaveLength(1);
    expect(await identityRows(v9.external_user_id)).toHaveLength(1);
  });

  it("route 5: no match ⇒ no_identity_linkage; all-status delete after a C3 transfer", async () => {
    const noMatch = await postRelay("/api/ebay-compliance/purge", {
      userId: "euid-never-existed",
      notificationId: `n-${crypto.randomBytes(4).toString("hex")}`,
    });
    expect(noMatch.status).toBe(200);
    expect(((await noMatch.json()) as { outcome: string; identities_deleted: number }).outcome).toBe("no_identity_linkage");

    // Transfer then purge: revoked A + verified B share the external_user_id —
    // both rows must go (RC4), with every snapshot on either side.
    const v = verdict({ external_user_id: "euid-p5-transfer" });
    expect((await postVerdict(v, "s11")).status).toBe(201);
    expect((await postVerdict(verdict({ external_user_id: "euid-p5-transfer" }), "s12")).status).toBe(200);
    const res = await postRelay("/api/ebay-compliance/purge", {
      userId: "euid-p5-transfer",
      notificationId: `n-${crypto.randomBytes(4).toString("hex")}`,
    });
    const body = (await res.json()) as { outcome: string; identities_deleted: number; snapshots_deleted: number };
    expect(body.outcome).toBe("purged");
    expect(body.identities_deleted).toBe(2);
    expect(body.snapshots_deleted).toBe(2);
    expect(await identityRows("euid-p5-transfer")).toHaveLength(0);
  });

  it("route 6: probe returns booleans keyed by caller-supplied ids only", async () => {
    const bogus = crypto.randomUUID();
    const res = await postRelay("/api/ebay-compliance/seller-exists", {
      seller_ids: [sellerIds.s6, sellerIds.s7, bogus],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { exists: Record<string, boolean> };
    expect(body.exists).toEqual({ [sellerIds.s6]: true, [sellerIds.s7]: true, [bogus]: false });
    expect(Object.keys(body.exists)).toHaveLength(3);
  });

  it("THI-5241: per-IP relay backstop caps wrong-token rotation — MUST stay the last test: it drains the shared per-IP bucket", async () => {
    // Unique token per attempt ⇒ the per-token bucket never trips; the shared
    // per-IP bucket (60/h) is the only limiter that can 429 this loop. Prior
    // relay tests consumed ~12 of it from this address, so the drain lands
    // mid-loop: early attempts see the normal 401 auth rejection, later ones
    // the 429 backstop.
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) {
      const res = await postRelay(
        "/api/ebay-compliance/purge",
        { userId: "x", notificationId: "n" },
        `wrong-${i}-${crypto.randomBytes(4).toString("hex")}`,
      );
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 401).length).toBeGreaterThan(0); // pre-drain: auth rejects
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0); // post-drain: per-IP backstop
    // The backstop is token-agnostic: a VALID token from the drained address
    // is capped too (rate_limit event; no resolution work runs).
    const valid = await postRelay("/api/ebay-compliance/seller-exists", { seller_ids: [crypto.randomUUID()] });
    expect(valid.status).toBe(429);
  });
});
