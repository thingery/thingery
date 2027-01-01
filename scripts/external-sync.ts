#!/usr/bin/env node
// THI-4574 Phase 1 PR 5 — external sync CLI (spec §3, §4.2, §6).
//
//   npm run sync:external -- --source reverb            # one source, manual
//   npm run sync:external -- --source reverb --trigger scheduled
//   npm run sync:external -- --all                      # every registry key
//
// Prints one JSON summary per source — counts/reasons/state only (T4: no
// payloads, no credentials, no per-listing URLs). Exit 0 when every run
// finished ok/partial; exit 1 when any run errored (scheduler/cron alarmable).

import { parseArgs } from "node:util";

import { pool } from "../src/db.js";
import { runExternalSync } from "../src/external/sync-runner.js";
import { externalSourceKeys } from "../src/external/registry.js";

const { values } = parseArgs({
  options: {
    source: { type: "string" },
    all: { type: "boolean", default: false },
    trigger: { type: "string", default: "manual" }, // scheduled | manual
  },
  strict: true,
});

const trigger = values.trigger === "scheduled" ? "scheduled" : "manual";
if (trigger !== values.trigger) {
  console.error(`unknown --trigger "${values.trigger}" (use scheduled or manual)`);
  process.exit(2);
}

const keys = values.all ? externalSourceKeys() : [values.source ?? ""];
if (keys.length === 0 || keys.some((k) => k === "")) {
  console.error("usage: external-sync --source <registry-key> | --all [--trigger scheduled|manual]");
  process.exit(2);
}

let errored = false;
for (const key of keys) {
  try {
    const result = await runExternalSync(key, { trigger });
    if (result.outcome === "error") {
      errored = true;
      // THI-6389: echo the fatal cause ("run_failed: …" reason) to stderr so
      // it lands in the scheduler's log next to the JSON summary.
      const cause = result.details.reasons.find((r) => r.startsWith("run_failed")) ?? "run_failed";
      console.error(`[${result.sourceId}] ${cause}`);
    }
    console.log(JSON.stringify({ source: result.sourceId, run_id: result.runId, outcome: result.outcome, ...result.details }));
  } catch (err) {
    // Provenance refusals and hard failures print the reason only (T4).
    errored = true;
    console.log(JSON.stringify({ source: key, outcome: "error", reason: err instanceof Error ? err.message : "unknown_error" }));
  }
}
await pool.end();
process.exit(errored ? 1 : 0);
