// THI-4227: /.well-known/agents.json is served from one of two repo
// variants, selected at request time by the deployment's
// SELLER_MANUAL_PAYOUTS flag — agents.json.express (flag off, Stripe-managed
// payouts) and agents.json.balance (flag on, seller balances). Same shape as
// the SB-10 llms.txt split (src/llms-txt.ts): each deployment serves the
// tool lists that are TRUE for its mode — the flag-conditional
// get_seller_balance registers only on flag-on deployments, so a single
// static manifest either omitted a live tool (the hosted drift this fixes)
// or advertised one that does not exist. The variants are hand-maintained
// and stay drift-pinned against the registered tool set in
// tests/discoverability-drift.test.ts.
//
// Both files are read once on first request (repo-committed statics) and
// cached; the flag itself is re-read per request (same parse as
// sellerManualPayoutsEnabled), so the selection follows the deployment env
// without a rebuild. Registered in src/index.ts before the static mount —
// the route owns /.well-known/agents.json; the variant files stay plain
// statics for byte-parity tests.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sellerManualPayoutsEnabled } from "./config.js";
import type { Request, Response } from "express";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

type AgentsMode = "express" | "balance";

let cache: Record<AgentsMode, string> | null = null;

function variants(): Record<AgentsMode, string> {
  if (!cache) {
    cache = {
      express: readFileSync(path.join(publicDir, ".well-known", "agents.json.express"), "utf8"),
      balance: readFileSync(path.join(publicDir, ".well-known", "agents.json.balance"), "utf8"),
    };
  }
  return cache;
}

/** Mode for the current deployment env — exported for the serving tests. */
export function agentsJsonMode(): AgentsMode {
  return sellerManualPayoutsEnabled() ? "balance" : "express";
}

/** GET /.well-known/agents.json — the flag-selected variant. */
export function agentsJsonHandler(_req: Request, res: Response): void {
  res.type("application/json; charset=utf-8").send(variants()[agentsJsonMode()]);
}
