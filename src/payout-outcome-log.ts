// THI-6155 — structured payout outcome log.
//
// One JSON line per non-200 POST /api/payouts/account-session outcome and
// per THI-5319 fail-safe stored-account clear, emitted to console.error AND
// appended to a JSONL file. Incident context (THI-5588, 2026-12-27): the
// only audit trail for a fail-safe clear was a free-text console.error on
// the app container's stdout — and `docker compose up -d` DELETES the old
// container on recreate, so the evidence was lost. The JSONL file lives on
// a mounted volume (docker-compose.prod.yml: payout_logs:/app/logs) and
// survives recreation; console keeps the same line for `docker logs` /
// journald parity.
//
// No-payload rule (security.md §6 / THI-5356 C5 / THI-5319 R2): lines carry
// the route slug, a machine outcome `code`, the HTTP status, the seller id
// and machine reason codes ONLY — never Stripe error bodies, messages,
// request ids, or field values. Callers must pass codes, not free text.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";

/** One structured outcome. All fields are identifiers or machine codes. */
export interface PayoutOutcomeEntry {
  /** Route slug, e.g. "POST /api/payouts/account-session" or "balance-sweep". */
  route: string;
  /** Machine outcome code, e.g. "stripe_mint_failed", "stored_account_mismatch_cleared". */
  code: string;
  /** HTTP status for route outcomes (fail-safe clears omit it). */
  status?: number;
  /** sellers.id (uuid) — identifier only, never profile data. */
  sellerId?: string;
  /** Stored connected-account id for fail-safe clears (identifier only). */
  accountId?: string;
  /** Machine reason code, e.g. "account_invalid" — never error message text. */
  reason?: string;
}

const DEFAULT_FILE_PATH = "/app/logs/payout-outcomes.jsonl";
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // rotate at 5 MiB
/** Max disk use: current file + one rotated neighbor, each ≤ max. */
const ROTATED_SUFFIX = ".1";

/** Where the JSONL file lives. An explicit PAYOUT_OUTCOME_LOG_PATH always
 *  wins (directory created on demand). Without it, the built-in container
 *  path is used ONLY when its directory already exists (i.e. the volume is
 *  mounted — docker-compose.prod.yml) so bare-metal dev runs never scatter
 *  stray /app dirs; they stay console-only. */
function outcomeFilePath(): string | null {
  const explicit = process.env.PAYOUT_OUTCOME_LOG_PATH;
  if (explicit) return explicit;
  try {
    if (statSync(path.dirname(DEFAULT_FILE_PATH)).isDirectory()) return DEFAULT_FILE_PATH;
  } catch {
    // not mounted — console-only
  }
  return null;
}

function maxBytes(): number {
  const raw = Number(process.env.PAYOUT_OUTCOME_LOG_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_BYTES;
}

/** Append one line, rotating current → `${path}.1` (replacing the previous
 *  neighbor) when the file reached the size cap. Two files max ⇒ disk use
 *  is bounded at ~2×cap. Returns false when the append failed (unwritable
 *  path) — the caller then disables the sink instead of retrying per call. */
function appendCappedLine(file: string, line: string, explicitPath: boolean): boolean {
  try {
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // first write — nothing to rotate
    }
    if (size >= maxBytes()) {
      try {
        renameSync(file, file + ROTATED_SUFFIX);
      } catch {
        // lost a concurrent rotate race — the next append retries; the line
        // lands in whichever file is current. Never fatal.
      }
    }
    if (explicitPath) mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, line + "\n", { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

/** A failed sink is remembered per path so a broken mount degrades to
 *  console-only WITHOUT a failed-append attempt (and its error handling)
 *  on every request. Reset by tests / env change. */
let disabledFor: string | null = null;

/** Emit one structured outcome: a JSON line on console.error (docker
 *  journald driver keeps it across recreates on thingery.dev) and, when a
 *  durable sink is mounted/configured, the same line appended to the JSONL
 *  file. Never throws — a logging failure must not affect the response. */
export function logPayoutOutcome(entry: PayoutOutcomeEntry): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  console.error(line);
  const file = outcomeFilePath();
  if (!file || file === disabledFor) return;
  if (!appendCappedLine(file, line, Boolean(process.env.PAYOUT_OUTCOME_LOG_PATH))) {
    disabledFor = file;
  }
}

/** Route-scoped helper for POST /api/payouts/account-session: one line per
 *  non-200 outcome (THI-6155 deliverable 1). Route slug + machine code +
 *  HTTP status + seller id ONLY. */
export function logAccountSessionOutcome(code: string, status: number, sellerId?: string): void {
  logPayoutOutcome({ route: "POST /api/payouts/account-session", code, status, sellerId });
}

/** Test seam: forget the disabled-sink memory (a new tmp path then works). */
export function resetPayoutOutcomeLogForTests(): void {
  disabledFor = null;
}
