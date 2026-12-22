#!/usr/bin/env node
// THI-4994 — one-shot image backfill for ACTIVE external_listings rows whose
// images column is empty. CEO-approved 2026-12-22 (card 0f837687, accepted;
// proposal in THI-4994 comment 8be048a5).
//
// Method: per-row re-fetch through the SAME source endpoints ingest already
// calls (adapter `fetchImages`: eBay get_item_by_legacy_id → item-group
// fallback, Reverb /listings/{id}), the same https-only cap-10 harvest as
// ingest — then writes ONLY the images column. No status, observed_at,
// first_seen, price/title changes; zero deletions; zero status transitions.
//
//   npm run backfill:external-images                        # DRY-RUN (default): counts only, no writes
//   npm run backfill:external-images -- --yes               # live: fills empty images columns
//   npm run backfill:external-images -- --source reverb --yes
//   npm run backfill:external-images -- --limit 20 --yes
//
// Idempotent: re-runnable; the UPDATE fills only rows still empty at write
// time (a concurrent sync heal wins, counted as already_healed). Rows
// answering 404/410 are skipped (gone) — they retire through the normal
// probe/TTL sweep, never deleted here. Counts-only logging (T4: no payloads,
// no credentials, no per-listing URLs). Rate limiting rides the adapters'
// own registry gates (1 rps per source).

import { parseArgs } from "node:util";

import { pool } from "../src/db.js";
import { createExternalAdapter } from "../src/external/adapters/index.js";
import type { ExternalAdapter } from "../src/external/types.js";

// Runaway guard: the approved target is ~90 rows; anything two orders of
// magnitude larger means a registry/sync bug moved the baseline — stop and
// make the operator re-check instead of re-fetching the world.
const HARD_CAP = 2000;

const { values } = parseArgs({
  options: {
    source: { type: "string" }, // optional registry-key filter (e.g. ebay, reverb)
    yes: { type: "boolean", default: false },
    limit: { type: "string", default: "0" }, // 0 = no limit
  },
  strict: true,
});

const limit = Number.parseInt(values.limit, 10);
if (!Number.isInteger(limit) || limit < 0) {
  console.error("invalid --limit (use a non-negative integer, 0 = no limit)");
  process.exit(2);
}

interface Target {
  id: string;
  source_id: string;
  external_id: string;
}

const params: string[] = [];
let where = "status = 'active' AND cardinality(images) = 0";
if (values.source !== undefined && values.source !== "") {
  params.push(values.source);
  where += ` AND source_id = $${params.length}`;
}
const { rows: targets } = await pool.query<Target>(
  `SELECT id, source_id, external_id FROM external_listings
   WHERE ${where}
   ORDER BY source_id, first_seen_at
   ${limit > 0 ? `LIMIT ${limit}` : ""}`,
  params,
);

const targetsBySource: Record<string, number> = {};
for (const t of targets) targetsBySource[t.source_id] = (targetsBySource[t.source_id] ?? 0) + 1;

if (values.yes !== true) {
  console.log(JSON.stringify({ dry_run: true, total: targets.length, by_source: targetsBySource }));
  await pool.end();
  process.exit(0);
}

if (targets.length > HARD_CAP) {
  console.error(
    JSON.stringify({
      aborted: "target_set_too_large",
      total: targets.length,
      hard_cap: HARD_CAP,
      reason: "baseline moved far beyond the approved set — re-audit before any bulk run (or pass --limit)",
    }),
  );
  await pool.end();
  process.exit(1);
}

const adapters = new Map<string, ExternalAdapter | null>();
const failedSources = new Set<string>();
const stats = {
  live_run: true,
  total: targets.length,
  by_source_targets: targetsBySource,
  filled: {} as Record<string, number>,
  already_healed: 0,
  gone: 0,
  no_source_images: 0,
  unsupported_source: 0,
  errors: 0,
};

for (const t of targets) {
  if (failedSources.has(t.source_id)) {
    stats.errors++;
    continue;
  }
  if (!adapters.has(t.source_id)) {
    let built: ExternalAdapter | null = null;
    try {
      built = createExternalAdapter(t.source_id);
    } catch {
      built = null; // credential/registry failure — count once, skip the rest of this source
    }
    if (built !== null && typeof built.fetchImages !== "function") built = null;
    adapters.set(t.source_id, built);
    if (built === null) failedSources.add(t.source_id);
  }
  const adapter = adapters.get(t.source_id);
  if (adapter === null || adapter.fetchImages === undefined) {
    stats.unsupported_source++;
    continue;
  }
  try {
    const fetched = await adapter.fetchImages(t.external_id);
    if (fetched === null) {
      stats.gone++;
      continue;
    }
    const urls = [...new Set(fetched)]; // dedupe preserving order (primary may repeat in additionalImages)
    if (urls.length === 0) {
      stats.no_source_images++;
      continue;
    }
    // Guarded, idempotent write: only the images column, only while still empty.
    const res = await pool.query(
      "UPDATE external_listings SET images = $1::text[] WHERE id = $2 AND status = 'active' AND cardinality(images) = 0",
      [urls, t.id],
    );
    if (res.rowCount === 1) stats.filled[t.source_id] = (stats.filled[t.source_id] ?? 0) + 1;
    else stats.already_healed++;
  } catch {
    stats.errors++; // counts only (T5/T4: no bodies, no URLs)
  }
}

console.log(JSON.stringify(stats));
await pool.end();
process.exit(stats.errors > 0 ? 1 : 0);
