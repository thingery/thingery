// THI-3678: shared run-tag generator for DB-backed tests that feed random
// tags into signup emails. `/api/signup` derives the screened display_name
// from the email local-part when no `name` is sent, so a tag that contains a
// run of ≥7 consecutive digits makes the phone rule in screenDisplayName
// reject the signup with a generic 400 — one shared tag can fail every test
// in a file at once (observed on CI at main 23035c7, 2026-12-11:
// email-verification-routes.test.ts flaked 8/8 on a single bad draw; earlier,
// email-verification.test.ts flaked ~5% of runs while landing PR #610, first
// misread as a NODE_ENV-stub race). Letters-only tags cannot trip any
// screening rule (no digit runs, no url/email/handle shape). The invariant is
// pinned by the "run tags can never trip display-name contact screening"
// guard test in email-verification.test.ts, which draws from this function.
import crypto from "node:crypto";

export function screeningSafeRunTag(): string {
  return Array.from(crypto.randomBytes(8), (b) => String.fromCharCode(97 + (b % 16))).join("");
}
