// THI-4574 Phase 1 PR 5 — the external sync engine (spec §3, §4.1, §6;
// THI-4575 T4 binding). One invocation = one external_sync_runs row.
//
// Phase order per spec §3:
//   A. revalidate probes   — active listings past the source's
//      revalidate_hours get one fetchOne probe; 404/410 ⇒ removed
//      (reason source_gone), 200 ⇒ observed_at refreshed.
//   B. backfill upserts    — registry backfill queries walked page by page;
//      §4.1 upsert (ON CONFLICT (source_id, external_id): mapped columns +
//      observed_at refresh + revive to active; first_seen_at preserved;
//      admin-blocked rows never unblocked). Caps enforced: cap_per_query
//      per query, max_listings per run ⇒ outcome partial (spec §6).
//   C. stale sweep         — active rows past stale_after_hours ⇒ stale.
//   D. remove sweep        — stale rows past remove_after_hours ⇒ removed
//      (TTL; reason ttl_expired).
//   E. raw purge           — raw JSONB stripped past raw_retention_days
//      REGARDLESS of status (T4: the row persists as an id/URL/observed_at
//      shell).
//   F. shell purge (THI-6366, THI-6317 spec rev 2 PR1) — `removed` shells
//      past the source's shell_retention_days (default 180) DELETEd,
//      oldest-first, in capped batches. Runs strictly AFTER E: F's horizon
//      strictly contains E's, so every purged shell was already raw-purged.
//
// Run details carry counts/reasons/state ONLY — never payloads, never
// credential-bearing values, never URLs of individual listings (T4). The
// provenance gate lives here too: a source key outside the registry is
// refused before any run row exists (structurally un-ingestable).

import type { Pool } from "pg";

import { pool as defaultPool } from "../db.js";
import { AdapterHttpError } from "./adapter-http.js";
import { createExternalAdapter } from "./adapters/index.js";
import { externalSourceKeys, getExternalSource } from "./registry.js";
import { validateSourceUrl, type AdapterDrops } from "./quality-gate.js";
import type { NormalizedListing, ExternalSource } from "./types.js";

// Per-run ceiling on revalidation probes, so one run cannot spend the whole
// day's quota and leave nothing for the later runs (4 eBay runs a day). The
// hard stop is the source's registry daily_call_budget, counted below: when
// other callers share the key, the budget closes the run early, and the
// oldest unprobed rows wait for the first run after the quota resets.
// Measured envelope (prod 2026-12-27): sustained 429s start past ~3.2k
// Browse calls per PT day; probes cost ~1.2 calls each (multi-variation
// listings 400 -> item_group fallback; bulk get_items unavailable to us).
// Tuning on sustained 429s: adjust daily_call_budget.calls in
// src/external/registry.json, not this constant - 650 is only a per-run
// fair share; the budget is the hard stop. (The earlier hand-tuned
// step-down of this constant is retired by #821.) Real fix for coverage:
// eBay quota-tier raise (THI-6091). The rate-limit analytics API is not a
// live counter - only 429s observe the quota.
const PROBE_BATCH_LIMIT = 650;

export interface ExternalSyncDeps {
  pool?: Pool;
  /** Test seam — defaults to the registry-keyed factory. */
  createAdapter?: (sourceKey: string) => ReturnType<typeof createExternalAdapter>;
  /** Clock override (tests pin the cadence arithmetic). */
  now?: () => Date;
  /** Test seam for cap/cadence arithmetic — the key must STILL be in the
   *  registry (the provenance gate never bypasses); only the numbers swap. */
  sourceOverride?: ExternalSource;
}

/** The source answered 429: its quota is spent, so every further call in
 *  this run would fail too. */
function isQuotaRejection(err: unknown): boolean {
  return err instanceof AdapterHttpError && err.status === 429;
}

// THI-6389 — a fatal in the outer catch used to record the bare reason
// "run_failed" and discard the error object, leaving recurring scheduled-run
// failures (0 API calls, ~3s) untriageable from production evidence. The
// cause now rides IN the reason, keeping the "run_failed" prefix the
// sync_errors_<src> watch class (THI-6327) keys off outcome=error — reasons
// are matched by regex/substring there, so the longer line is compatible.
// Hygiene (T4) still binds: first line only, URL-embedded passwords and
// password/secret/token/api_key query params redacted, capped at 200 chars.
// Errors reaching this path are pg/adapter failures whose messages carry no
// credential values (T5), but the redaction is defense in depth.
const FATAL_CAUSE_MAX_CHARS = 200;
function fatalCauseReason(fatal: unknown): string {
  const raw = fatal instanceof Error ? fatal.message : String(fatal);
  const line = (raw.split("\n", 1)[0] ?? "")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:/@\s]+:)([^@\s]+)@/i, "$1«redacted»@") // scheme://user:pass@ anywhere in the line
    .replace(/((?:password|secret|token|api_?key)=)[^&\s]*/gi, "$1«redacted»");
  if (line.length === 0) return "run_failed";
  const cause = line.length > FATAL_CAUSE_MAX_CHARS ? `${line.slice(0, FATAL_CAUSE_MAX_CHARS - 3)}...` : line;
  return `run_failed: ${cause}`;
}

// Calls already spent today, in the source's quota day. Runs recorded before
// api_calls existed count probes + pages (one call each, a lower bound).
const QUOTA_USED_SQL = `SELECT COALESCE(SUM(COALESCE(
    (details->'counts'->>'api_calls')::int,
    (details->'counts'->>'probes')::int + (details->'counts'->>'pages')::int
  )), 0)::int AS used
  FROM external_sync_runs
  WHERE source_id = $1 AND id <> $2
    AND started_at >= (date_trunc('day', $3::timestamptz AT TIME ZONE $4) AT TIME ZONE $4)`;

// Search pages of the last finished run: what the search phase will need
// again, held back from the probe phase.
const LAST_SEARCH_PAGES_SQL = `SELECT (details->'counts'->>'pages')::int AS pages
  FROM external_sync_runs
  WHERE source_id = $1 AND id <> $2 AND finished_at IS NOT NULL
    AND details->'counts'->>'pages' IS NOT NULL
  ORDER BY started_at DESC LIMIT 1`;

export type ExternalSyncOutcome = "ok" | "partial" | "error";

/** Counts/reasons/state only (T4). No payloads, no per-listing URLs. */
export interface ExternalSyncDetails {
  counts: { queries: number; pages: number; seen: number; upserted: number; probes: number; probe_errors: number; api_calls: number };
  drops: Required<AdapterDrops> & { invalid_source_url: number };
  transitions: { to_active: number; to_stale: number; to_removed_source_gone: number; to_removed_ttl: number };
  purge: { raw_purged: number; shells_purged: number };
  cap_hit: boolean;
  state: Record<string, number>;
  reasons: string[];
}

export interface ExternalSyncResult {
  runId: string | null;
  sourceId: string;
  outcome: ExternalSyncOutcome;
  details: ExternalSyncDetails;
}

export class ExternalSourceRefusedError extends Error {
  constructor(sourceKey: string) {
    super(`source key "${sourceKey}" is not in the external source registry (refused, never guessed)`);
    this.name = "ExternalSourceRefusedError";
  }
}

function emptyDetails(): ExternalSyncDetails {
  return {
    counts: { queries: 0, pages: 0, seen: 0, upserted: 0, probes: 0, probe_errors: 0, api_calls: 0 },
    drops: { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0, invalid_source_url: 0 },
    transitions: { to_active: 0, to_stale: 0, to_removed_source_gone: 0, to_removed_ttl: 0 },
    purge: { raw_purged: 0, shells_purged: 0 },
    cap_hit: false,
    state: {},
    reasons: [],
  };
}

const UPSERT_SQL = `INSERT INTO external_listings (
  source_id, external_id, source_url, title, description, category, source_category,
  condition, source_condition, brand, gtin, price_cents, currency, price_basis,
  ends_at, location, stock_state, images, attributes, raw, observed_at
) VALUES (
  $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20::jsonb,$21::timestamptz
)
ON CONFLICT (source_id, external_id) DO UPDATE SET
  source_url = EXCLUDED.source_url,
  title = EXCLUDED.title,
  description = EXCLUDED.description,
  category = EXCLUDED.category,
  source_category = EXCLUDED.source_category,
  condition = EXCLUDED.condition,
  source_condition = EXCLUDED.source_condition,
  brand = EXCLUDED.brand,
  gtin = EXCLUDED.gtin,
  price_cents = EXCLUDED.price_cents,
  currency = EXCLUDED.currency,
  price_basis = EXCLUDED.price_basis,
  ends_at = EXCLUDED.ends_at,
  location = EXCLUDED.location,
  stock_state = EXCLUDED.stock_state,
  images = EXCLUDED.images,
  attributes = EXCLUDED.attributes,
  raw = EXCLUDED.raw,
  observed_at = EXCLUDED.observed_at,
  status = 'active'
WHERE external_listings.status <> 'blocked'
-- xmax = 0 identifies a fresh INSERT (vs a conflict-refresh) — §4.1/§3
-- first_seen preservation + to_active transition counting.
RETURNING id, (xmax = 0) AS inserted`;

function listingParams(src: ReturnType<typeof getExternalSource>, l: NormalizedListing, observedAt: Date): unknown[] {
  return [
    l.source_id,
    l.external_id,
    l.source_url,
    l.title,
    l.description ?? null,
    l.category,
    l.source_category ?? null,
    l.condition,
    l.source_condition ?? null,
    l.brand ?? null,
    l.gtin ?? null,
    l.price_cents,
    l.currency,
    l.price_basis,
    l.ends_at ?? null,
    l.location ?? null,
    l.stock_state,
    l.images,
    JSON.stringify(l.attributes ?? {}),
    JSON.stringify(l.raw ?? {}),
    observedAt,
  ];
}

/** Run one sync for one registry source. Throws ExternalSourceRefusedError
 *  for keys outside the registry (before any run row is created). */
export async function runExternalSync(
  sourceKey: string,
  opts: { trigger: "scheduled" | "manual" } & ExternalSyncDeps = { trigger: "manual" },
): Promise<ExternalSyncResult> {
  const src = opts.sourceOverride ?? getExternalSource(sourceKey);
  if (src === null || src.key !== sourceKey) throw new ExternalSourceRefusedError(sourceKey);
  const db = opts.pool ?? defaultPool;
  const now = opts.now ?? (() => new Date());
  const details = emptyDetails();
  const backfill = src.backfill;

  const adapter = opts.createAdapter !== undefined ? opts.createAdapter(sourceKey) : createExternalAdapter(sourceKey);
  if (adapter === null) {
    throw new Error(`no adapter shipped for registry source "${sourceKey}" (run refused, never silently skipped)`);
  }

  const run = await db.query<{ id: string }>(
    "INSERT INTO external_sync_runs (source_id, trigger, started_at) VALUES ($1, $2, $3) RETURNING id",
    [sourceKey, opts.trigger, now()],
  );
  const runId = run.rows[0]!.id;
  let outcome: ExternalSyncOutcome = "ok";

  const callsAtStart = adapter.apiCalls?.() ?? 0;
  const callsThisRun = (): number =>
    adapter.apiCalls !== undefined ? adapter.apiCalls() - callsAtStart : details.counts.probes + details.counts.pages;
  let quotaRejected = false;

  try {
    // Daily quota (registry daily_call_budget): what is left today bounds
    // this run, and the search phase's usual need is held back from probes.
    let callsLeft = Number.POSITIVE_INFINITY;
    let searchReserve = 0;
    if (src.daily_call_budget !== undefined) {
      const used = await db.query<{ used: number }>(QUOTA_USED_SQL, [sourceKey, runId, now(), src.daily_call_budget.reset_timezone]);
      callsLeft = Math.max(0, src.daily_call_budget.calls - used.rows[0]!.used);
      const last = await db.query<{ pages: number }>(LAST_SEARCH_PAGES_SQL, [sourceKey, runId]);
      searchReserve = last.rows[0]?.pages ?? backfill.queries.length;
    }
    const probeCallLimit = callsLeft - searchReserve;

    // Phase A — revalidate probes (active rows past revalidate_hours). The
    // cadence arithmetic runs against the INJECTED clock, not DB now().
    const due = await db.query<{ id: string; external_id: string }>(
      `SELECT id, external_id FROM external_listings
       WHERE source_id = $1 AND status = 'active' AND observed_at < $2::timestamptz - make_interval(hours => $3)
       ORDER BY observed_at ASC LIMIT $4`,
      [sourceKey, now(), src.revalidate_hours, PROBE_BATCH_LIMIT],
    );
    for (const row of due.rows) {
      if (quotaRejected) break;
      if (callsThisRun() >= probeCallLimit) {
        details.reasons.push("probe_budget_exhausted");
        outcome = "partial";
        break;
      }
      details.counts.probes++;
      try {
        const verdict = await adapter.fetchOne(row.external_id);
        if (verdict.status === "removed") {
          const gone = await db.query(
            "UPDATE external_listings SET status = 'removed' WHERE id = $1 AND status = 'active'",
            [row.id],
          );
          if (gone.rowCount !== null && gone.rowCount > 0) details.transitions.to_removed_source_gone++;
        } else {
          await db.query("UPDATE external_listings SET observed_at = $2::timestamptz WHERE id = $1", [row.id, now()]);
        }
      } catch (err) {
        details.counts.probe_errors++;
        outcome = "partial"; // errors > 0 ⇒ partial (schema contract)
        details.reasons.push(err instanceof AdapterHttpError ? `probe_http_${err.status ?? err.kind}` : "probe_error");
        if (isQuotaRejection(err)) {
          quotaRejected = true;
          details.reasons.push("quota_rejected");
        }
      }
    }

    // Phase B — backfill upserts (caps: per query + per run; §6).
    let totalUpserted = 0;
    queries: for (const query of backfill.queries) {
      let queryUpserted = 0;
      for (let page = 1; ; page++) {
        if (quotaRejected) break queries;
        if (callsThisRun() >= callsLeft) {
          details.reasons.push("daily_budget_exhausted");
          outcome = "partial";
          break queries;
        }
        let result;
        try {
          result = await adapter.search(query, page);
        } catch (err) {
          details.reasons.push(err instanceof AdapterHttpError ? `search_http_${err.status ?? err.kind}` : "search_error");
          outcome = "partial";
          if (isQuotaRejection(err)) {
            quotaRejected = true;
            details.reasons.push("quota_rejected");
          }
          break;
        }
        details.counts.pages++;
        const droppedTotal = result.dropped.unmapped_category + result.dropped.unmapped_condition + result.dropped.quality + result.dropped.malformed;
        details.counts.seen += result.listings.length + droppedTotal;
        details.drops.unmapped_category += result.dropped.unmapped_category;
        details.drops.unmapped_condition += result.dropped.unmapped_condition;
        details.drops.quality += result.dropped.quality;
        details.drops.malformed += result.dropped.malformed;
        for (const listing of result.listings) {
          // Defense in depth: the write gate re-validates the deep link
          // against the registry hosts even though the adapter's §7 gate did.
          if (validateSourceUrl(src, listing.source_url) === null) {
            details.drops.invalid_source_url++;
            continue;
          }
          const inserted = await db.query<{ id: string; inserted: boolean }>(UPSERT_SQL, listingParams(src, listing, now()));
          if (inserted.rows.length > 0) {
            queryUpserted++;
            totalUpserted++;
            if (inserted.rows[0]!.inserted) details.transitions.to_active++;
          }
        }
        // Cap checks (spec §6): stop pagination, mark run partial.
        if (queryUpserted >= backfill.cap_per_query || totalUpserted >= backfill.max_listings) {
          details.cap_hit = true;
          outcome = "partial";
          details.reasons.push("cap_per_query_reached");
          break;
        }
        if (!result.hasMore) break;
      }
      details.counts.queries++;
      if (details.cap_hit && totalUpserted >= backfill.max_listings) {
        details.reasons.push("max_listings_reached");
        break;
      }
    }
    details.counts.upserted = totalUpserted;
    details.counts.api_calls = callsThisRun();

    // Phase C — stale sweep (active past stale_after_hours, injected clock).
    const stale = await db.query(
      `UPDATE external_listings SET status = 'stale'
       WHERE source_id = $1 AND status = 'active' AND observed_at < $2::timestamptz - make_interval(hours => $3)`,
      [sourceKey, now(), src.stale_after_hours],
    );
    details.transitions.to_stale = stale.rowCount ?? 0;

    // Phase D — remove sweep (stale past remove_after_hours; TTL).
    const removed = await db.query(
      `UPDATE external_listings SET status = 'removed'
       WHERE source_id = $1 AND status = 'stale' AND observed_at < $2::timestamptz - make_interval(hours => $3)`,
      [sourceKey, now(), src.remove_after_hours],
    );
    details.transitions.to_removed_ttl = removed.rowCount ?? 0;

    // Phase E — raw purge past retention, REGARDLESS of status (T4).
    // Batched: the un-purged frontier can hold days of backlog (a run that
    // dies upstream skips this phase entirely), and one catch-up UPDATE over
    // that backlog would exceed the pool's 3 s statement_timeout even with
    // external_listings_raw_unpurged_idx serving the predicate. Batches of
    // PURGE_BATCH drain oldest-first; each statement stays O(batch). Loop
    // terminates because every batch strictly shrinks the candidate set
    // (purged rows no longer satisfy raw <> '{}').
    const PURGE_BATCH = 5000;
    let raw_purged = 0;
    for (;;) {
      const purge = await db.query(
        `UPDATE external_listings SET raw = '{}'::jsonb
         WHERE id IN (
           SELECT id FROM external_listings
           WHERE source_id = $1 AND raw <> '{}'::jsonb
             AND observed_at < $2::timestamptz - make_interval(days => $3)
           ORDER BY observed_at ASC
           LIMIT $4
         )`,
        [sourceKey, now(), src.raw_retention_days, PURGE_BATCH],
      );
      raw_purged += purge.rowCount ?? 0;
      if ((purge.rowCount ?? 0) < PURGE_BATCH) break;
    }
    details.purge.raw_purged = raw_purged;

    // Phase F — removed-shell purge (THI-6366; THI-6317 spec rev 2 PR1;
    // Security THI-6363). `removed` shells are load-bearing inside the
    // retention window (URL dedup diagnostics, revival first_seen_at) but
    // must not accumulate forever (THI-6312: pile grew 26k→39k in 3 days).
    // FIXED ORDER, after Phase E, is load-bearing: for every current source
    // the shell horizon strictly contains the raw horizon (shell default
    // 180d; raw_retention_days is 7–30 today), so any row F deletes was
    // already old enough for E's raw strip earlier in this same run —
    // shells_purged rows are always already raw-purged. A future source
    // pairing shell_retention_days < raw_retention_days would make F delete
    // rows wholesale before E strips them — the payload leaves WITH the row
    // so T4 still holds, but the containment invariant above would not;
    // revisit before shipping such a pairing. No hard guard by spec
    // (THI-6317: "no hard guard required"). The phases never reorder.
    // Batched like E: SHELLS_PURGE_BATCH per statement, oldest-first, each
    // statement O(batch) inside the pool's 3 s statement_timeout; the loop
    // terminates because every batch strictly shrinks the candidate set.
    // Only status = 'removed' is touched — active/stale/blocked are never
    // deleted here (blocked is admin-only state; stale/active still have
    // live transitions ahead). The DELETE is irreversible by design (Security
    // THI-6363 accepted trade-off): a re-listing after the window inserts
    // fresh with first_seen_at reset; dedup/revival guarantees hold within
    // the window only.
    const SHELL_RETENTION_DEFAULT_DAYS = 180;
    const SHELLS_PURGE_BATCH = 5000;
    const shellHorizonDays = src.shell_retention_days ?? SHELL_RETENTION_DEFAULT_DAYS;
    let shells_purged = 0;
    for (;;) {
      const shellPurge = await db.query(
        `DELETE FROM external_listings
         WHERE id IN (
           SELECT id FROM external_listings
           WHERE source_id = $1 AND status = 'removed'
             AND observed_at < $2::timestamptz - make_interval(days => $3)
           ORDER BY observed_at ASC
           LIMIT $4
         )`,
        [sourceKey, now(), shellHorizonDays, SHELLS_PURGE_BATCH],
      );
      shells_purged += shellPurge.rowCount ?? 0;
      if ((shellPurge.rowCount ?? 0) < SHELLS_PURGE_BATCH) break;
    }
    details.purge.shells_purged = shells_purged;

    // State snapshot (counts only — T4).
    const state = await db.query<{ status: string; n: string }>(
      "SELECT status, count(*)::text AS n FROM external_listings WHERE source_id = $1 GROUP BY status",
      [sourceKey],
    );
    for (const row of state.rows) details.state[row.status] = Number(row.n);
  } catch (fatal) {
    details.counts.api_calls = callsThisRun();
    outcome = "error";
    // THI-6389: record the sanitized cause (never the bare literal) so the
    // run row, the JSON summary and stderr all carry something triageable.
    details.reasons.push(fatalCauseReason(fatal));
    await finishRun(db, runId, outcome, details, now);
    return { runId, sourceId: sourceKey, outcome, details };
  }

  await finishRun(db, runId, outcome, details, now);
  return { runId, sourceId: sourceKey, outcome, details };
}

/** Distinguish first-time inserts from refreshes for the to_active counter:
 *  first_seen_at within the run's clock tick ⇒ insert. Cheap single read. */
async function finishRun(
  db: Pool,
  runId: string,
  outcome: ExternalSyncOutcome,
  details: ExternalSyncDetails,
  now: () => Date,
): Promise<void> {
  await db.query(
    `UPDATE external_sync_runs SET finished_at = $2, outcome = $3,
       listings_seen = $4, listings_upserted = $5, transitions = $6, errors = $7, details = $8::jsonb
     WHERE id = $1`,
    [
      runId,
      now(),
      outcome,
      details.counts.seen,
      details.counts.upserted,
      details.transitions.to_stale + details.transitions.to_removed_source_gone + details.transitions.to_removed_ttl,
      details.counts.probe_errors,
      JSON.stringify(details),
    ],
  );
}

/** Registry keys (CLI --all walks these; the runner refuses anything else). */
export { externalSourceKeys };
