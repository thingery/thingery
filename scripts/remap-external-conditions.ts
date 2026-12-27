// One-shot re-map of stored external_listings conditions onto the current
// registry condition_map (six-level condition scale rollout). Without it,
// rows only pick up a mapping change when the listing is observed again.
//
//   npm run remap:external-conditions            # DRY-RUN (default): planned counts only, no writes
//   npm run remap:external-conditions -- --yes   # live: rewrites condition where the map now differs
//
// Writes ONLY the condition column, per (source_id, source_condition) group,
// and only where it differs (re-runs are no-ops). Absent or unmapped source
// conditions are never touched. external_listings has no updated_at trigger.
// Counts-only logging: no titles, ids or URLs.

import { parseArgs } from "node:util";

import { pool } from "../src/db.js";
import { planConditionRemaps, type StoredConditionGroup } from "../src/external/condition-remap.js";
import { getExternalSource } from "../src/external/registry.js";

const { values } = parseArgs({ options: { yes: { type: "boolean", default: false } } });

const { rows } = await pool.query<StoredConditionGroup>(
  `SELECT source_id, source_condition, condition, count(*)::int AS listings
     FROM external_listings
    WHERE source_condition IS NOT NULL
    GROUP BY source_id, source_condition, condition`,
);
const remaps = planConditionRemaps(rows, getExternalSource);

for (const r of remaps) {
  console.log(JSON.stringify({ ...r, mode: values.yes ? "live" : "dry-run" }));
}
if (!values.yes) {
  console.log(JSON.stringify({ planned_groups: remaps.length, planned_listings: remaps.reduce((n, r) => n + r.listings, 0), mode: "dry-run" }));
  await pool.end();
  process.exit(0);
}

let updated = 0;
for (const r of remaps) {
  const res = await pool.query(
    `UPDATE external_listings SET condition = $1
      WHERE source_id = $2 AND source_condition = $3 AND condition <> $1`,
    [r.to, r.source_id, r.source_condition],
  );
  updated += res.rowCount ?? 0;
}
console.log(JSON.stringify({ updated_listings: updated, mode: "live" }));
await pool.end();
