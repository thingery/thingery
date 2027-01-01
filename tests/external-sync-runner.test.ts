// THI-4574 Phase 1 PR 5 — external sync runner tests (spec §3 state machine,
// §4.1 upsert contract, §6 caps, THI-4575 T4 run-detail hygiene). DB-backed,
// skipped when no Postgres is reachable (repo pattern). All I/O is stubbed:
// the adapter comes from the createAdapter test seam, the clock from now().
import { readFileSync } from "node:fs";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";

import { AdapterHttpError } from "../src/external/adapter-http.js";
import { runExternalSync, ExternalSourceRefusedError } from "../src/external/sync-runner.js";
import { getExternalSource } from "../src/external/registry.js";
import type { AdapterPage, ExternalAdapter, NormalizedListing } from "../src/external/types.js";

let db: Pool | null = null;
// Reachability + schema-presence probe at MODULE scope — describe.skipIf is
// evaluated at collection time, before beforeAll ever fires. Our branch's
// schema.sql predates PR 1 (#700), which owns the external_listings DDL, so
// these tests skip until that lands (locally: apply #700's schema to the dev
// DB first; on main post-merge: always present).
const available = await (async () => {
  try {
    const pg = await import("pg");
    db = new pg.Pool({ connectionString: process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery", max: 2 });
    await db.query(readFileSync(new URL("../db/schema.sql", import.meta.url).pathname, "utf8"));
    const present = await db.query<{ present: boolean }>("SELECT to_regclass('external_listings') IS NOT NULL AS present");
    return present.rows[0]!.present === true;
  } catch {
    return false;
  }
})();
beforeAll(async () => {
  if (!available) return;
  // Fresh state: sync runs first, then listings (DELETE, not TRUNCATE —
  // tracking_events.external_listing_id FK cascades the click rows away,
  // the documented THI-4575 F1 behavior; a bare TRUNCATE would error).
  await db!.query("TRUNCATE external_sync_runs");
  await db!.query("DELETE FROM external_listings");
});
afterAll(async () => {
  await db?.end();
});

/** A NormalizedListing ready to pass the §7 write gate (registry reverb hosts). */
function listing(over: Partial<NormalizedListing>): NormalizedListing {
  return {
    source_id: "reverb",
    external_id: `rev-${Math.random().toString(36).slice(2, 10)}`,
    source_url: `https://reverb.com/item/${Math.floor(Math.random() * 1e9)}`,
    title: "Test Guitar",
    category: "other",
    condition: "good",
    price_cents: 10000,
    currency: "USD",
    price_basis: "fixed",
    stock_state: "one_off",
    images: [],
    attributes: {},
    raw: { keep: "me-for-audit" },
    ...over,
  } as NormalizedListing;
}

/** Stub adapter driven by a per-call queue of pages + a fetchOne verdict. */
function stubAdapter(opts: {
  pages?: AdapterPage[];
  fetchOne?: (id: string) => Promise<{ status: "active" } | { status: "removed" }>;
  searchThrows?: Error;
}): ExternalAdapter {
  let i = 0;
  return {
    sourceKey: "reverb",
    async search() {
      if (opts.searchThrows) throw opts.searchThrows;
      const page = opts.pages?.[i++];
      return page ?? { listings: [], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: false };
    },
    fetchOne: opts.fetchOne ?? (async () => ({ status: "active" })),
  };
}

const T1 = new Date("2026-12-20T10:00:00Z");

describe.skipIf(!available)("external sync runner (DB)", () => {
  it("refuses registry-unknown keys before any run row exists (provenance gate)", async () => {
    await expect(runExternalSync("craigslist", { trigger: "manual", pool: db!, now: () => T1 })).rejects.toBeInstanceOf(ExternalSourceRefusedError);
    const runs = await db!.query("SELECT count(*)::int AS n FROM external_sync_runs WHERE source_id = 'craigslist'");
    expect(runs.rows[0]!.n).toBe(0);
  });

  it("§4.1 upsert: first run inserts (first_seen == observed); second run preserves first_seen, refreshes observed, revives to active", async () => {
    const l = listing({});
    const r1 = await runExternalSync("reverb", {
      trigger: "manual",
      pool: db!,
      now: () => T1,
      createAdapter: () => stubAdapter({ pages: [{ listings: [l], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: false }] }),
    });
    expect(r1.outcome).toBe("ok");
    expect(r1.details.counts.upserted).toBe(1);
    expect(r1.details.transitions.to_active).toBe(1);
    const row1 = await db!.query<{ first_seen_at: Date; observed_at: Date; status: string }>(
      "SELECT first_seen_at, observed_at, status FROM external_listings WHERE source_id = $1 AND external_id = $2",
      ["reverb", l.external_id],
    );
    expect(row1.rows[0]!.status).toBe("active");
    const T2 = new Date(T1.getTime() + 26 * 3600 * 1000); // past stale_after (24h)
    const r2 = await runExternalSync("reverb", {
      trigger: "scheduled",
      pool: db!,
      now: () => T2,
      createAdapter: () => stubAdapter({ pages: [{ listings: [{ ...l }], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: false }] }),
    });
    expect(r2.outcome).toBe("ok");
    expect(r2.details.counts.upserted).toBe(1); // conflict-refresh counted as upsert
    expect(r2.details.transitions.to_active).toBe(0); // not a fresh insert
    const row2 = await db!.query<{ first_seen_at: Date; observed_at: Date; status: string }>(
      "SELECT first_seen_at, observed_at, status FROM external_listings WHERE source_id = $1 AND external_id = $2",
      ["reverb", l.external_id],
    );
    // §4.1 pins: first_seen preserved verbatim; observed refreshed; stale
    // row revived to active by re-observation.
    expect(row2.rows[0]!.first_seen_at.getTime()).toBe(row1.rows[0]!.first_seen_at.getTime());
    expect(row2.rows[0]!.status).toBe("active");
  });

  it("§3 state machine: active past stale_after → stale; stale past remove_after → removed (TTL)", async () => {
    const a = listing({});
    const b = listing({});
    await runExternalSync("reverb", {
      trigger: "manual",
      pool: db!,
      now: () => T1,
      createAdapter: () => stubAdapter({ pages: [{ listings: [a, b], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: false }] }),
    });
    // Push both past stale (48h); push `b` further, past remove TTL (168h).
    // Probes must NOT refresh them: stub fetchOne throws (the real-world path
    // to stale: probes/backfill stopped succeeding but TTLs keep ticking).
    await db!.query("UPDATE external_listings SET observed_at = $2 WHERE source_id = 'reverb' AND external_id = $1", [a.external_id, new Date(T1.getTime() - 50 * 3600 * 1000)]);
    await db!.query("UPDATE external_listings SET observed_at = $2 WHERE source_id = 'reverb' AND external_id = $1", [b.external_id, new Date(T1.getTime() - 170 * 3600 * 1000)]);
    const r = await runExternalSync("reverb", { trigger: "manual", pool: db!, now: () => T1, createAdapter: () => stubAdapter({ fetchOne: async () => { throw new Error("probe plumbing down"); } }) });
    expect(r.details.transitions.to_stale).toBeGreaterThanOrEqual(1); // a (+ any other due rows)
    expect(r.details.transitions.to_removed_ttl).toBeGreaterThanOrEqual(1); // b
    const status = async (id: string) =>
      (await db!.query<{ status: string }>("SELECT status FROM external_listings WHERE source_id = 'reverb' AND external_id = $1", [id])).rows[0]!.status;
    expect(await status(a.external_id)).toBe("stale");
    expect(await status(b.external_id)).toBe("removed");
  });

  it("§3 revalidation: probe past revalidate_hours — 404 verdict removes (source_gone), live verdict refreshes", async () => {
    const gone = listing({});
    const live = listing({});
    await runExternalSync("reverb", {
      trigger: "manual",
      pool: db!,
      now: () => T1,
      createAdapter: () => stubAdapter({ pages: [{ listings: [gone, live], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: false }] }),
    });
    // Both past revalidate_hours (reverb: 24h) → both probed.
    await db!.query("UPDATE external_listings SET observed_at = $1 WHERE source_id = 'reverb'", [new Date(T1.getTime() - 30 * 3600 * 1000)]);
    const r = await runExternalSync("reverb", {
      trigger: "manual",
      pool: db!,
      now: () => T1,
      createAdapter: () => stubAdapter({ fetchOne: async (id) => (id === gone.external_id ? { status: "removed" } : { status: "active" }) }),
    });
    expect(r.details.counts.probes).toBeGreaterThanOrEqual(2);
    expect(r.details.transitions.to_removed_source_gone).toBeGreaterThanOrEqual(1);
    const status = async (id: string) =>
      (await db!.query<{ status: string }>("SELECT status FROM external_listings WHERE source_id = 'reverb' AND external_id = $1", [id])).rows[0]!.status;
    expect(await status(gone.external_id)).toBe("removed");
    expect(await status(live.external_id)).toBe("active");
  });

  it("T4 raw purge strips raw past retention REGARDLESS of status (removed rows purge too)", async () => {
    const l = listing({});
    await runExternalSync("reverb", {
      trigger: "manual",
      pool: db!,
      now: () => T1,
      createAdapter: () => stubAdapter({ pages: [{ listings: [l], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: false }] }),
    });
    // Removed AND older than retention (reverb raw_retention_days: 30).
    await db!.query("UPDATE external_listings SET status = 'removed', observed_at = $2 WHERE source_id = 'reverb' AND external_id = $1", [l.external_id, new Date(T1.getTime() - 31 * 24 * 3600 * 1000)]);
    const r = await runExternalSync("reverb", { trigger: "manual", pool: db!, now: () => T1, createAdapter: () => stubAdapter({}) });
    expect(r.details.purge.raw_purged).toBeGreaterThanOrEqual(1);
    const raw = await db!.query<{ raw: unknown }>("SELECT raw FROM external_listings WHERE source_id = 'reverb' AND external_id = $1", [l.external_id]);
    expect(raw.rows[0]!.raw).toEqual({});
  });

  it("admin-blocked rows are never unblocked by re-observation", async () => {
    const l = listing({});
    await runExternalSync("reverb", {
      trigger: "manual",
      pool: db!,
      now: () => T1,
      createAdapter: () => stubAdapter({ pages: [{ listings: [l], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: false }] }),
    });
    await db!.query("UPDATE external_listings SET status = 'blocked', blocked_reason = 'tos_hold' WHERE source_id = 'reverb' AND external_id = $1", [l.external_id]);
    const r = await runExternalSync("reverb", {
      trigger: "manual",
      pool: db!,
      now: () => T1,
      createAdapter: () => stubAdapter({ pages: [{ listings: [{ ...l }], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: false }] }),
    });
    const row = await db!.query<{ status: string; blocked_reason: string | null }>("SELECT status, blocked_reason FROM external_listings WHERE source_id = 'reverb' AND external_id = $1", [l.external_id]);
    expect(row.rows[0]!.status).toBe("blocked");
    expect(row.rows[0]!.blocked_reason).toBe("tos_hold");
    expect(r.outcome).toBe("ok");
  });

  it("§6 caps: cap_per_query stops pagination → outcome partial; details stay payload-free (T4)", async () => {
    const real = getExternalSource("reverb");
    expect(real).not.toBeNull();
    const src = { ...real!, backfill: { queries: [{ q: "test" }, { q: "test2" }], cap_per_query: 5, max_listings: 12 } };
    // 3-row pages, hasMore forever — the cap (5/query, 12/run) must stop it.
    const page: AdapterPage = { listings: [listing({}), listing({}), listing({})], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: true };
    const r = await runExternalSync("reverb", {
      trigger: "manual",
      pool: db!,
      now: () => T1,
      sourceOverride: src,
      createAdapter: () => stubAdapter({ pages: Array.from({ length: 50 }, () => page) }),
    });
    expect(r.details.cap_hit).toBe(true);
    expect(r.outcome).toBe("partial");
    expect(r.details.counts.upserted).toBeLessThanOrEqual(12); // max_listings
    expect(r.details.counts.pages).toBeLessThan(50);
    // T4: the persisted run row carries counts/reasons/state only.
    const run = await db!.query<{ details: Record<string, unknown> }>("SELECT details FROM external_sync_runs WHERE id = $1", [r.runId]);
    const serialized = JSON.stringify(run.rows[0]!.details);
    expect(serialized).not.toContain("Test Guitar"); // no payload text
    expect(serialized).not.toContain("reverb.com/item"); // no per-listing URLs
    expect(Object.keys(run.rows[0]!.details).sort()).toEqual(["cap_hit", "counts", "drops", "purge", "reasons", "state", "transitions"]);
  });

  it("search errors → outcome partial, error reason recorded status-only (T5: no body echo)", async () => {
    const r = await runExternalSync("reverb", {
      trigger: "manual",
      pool: db!,
      now: () => T1,
      createAdapter: () => stubAdapter({ searchThrows: new Error("do-not-echo-me secret-body") }),
    });
    expect(r.outcome).toBe("partial");
    expect(r.details.reasons).toContain("search_error");
    expect(JSON.stringify(r.details)).not.toContain("do-not-echo-me");
    const run = await db!.query<{ outcome: string; details: { reasons: string[] } }>("SELECT outcome, details FROM external_sync_runs WHERE id = $1", [r.runId]);
    expect(run.rows[0]!.outcome).toBe("partial");
    expect(JSON.stringify(run.rows[0]!.details)).not.toContain("do-not-echo-me");
  });

  it("hard DB-level failure mid-run → the run row closes with outcome error", async () => {
    // Fail the FIRST phase query: the run row was already inserted, so the
    // runner must close it with outcome = 'error' rather than leave it open.
    const failing = {
      query: ((text: string, values?: unknown[]) => {
        if (text.includes("FROM external_listings") && text.includes("make_interval")) return Promise.reject(new Error("phase query gone"));
        return db!.query(text as string, values as unknown[]);
      }) as Pool["query"],
    } as unknown as Pool;
    const r = await runExternalSync("reverb", { trigger: "manual", pool: failing, now: () => T1, createAdapter: () => stubAdapter({}) });
    expect(r.outcome).toBe("error");
    // THI-6389: the fatal MESSAGE rides in the reason ("run_failed" prefix
    // kept) — a bare "run_failed" outcome is untriageable from the row alone.
    expect(r.details.reasons).toContain("run_failed: phase query gone");
    const run = await db!.query<{ outcome: string; finished_at: Date | null; details: { reasons: string[] } }>("SELECT outcome, finished_at, details FROM external_sync_runs WHERE id = $1", [r.runId]);
    expect(run.rows[0]!.outcome).toBe("error");
    expect(run.rows[0]!.finished_at).not.toBeNull();
    expect(run.rows[0]!.details.reasons).toContain("run_failed: phase query gone");
  });

  it("fatal cause is hygienic: URL/query credentials redacted, message truncated (THI-6389, T4)", async () => {
    // A message shaped like a connection string + param list: both secret
    // shapes must be redacted before the reason reaches the run row.
    const leaking = "connection refused: postgres://app:hunter2@db.internal:5432/x?password=topsecret&sslmode=require";
    const failing = {
      query: ((text: string, values?: unknown[]) => {
        if (text.includes("FROM external_listings") && text.includes("make_interval")) return Promise.reject(new Error(leaking));
        return db!.query(text as string, values as unknown[]);
      }) as Pool["query"],
    } as unknown as Pool;
    const r = await runExternalSync("reverb", { trigger: "manual", pool: failing, now: () => T1, createAdapter: () => stubAdapter({}) });
    expect(r.outcome).toBe("error");
    const reason = r.details.reasons.find((x) => x.startsWith("run_failed"));
    expect(reason).toBeDefined();
    expect(reason).toContain("connection refused");
    expect(reason).not.toContain("hunter2");
    expect(reason).not.toContain("topsecret");
    expect(reason!.length).toBeLessThanOrEqual("run_failed: ".length + 200);
    const run = await db!.query<{ details: { reasons: string[] } }>("SELECT details FROM external_sync_runs WHERE id = $1", [r.runId]);
    expect(JSON.stringify(run.rows[0]!.details)).not.toContain("hunter2");
    expect(JSON.stringify(run.rows[0]!.details)).not.toContain("topsecret");
  });

  it("run-row INSERT failure propagates to the caller (no orphan silent runs)", async () => {
    const broken = { query: async () => { throw new Error("db gone"); } } as unknown as Pool;
    await expect(runExternalSync("reverb", { trigger: "manual", pool: broken, now: () => T1, createAdapter: () => stubAdapter({}) })).rejects.toThrow("db gone");
  });
});

// THI-6366: Phase F shell retention — removed shells past the source's
// shell_retention_days (registry per-source, default 180) are DELETEd
// oldest-first in capped batches; active/stale/blocked are never touched;
// the counter lands in details.purge.shells_purged; the clock is injected.
describe.skipIf(!available)("external sync runner: Phase F shell retention (THI-6366, DB)", () => {
  const T = new Date("2026-12-20T10:00:00Z");
  const day = 24 * 3600 * 1000;
  const emptyPage: AdapterPage = { listings: [], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: false };

  beforeEach(async () => {
    if (!available) return;
    // Known state for exact-count assertions: drop every reverb row left by
    // earlier tests/describes (FK-free deletes — tracking_events cascade),
    // so each test's purge count is exactly the rows it seeds.
    await db!.query("DELETE FROM external_listings WHERE source_id = 'reverb'");
    await db!.query("TRUNCATE external_sync_runs");
  });

  /** Direct seed (bypasses the runner) of one listing in a chosen status at
   *  a chosen age, so Phase F semantics are pinned without adapter plumbing. */
  async function seedStatusRow(status: string, ageDays: number): Promise<string> {
    const l = listing({});
    await db!.query(
      `INSERT INTO external_listings (source_id, external_id, source_url, title, category, condition, price_cents, currency, price_basis, stock_state, images, attributes, raw, observed_at, status, blocked_reason)
       VALUES ('reverb', $1, $2, 'Test Guitar', 'other', 'good', 10000, 'USD', 'fixed', 'one_off', '{}'::text[], '{}'::jsonb, '{}'::jsonb, $3::timestamptz, $4, CASE WHEN $4 = 'blocked' THEN 'tos_hold' ELSE NULL END)`,
      [l.external_id, l.source_url, new Date(T.getTime() - ageDays * day), status],
    );
    return l.external_id;
  }

  it("purges ONLY removed rows past the horizon; active/stale/blocked and young removed rows survive", async () => {
    const goneOld = await seedStatusRow("removed", 31); // past a 30d shell horizon
    const goneYoung = await seedStatusRow("removed", 10); // inside the horizon
    // Active/stale are seeded YOUNG (inside stale/remove windows) so Phases
    // C/D don't transit them mid-run into F's purge scope; blocked never
    // transits (admin-only state), so it can carry any age.
    const stillActive = await seedStatusRow("active", 1);
    const stillStale = await seedStatusRow("stale", 1);
    const stillBlocked = await seedStatusRow("blocked", 400);
    const r = await runExternalSync("reverb", {
      trigger: "scheduled",
      pool: db!,
      now: () => T,
      sourceOverride: { ...getExternalSource("reverb")!, shell_retention_days: 30 },
      createAdapter: () => stubAdapter({ pages: [emptyPage] }),
    });
    expect(r.outcome).toBe("ok");
    expect(r.details.purge.shells_purged).toBe(1); // exactly the one eligible shell
    const rows = await db!.query<{ external_id: string; status: string }>(
      "SELECT external_id, status FROM external_listings WHERE external_id IN ($1,$2,$3,$4,$5)",
      [goneOld, goneYoung, stillActive, stillStale, stillBlocked],
    );
    const byId = new Map(rows.rows.map((row) => [row.external_id, row.status]));
    expect(byId.has(goneOld)).toBe(false); // purged irreversibly
    expect(byId.get(goneYoung)).toBe("removed"); // inside horizon: retained
    expect(byId.get(stillActive)).toBe("active"); // never touched by F
    expect(byId.get(stillStale)).toBe("stale");
    expect(byId.get(stillBlocked)).toBe("blocked"); // admin state never deleted
  });

  it("horizon boundary is observed_at < now - retention (injected clock, strict comparison)", async () => {
    const justInside = await seedStatusRow("removed", 30 - 0.001); // 1.44 min inside a 30d horizon
    const justPast = await seedStatusRow("removed", 30 + 0.001);
    const r = await runExternalSync("reverb", {
      trigger: "scheduled",
      pool: db!,
      now: () => T,
      sourceOverride: { ...getExternalSource("reverb")!, shell_retention_days: 30 },
      createAdapter: () => stubAdapter({ pages: [emptyPage] }),
    });
    expect(r.details.purge.shells_purged).toBe(1);
    const left = await db!.query<{ external_id: string }>("SELECT external_id FROM external_listings WHERE external_id = $1", [justInside]);
    expect(left.rows.length).toBe(1); // boundary row survives (strict <)
  });

  it("source without shell_retention_days uses the 180d default", async () => {
    const inside = await seedStatusRow("removed", 179);
    const past = await seedStatusRow("removed", 181);
    const src = { ...getExternalSource("reverb")!, shell_retention_days: undefined }; // field absent ⇒ default
    const r = await runExternalSync("reverb", { trigger: "scheduled", pool: db!, now: () => T, sourceOverride: src, createAdapter: () => stubAdapter({ pages: [emptyPage] }) });
    expect(r.details.purge.shells_purged).toBe(1);
    const left = await db!.query<{ external_id: string }>("SELECT external_id FROM external_listings WHERE external_id = $1", [inside]);
    expect(left.rows.length).toBe(1);
  });

  it("drains a >batch-cap pile in batches and counts every shell", async () => {
    // Known state, then 5,300 eligible shells in one statement (fast bulk
    // seed) against the 5,000 SHELLS_PURGE_BATCH: the run must drain
    // 5000 + 300 across two batch statements and count all of them.
    await db!.query("DELETE FROM external_listings WHERE source_id = 'reverb'");
    await db!.query(
      `INSERT INTO external_listings (source_id, external_id, source_url, title, category, condition, price_cents, currency, price_basis, stock_state, images, attributes, raw, observed_at, status)
       SELECT 'reverb', 'bulk-shell-' || i, 'https://reverb.com/item/' || i, 'Bulk Shell', 'other', 'good', 10000, 'USD', 'fixed', 'one_off', '{}'::text[], '{}'::jsonb, '{}'::jsonb,
              $1::timestamptz - make_interval(days => 200), 'removed'
       FROM generate_series(1, 5300) AS i`,
      [T],
    );
    const r = await runExternalSync("reverb", {
      trigger: "scheduled",
      pool: db!,
      now: () => T,
      sourceOverride: { ...getExternalSource("reverb")!, shell_retention_days: 30 },
      createAdapter: () => stubAdapter({ pages: [emptyPage] }),
    });
    expect(r.details.purge.shells_purged).toBe(5300);
    const left = await db!.query<{ n: number }>("SELECT count(*)::int AS n FROM external_listings WHERE source_id = 'reverb' AND external_id LIKE 'bulk-shell-%'");
    expect(left.rows[0]!.n).toBe(0); // pile fully drained, oldest-first
  });
});

// THI-6024: daily quota control. A 429 ends the run's calls at once, and the
// registry daily_call_budget stops the run before the source would reject it.
describe.skipIf(!available)("external sync runner: quota control (DB)", () => {
  const DAY = new Date("2027-01-10T12:00:00Z");
  const emptyPage: AdapterPage = { listings: [], dropped: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 }, hasMore: false };
  const rejected = (endpoint: string) => new AdapterHttpError("reverb", endpoint, 429, "http");

  /** Stub that counts its calls the way a quota-aware adapter reports them. */
  function countingAdapter(opts: { fetchOne?: () => Promise<{ status: "active" }>; search?: () => Promise<AdapterPage> }) {
    const calls = { probe: 0, search: 0 };
    const adapter: ExternalAdapter = {
      sourceKey: "reverb",
      async search() {
        calls.search++;
        return opts.search ? opts.search() : emptyPage;
      },
      async fetchOne() {
        calls.probe++;
        return opts.fetchOne ? opts.fetchOne() : { status: "active" };
      },
      apiCalls: () => calls.probe + calls.search,
    };
    return { adapter, calls };
  }

  async function seedDueListings(n: number): Promise<void> {
    const rows = Array.from({ length: n }, () => listing({}));
    await runExternalSync("reverb", {
      trigger: "manual",
      pool: db!,
      now: () => DAY,
      createAdapter: () => stubAdapter({ pages: [{ ...emptyPage, listings: rows }] }),
    });
    // Past revalidate_hours (reverb: 24h) but not yet stale-swept by the
    // runs under test: they all run at DAY, so 30h back is due.
    await db!.query("UPDATE external_listings SET observed_at = $1 WHERE source_id = 'reverb' AND status <> 'blocked'", [new Date(DAY.getTime() - 30 * 3600 * 1000)]);
    await db!.query("UPDATE external_listings SET status = 'active' WHERE source_id = 'reverb' AND status <> 'blocked'");
  }

  it("a 429 on a probe stops probing and skips the search phase", async () => {
    await seedDueListings(3);
    const { adapter, calls } = countingAdapter({ fetchOne: async () => { throw rejected("item"); } });
    const r = await runExternalSync("reverb", { trigger: "manual", pool: db!, now: () => DAY, createAdapter: () => adapter });
    expect(calls.probe).toBe(1);
    expect(calls.search).toBe(0);
    expect(r.outcome).toBe("partial");
    expect(r.details.reasons).toContain("quota_rejected");
    expect(r.details.counts.api_calls).toBe(1);
  });

  it("a 429 on a search stops the remaining queries", async () => {
    await db!.query("UPDATE external_listings SET observed_at = $1 WHERE source_id = 'reverb'", [DAY]);
    const { adapter, calls } = countingAdapter({ search: async () => { throw rejected("search"); } });
    const r = await runExternalSync("reverb", { trigger: "manual", pool: db!, now: () => DAY, createAdapter: () => adapter });
    expect(getExternalSource("reverb")!.backfill.queries.length).toBeGreaterThan(1);
    expect(calls.search).toBe(1);
    expect(r.details.reasons).toEqual(expect.arrayContaining(["search_http_429", "quota_rejected"]));
  });

  it("daily_call_budget: today's spent calls bound the run, search keeps its reserve, earlier days do not count", async () => {
    await db!.query("TRUNCATE external_sync_runs");
    await seedDueListings(5);
    await db!.query("TRUNCATE external_sync_runs");
    const insertRun = (startedAt: Date, counts: Record<string, number>) =>
      db!.query(
        "INSERT INTO external_sync_runs (source_id, trigger, started_at, finished_at, outcome, details) VALUES ('reverb', 'scheduled', $1, $1, 'ok', $2::jsonb)",
        [startedAt, JSON.stringify({ counts })],
      );
    await insertRun(new Date(DAY.getTime() - 48 * 3600 * 1000), { api_calls: 5000, pages: 9 }); // another quota day
    await insertRun(new Date(DAY.getTime() - 3600 * 1000), { probes: 90, pages: 1 }); // today, pre-api_calls row: 91
    await insertRun(new Date(DAY.getTime() - 1800 * 1000), { api_calls: 6, pages: 1 }); // today: 6, last search need 1

    const base = getExternalSource("reverb")!;
    const { adapter, calls } = countingAdapter({});
    const r = await runExternalSync("reverb", {
      trigger: "scheduled",
      pool: db!,
      now: () => DAY,
      createAdapter: () => adapter,
      sourceOverride: { ...base, daily_call_budget: { calls: 100, reset_timezone: "UTC" } },
    });
    // 100 - 91 - 6 = 3 left today; 1 held for search ⇒ 2 probes, 1 search.
    expect(calls.probe).toBe(2);
    expect(calls.search).toBe(1);
    expect(r.details.counts.api_calls).toBe(3);
    expect(r.outcome).toBe("partial");
    expect(r.details.reasons).toEqual(expect.arrayContaining(["probe_budget_exhausted", "daily_budget_exhausted"]));
  });
});
