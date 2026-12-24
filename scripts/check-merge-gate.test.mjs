// Unit tests for the THI-2774 reviewer-retirement + historical-approval
// grandfather in check-merge-gate.mjs (ADR 0007 amendment 2026-12-04).
//
// Fixtures are shaped after the real thingery#520 merge (merged
// 2026-12-04T15:18:19Z, head e89422c…, two APPROVED reviews by the since-
// retired `thingery-review-bot`): the motivating false-positive case — without
// the grandfather, the next detector backfill or deploy-rerun over #520 would
// report a zero-valid-approval violation.
//
// Scope rule under test: the grandfather exists ONLY on the retrospective
// reconstruction paths (merged-PR scan / deploy-rerun equivalents). The
// pre-merge predicate (verify-pr, which runs the rule-v2 chain against the
// CURRENT time) never grandfathers — a retired identity never satisfies a
// live gate.
//
// THI-4198 (gated 2026-12-15): rule v2 is V2-ONLY — the RULE_V2_SINCE
// watermark and the v1 verdict chain are deleted. Every validApprovals call
// below therefore carries check-runs on the recorded head (S1 evidence);
// v2 fails closed without push evidence. The former v1-window suite is
// converted: pre-activation merges, when re-evaluated, are judged by v2 and
// may newly refuse (accepted, documented consequence; ADR 0007 THI-4198
// addendum).

import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

import {
  HEAD_COVERAGE_EFFECTIVE_MS,
  RETIRED_REVIEWER_LOGINS,
  RETIRED_SINCE,
  RETIRED_SINCE_MS,
  headCoverageViolation,
  isDecisionalReviewer,
  latestDecisional,
  validApprovals,
  verdictCitationViolation,
} from "./check-merge-gate.mjs";
import * as gate from "./check-merge-gate.mjs";

// #520 shape (public record): author fedealconada, merged head e89422c…,
// merged 15:18:19Z — before the 20:10:14Z cutover (#522).
const HEAD_520 = "e89422c536838fbbb5cba0043a4fdc54d1bb12a4";
const PR_520 = { number: 520, user: { login: "fedealconada" }, head: { sha: HEAD_520 }, base: { ref: "main" } };
const MERGED_PRE = Date.parse("2026-12-04T15:18:19Z"); // real #520 merged_at (pre-as-of)
const MERGED_AT_CUTOVER = Date.parse("2026-12-04T20:10:14Z"); // == RETIRED_SINCE (#522's instant)
const MERGED_POST = Date.parse("2026-12-04T23:00:00Z"); // strictly after the cutover

// S1 evidence for the #520 head: a check run that started BEFORE the reviews
// were submitted (14:54:09Z) — the real CI ran on that push.
const CHECK_RUNS_520 = [{ name: "ci", head_sha: HEAD_520, started_at: "2026-12-04T14:40:00Z" }];

const botApproval520 = (over = {}) => ({
  user: { login: "thingery-review-bot" },
  state: "APPROVED",
  submitted_at: "2026-12-04T14:54:09Z",
  commit_id: HEAD_520,
  body: `Security review — PR #520 @ head ${HEAD_520}\n\nVerdict: THI-2773 @ 2026-12-04T14:50:00Z\n\nHead ${HEAD_520} pinned.`,
  id: 1,
  ...over,
});
const machineApproval = (over = {}) =>
  botApproval520({ user: { login: "thingery-review-machine" }, submitted_at: "2026-12-04T14:56:00Z", id: 2, ...over });

// ------------------------------------------------------------ constants

describe("retirement constants (THI-2774)", () => {
  test("RETIRED_SINCE is the #522 cutover instant", () => {
    expect(RETIRED_SINCE).toBe("2026-12-04T20:10:14Z");
    expect(RETIRED_SINCE_MS).toBe(Date.parse("2026-12-04T20:10:14Z"));
  });

  test("the retired set is exactly the retired user login — the inert [bot] App entry is NOT retired", () => {
    expect([...RETIRED_REVIEWER_LOGINS]).toEqual(["thingery-review-bot"]);
    expect(RETIRED_REVIEWER_LOGINS.has("thingery-review-bot[bot]")).toBe(false);
    expect(RETIRED_REVIEWER_LOGINS.has("thingery-review-machine")).toBe(false);
  });

  test("isDecisionalReviewer: active logins always; retired only strictly pre-as-of; unknown merge times fail closed", () => {
    expect(isDecisionalReviewer("thingery-review-machine", MERGED_POST)).toBe(true);
    expect(isDecisionalReviewer("thingery-review-machine", null)).toBe(true);
    expect(isDecisionalReviewer("thingery-review-bot[bot]", MERGED_POST)).toBe(true);
    expect(isDecisionalReviewer("thingery-review-bot", MERGED_PRE)).toBe(true);
    expect(isDecisionalReviewer("thingery-review-bot", MERGED_PRE - 1)).toBe(true);
    // at/after RETIRED_SINCE (inclusive boundary — #522 itself), or unknown:
    expect(isDecisionalReviewer("thingery-review-bot", RETIRED_SINCE_MS)).toBe(false);
    expect(isDecisionalReviewer("thingery-review-bot", MERGED_POST)).toBe(false);
    expect(isDecisionalReviewer("thingery-review-bot", null)).toBe(false);
    expect(isDecisionalReviewer("thingery-review-bot", undefined)).toBe(false);
    expect(isDecisionalReviewer("thingery-review-bot", Number.NaN)).toBe(false);
  });
});

// ------------------------------------------------------------ (a) pre-as-of grandfather

describe("(a) pre-as-of merges: retired-identity approvals count as they did at merge time (judged by rule v2, THI-4198)", () => {
  test("#520-shaped PR: the pre-as-of bot approval counts, head coverage holds — zero violations", () => {
    const valid = validApprovals(PR_520, MERGED_PRE, [botApproval520()], CHECK_RUNS_520);
    expect(valid.length).toBe(1);
    expect(valid[0].user.login).toBe("thingery-review-bot");
    // head-coverage reconstruction sees the same review (merged_at >= the
    // head-coverage watermark) and the body pin covers the merged head.
    const reviews = [botApproval520()];
    expect(headCoverageViolation(PR_520, reviews)).toBeNull();
  });

  test("grandfathered reviews keep the FULL validity chain: unpinned post-effective bot body still refuses", () => {
    const unpinned = botApproval520({ body: "LGTM, no pin", commit_id: HEAD_520 });
    expect(validApprovals(PR_520, MERGED_PRE, [unpinned], CHECK_RUNS_520).length).toBe(0);
  });

  test("supersede still applies: a later CHANGES_REQUESTED by the retired identity kills the approval", () => {
    const reviews = [
      botApproval520(),
      botApproval520({ state: "CHANGES_REQUESTED", submitted_at: "2026-12-04T15:00:00Z", id: 3 }),
    ];
    expect(validApprovals(PR_520, MERGED_PRE, reviews, CHECK_RUNS_520).length).toBe(0);
  });
});

// ------------------------------------------------------------ (b) post-as-of

describe("(b) merges at/after RETIRED_SINCE: retired logins count as nothing + anomaly", () => {
  test("same review, merged_at nudged to the cutover instant: zero valid approvals", () => {
    expect(validApprovals(PR_520, MERGED_AT_CUTOVER, [botApproval520()], CHECK_RUNS_520).length).toBe(0);
    expect(validApprovals(PR_520, MERGED_POST, [botApproval520()], CHECK_RUNS_520).length).toBe(0);
  });

  test("the post-as-of retired approval surfaces as a retired-identity anomaly naming the login", () => {
    const finding = verdictCitationViolation(botApproval520(), MERGED_AT_CUTOVER);
    expect(finding).toEqual({ kind: "retired-identity", submitted: "2026-12-04T14:54:09Z", login: "thingery-review-bot" });
    expect(verdictCitationViolation(botApproval520(), MERGED_POST).kind).toBe("retired-identity");
  });

  test("unparsable merge time never grandfathers (fail closed, no anomaly flip side: known-post only)", () => {
    expect(validApprovals(PR_520, Number.NaN, [botApproval520()], CHECK_RUNS_520).length).toBe(0);
    // with no merge context the anomaly kind is not produced (pre-as-of cannot
    // be proven either way); the login simply does not count.
    expect(verdictCitationViolation(botApproval520(), null)).toBeNull();
  });

  test("the anomaly is scoped to APPROVED reviews (a dismissed/changes-requested retired review is not)", () => {
    expect(verdictCitationViolation(botApproval520({ state: "DISMISSED" }), MERGED_POST)).toBeNull();
    expect(verdictCitationViolation(botApproval520({ state: "CHANGES_REQUESTED" }), MERGED_POST)).toBeNull();
  });
});

// ------------------------------------------------------------ (c) live gates never grandfather

describe("(c) pre-merge paths never grandfather (verify-pr predicate)", () => {
  // verifyPullRequest evaluates every candidate with the rule-v2 chain at the
  // CURRENT time (mergedMs: null). A retired-identity approval (even
  // commit-attached) must never satisfy that gate.
  test("a retired-identity approval does not satisfy the gate at the current time", () => {
    const now = Date.now();
    expect(now).toBeGreaterThanOrEqual(RETIRED_SINCE_MS);
    expect(validApprovals(PR_520, now, [botApproval520()], CHECK_RUNS_520).length).toBe(0);
    // the fall-through guard: commit_id == head must not rescue the retired login
    expect(validApprovals(PR_520, now, [botApproval520({ commit_id: HEAD_520 })], CHECK_RUNS_520).length).toBe(0);
    expect(latestDecisional([botApproval520()], null).get("thingery-review-bot")).toBeTruthy();
  });
});

// ------------------------------------------------------------ (d) machine approvals unaffected

describe("(d) thingery-review-machine approvals are unaffected by the retirement", () => {
  test("machine approval counts pre- and post-as-of", () => {
    expect(validApprovals(PR_520, MERGED_PRE, [machineApproval()], CHECK_RUNS_520).length).toBe(1);
    expect(validApprovals(PR_520, MERGED_POST, [machineApproval()], CHECK_RUNS_520).length).toBe(1);
    expect(verdictCitationViolation(machineApproval(), MERGED_POST)).toBeNull();
  });

  test("machine + retired approval: only the machine one counts post-as-of", () => {
    const valid = validApprovals(PR_520, MERGED_POST, [botApproval520(), machineApproval()], CHECK_RUNS_520);
    expect(valid.map((r) => r.user.login)).toEqual(["thingery-review-machine"]);
  });
});

// ------------------------------------------------------------ (e) inert App entry unchanged

describe("(e) the inert thingery-review-bot[bot] App entry keeps its active-set behavior", () => {
  test("the [bot]-suffix login stays on the active bot path (body-pin rule) pre- and post-as-of", () => {
    const appApproval = botApproval520({ user: { login: "thingery-review-bot[bot]" }, id: 4 });
    expect(validApprovals(PR_520, MERGED_PRE, [appApproval], CHECK_RUNS_520).length).toBe(1);
    expect(validApprovals(PR_520, MERGED_POST, [appApproval], CHECK_RUNS_520).length).toBe(1);
    // and the retirement does not leak onto the similar-looking App login:
    expect(isDecisionalReviewer("thingery-review-bot[bot]", MERGED_POST)).toBe(true);
    expect(isDecisionalReviewer("thingery-review-bot", MERGED_POST)).toBe(false);
  });

  test("exact-match semantics: a retired-login review never counts as the App entry", () => {
    expect(validApprovals(PR_520, MERGED_POST, [botApproval520({ user: { login: "thingery-review-bot" }, id: 5 })], CHECK_RUNS_520).length).toBe(0);
  });
});

// ------------------------------------------------------------ gate/freeze byte-sync

describe("gate+freeze active reviewer sets stay byte-identical (THI-2774 invariant)", () => {
  test("check-merge-gate.mjs and check-merge-freeze.mjs declare the same active set; the retired set lives only in the gate", () => {
    const readSet = (path) => {
      const m = readFileSync(new URL(path, import.meta.url), "utf8").match(/const BOT_REVIEWER_LOGINS = new Set\((\[[\s\S]*?\])\);/);
      if (!m) throw new Error(`${path}: BOT_REVIEWER_LOGINS declaration not found`);
      return m[1].replace(/\s+/g, " ");
    };
    expect(readSet("./check-merge-gate.mjs")).toBe(readSet("./check-merge-freeze.mjs"));
    // and it is the ACTIVE set — no retired login inside
    expect(readSet("./check-merge-gate.mjs")).not.toContain('"thingery-review-bot"');
    // head-coverage watermark untouched by this change
    expect(HEAD_COVERAGE_EFFECTIVE_MS).toBe(Date.parse("2026-11-29T00:00:00Z"));
  });
});

// ------------------------------------------------------------ rule v2 is v2-ONLY (THI-4198)

describe("rule v2 is v2-ONLY (THI-4198 gated 2026-12-15; activated THI-3078 2026-12-06T12:00:00Z; trigger incident THI-3057, public #556)", () => {
  const V2_PR_HEAD = "036f0299fd12560adcee799687716c951b532686";
  const V2_PR = { number: 556, user: { login: "fedealconada" }, head: { sha: V2_PR_HEAD }, base: { ref: "main" } };
  const CHECK_RUNS = [
    { name: "ci", head_sha: V2_PR_HEAD, started_at: "2026-12-06T10:00:00Z" },
  ];
  // Fresh, commit_id-pinned human approval — v2-valid.
  const freshHuman = {
    state: "APPROVED",
    user: { login: "isaacrallo-dev" },
    submitted_at: "2026-12-06T11:00:00Z",
    commit_id: V2_PR_HEAD,
    body: "LGTM",
    id: 11,
  };
  // Pre-push approval with GitHub-repainted commit_id — v2-REFUSED (the
  // THI-3057 incident class: v1 alone could not see it; v1 is gone).
  const repainted = {
    state: "APPROVED",
    user: { login: "isaacrallo-dev" },
    submitted_at: "2026-12-06T09:00:00Z",
    commit_id: V2_PR_HEAD,
    body: "LGTM",
    id: 12,
  };

  test("the watermark and the v1 chain are gone from the module — no latent rollback-to-v1 code (no env/flag/constant can weaken the rule)", () => {
    expect(gate.RULE_V2_SINCE).toBeUndefined();
    expect(gate.RULE_V2_SINCE_MS).toBeUndefined();
    const src = readFileSync(new URL("./check-merge-gate.mjs", import.meta.url), "utf8");
    expect(src).not.toMatch(/export const RULE_V2_SINCE/);
    expect(src).not.toMatch(/--rule-v2-since/);
    expect(src).not.toMatch(/v2SinceMs/);
  });

  test("pre-activation merges are judged by v2 when re-evaluated — the incident shape refuses (accepted consequence; ADR 0007 THI-4198 addendum)", () => {
    const merged = Date.parse("2026-12-06T09:30:00Z");
    expect(validApprovals(V2_PR, merged, [repainted], CHECK_RUNS)).toHaveLength(0); // S1 stale: 09:00 < 10:00 earliest run
  });

  test("the old activation instant carries no special case: v2 at every merge time", () => {
    const atInstant = Date.parse("2026-12-06T12:00:00Z");
    expect(validApprovals(V2_PR, atInstant, [repainted], CHECK_RUNS)).toHaveLength(0);
  });

  test("fresh approvals count, stale ones refuse — v2 at every merge time", () => {
    const merged = Date.parse("2026-12-06T12:30:00Z");
    expect(validApprovals(V2_PR, merged, [freshHuman], CHECK_RUNS)).toHaveLength(1);
    expect(validApprovals(V2_PR, merged, [repainted], CHECK_RUNS)).toHaveLength(0);
  });
});

// --------------------------------------------------------------------------
// Change-risk tier recording in --verify-pr (THI-5519, ADR 0007 tier
// amendment; canonical table = scripts/tier-classifier.mjs, which carries
// the full incident-replay fixture suite). Only the verify-pr INPUT
// shaping is exercised here.
// --------------------------------------------------------------------------
describe("tierFromPrFiles (verify-pr tier recording, THI-5519)", () => {
  const PR = { user: { login: "isaac1972" } };

  test("paths, renames (old path), new files and added lines shape the classification", () => {
    const files = [
      { filename: "src/parse.ts", status: "modified", additions: 1, patch: "+const x = 1;" },
      { previous_filename: "src/auth.ts", filename: "src/identity.ts", status: "renamed", additions: 0 },
      { filename: "src/newmod.ts", status: "added", additions: 2, patch: "+a\n+b" },
    ];
    const tier = gate.tierFromPrFiles(files, PR);
    expect(tier.tier).toBe("T2"); // old path src/auth.ts is T2 (rename-safe)
  });

  test("dependabot consistency needs the bot login", () => {
    const files = [
      { filename: "package.json", status: "modified", additions: 1, patch: "+  "},
      { filename: "package-lock.json", status: "modified", additions: 3, patch: "+\"v2\"\n+\"v3\"\n+\"v4\"" },
    ];
    expect(gate.tierFromPrFiles(files, { user: { login: "dependabot[bot]" } }).tier).toBe("T0");
    expect(gate.tierFromPrFiles(files, PR).tier).toBe("T1");
  });

  test("pagination/patch ambiguity degrades conservatively to T2", () => {
    const noPatch = [{ filename: "docs/guide.md", status: "modified", additions: 5 }];
    expect(gate.tierFromPrFiles(noPatch, PR).tier).toBe("T2");
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      filename: `docs/guide-${i}.md`, status: "modified", additions: 1, patch: "+x",
    }));
    expect(gate.tierFromPrFiles(fullPage, PR).tier).toBe("T2");
    expect(gate.tierFromPrFiles([], PR).tier).toBe("T1"); // empty listing, unambiguous
  });
});
