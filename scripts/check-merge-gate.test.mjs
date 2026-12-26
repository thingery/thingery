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

import { afterEach, describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";

import {
  DECLARED_MERGE_METHOD,
  HEAD_COVERAGE_EFFECTIVE_MS,
  RETIRED_REVIEWER_LOGINS,
  RETIRED_SINCE,
  RETIRED_SINCE_MS,
  alertBody,
  armedMergeMethodViolation,
  collectMarkers,
  headCoverageViolation,
  isDecisionalReviewer,
  latestDecisional,
  selectNewFindings,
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

// ------------------------------------------------------------ armed merge method (THI-5581)

describe("armed merge-method control (THI-5581)", () => {
  // The thingery#761 instance (2026-12-24): the PR was armed for GitHub-
  // native auto-merge with merge_method 'squash' (enabled_by isaac1972) while
  // the declared method per THI-2385 / ADR 0007 arming rules is a merge
  // commit ('merge'); GitHub executed squash at green-checks time.
  // Regression: the pre-THI-5581 gate had no armed-method check — a
  // squash-armed PR verified clean (exit 0) and the mismatch landed silently.
  // These tests fail against that behavior (no helper, no marker family, no
  // DECLARED_MERGE_METHOD constant).
  const MERGED_761 = "2026-12-24T16:22:55Z";
  const PR_761 = {
    number: 761,
    merged_at: MERGED_761,
    merged_by: { login: "isaac1972" },
    head: { sha: "982f77ed00000000000000000000000000000000" },
    base: { ref: "main" },
    auto_merge: { merge_method: "squash", enabled_by: { login: "isaac1972" } },
  };

  test("armedMergeMethodViolation: the #761 shape (armed squash) is a violation naming method + armed-by", () => {
    expect(armedMergeMethodViolation(PR_761)).toEqual({ method: "squash", enabled_by: "isaac1972" });
  });

  test("armedMergeMethodViolation: armed with the declared method (merge) is clean", () => {
    expect(
      armedMergeMethodViolation({ ...PR_761, auto_merge: { merge_method: "merge", enabled_by: { login: "thingery-review-machine" } } }),
    ).toBeNull();
    expect(DECLARED_MERGE_METHOD).toBe("merge");
  });

  test("armedMergeMethodViolation: not armed (auto_merge absent/null) is clean", () => {
    expect(armedMergeMethodViolation({ number: 1, auto_merge: null })).toBeNull();
    expect(armedMergeMethodViolation({ number: 1 })).toBeNull();
  });

  test("armedMergeMethodViolation: rebase is also non-declared (fail closed)", () => {
    expect(armedMergeMethodViolation({ ...PR_761, auto_merge: { merge_method: "rebase", enabled_by: { login: "x" } } })).toEqual({
      method: "rebase",
      enabled_by: "x",
    });
  });

  test("the declared constant lives in the gate module and the verdict machinery names the marker", () => {
    const src = readFileSync(new URL("./check-merge-gate.mjs", import.meta.url), "utf8");
    expect(src).toMatch(/DECLARED_MERGE_METHOD = "merge"/);
    expect(src).toContain("gate-armed-method pr=");
    expect(src).toContain("exit 8");
  });

  test("collectMarkers parses the gate-armed-method family", () => {
    const m = collectMarkers(["<!-- gate-armed-method pr=761 -->", "irrelevant", "<!-- gate-desync pr=2 -->"]);
    expect(m.methodMismatch.has(761)).toBe(true);
    expect(m.methodMismatch.size).toBe(1);
    expect(m.desync.has(2)).toBe(true);
  });

  test("selectNewFindings: armed-method findings report once per PR and suppress the same PR from the zero-valid-approval table", () => {
    const fresh = { prs: new Set(), fingerprints: new Set(), citations: new Set(), headCoverage: new Set(), desync: new Set(), methodMismatch: new Set() };
    const armed761 = [{ number: 761, method: "squash", enabled_by: "isaac1972", merged_at: MERGED_761, merged_by: "isaac1972" }];
    let out = selectNewFindings(fresh, [761], [], [], [], [], [], armed761);
    expect(out.methodMismatch).toHaveLength(1);
    expect(out.violations).toEqual([]); // one alert per PR: armed-method PR suppressed from the zero-approval table

    const reported = { ...fresh, methodMismatch: new Set([761]) };
    out = selectNewFindings(reported, [761], [], [], [], [], [], armed761);
    expect(out.methodMismatch).toEqual([]); // already reported — deduped
    expect(out.violations).toEqual([]);
  });

  test("alertBody carries the armed-method section with the marker, the declared method, and the no-rewrite remediation", () => {
    const armed = [{ number: 761, method: "squash", enabled_by: "isaac1972", merged_at: MERGED_761, merged_by: "isaac1972" }];
    const body = alertBody(
      { from: "2026-12-24T00:00:00Z", to: "2026-12-25T00:00:00Z", source: "explicit" },
      [], [], [], { state: "unreadable", detail: "403" }, [], "", [], [], [], [], [], armed,
    );
    expect(body).toContain("non-declared merge method (THI-5581)");
    expect(body).toContain("gate-armed-method pr=761");
    expect(body).toContain("--disable-auto");
    expect(body).toContain("--auto --merge");
    expect(body).toContain("never rewritten");
    expect(body).toContain("Merged armed with a non-declared auto-merge method (THI-5581):** 1");
  });

  test("selectNewFindings union (THI-5581 × THI-5987): armed-method findings coexist with direct-push/bypass families and keep one-alert-per-PR suppression", () => {
    const fresh = { prs: new Set(), fingerprints: new Set(), citations: new Set(), headCoverage: new Set(), desync: new Set(), directPush: new Set(), bypass: new Set(), methodMismatch: new Set() };
    const armed = [{ number: 761, method: "squash", enabled_by: "isaac1972", merged_at: MERGED_761, merged_by: "isaac1972" }];
    const pushes = [{ sha: "abc123def456", date: "2026-12-20T00:00:00Z", author: "someone" }];
    const bypass = [{ run: 42 }];
    const out = selectNewFindings(fresh, [761], [], [], [], pushes, bypass, armed);
    expect(out.methodMismatch).toHaveLength(1);
    expect(out.directPushes).toHaveLength(1);
    expect(out.bypass).toHaveLength(1);
    expect(out.violations).toEqual([]); // armed-method PR suppressed from the zero-approval table

    const partial = { ...fresh, directPush: new Set(["abc123d"]), bypass: new Set(["42"]) };
    const out2 = selectNewFindings(partial, [999], [], [], [], pushes, bypass, []);
    expect(out2.directPushes).toEqual([]); // already reported — deduped by sha prefix
    expect(out2.bypass).toEqual([]); // already reported — deduped by run id
    expect(out2.violations).toEqual([999]); // unrelated violation still reports
  });
});

// ------------------------------------------------------------ readProtection 404 classification (THI-5683)

describe("readProtection 404 classification (THI-5683): a token-limited read never classifies 'unprotected'", () => {
  // The 2026-12-24 false negative: `GET /branches/main/protection` is admin-only
  // and 404s for write-scoped tokens WHILE protection is on (GraphQL ground
  // truth that day: protected=true, 5 required checks, enforcement=everyone).
  // The old code mapped 404 → "unprotected", emitting a branch-NOT-protected
  // finding and downgrading the posture report. These tests fail against that
  // behavior (no fallback read, no "protected"/"unreadable" states).
  // Routes are matched by path suffix: the module captures REPO from env at
  // import time (empty locally, thingery/thingery in CI).
  const PROTECTION_SUFFIX = "/branches/main/protection";
  const BRANCH_SUFFIX = "/branches/main";
  const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
  const status = (code) => ({ ok: false, status: code, json: async () => null });

  const stubRoutes = (routes) => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        const path = String(url).replace(/^https:\/\/[^/]+/, "");
        const hit = path.endsWith(PROTECTION_SUFFIX)
          ? routes.protection
          : path.endsWith(BRANCH_SUFFIX)
            ? routes.branch
            : undefined;
        return Promise.resolve(hit ?? status(599));
      }),
    );
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("regression (the 2026-12-24 false negative): /protection 404 + branch read protection.enabled=true → 'protected', never 'unprotected', no branch-protection finding", async () => {
    stubRoutes({
      protection: status(404),
      branch: okJson({ name: "main", protection: { enabled: true, required_status_checks: { contexts: ["verify"] } } }),
    });
    const protection = await gate.readProtection();
    expect(protection.state).toBe("protected");
    expect(protection.state).not.toBe("unprotected");
    expect(protection.detail).toMatch(/enforcement/i); // annotation, not a finding
    expect(gate.driftEntries(protection)).toEqual([]); // must NOT emit a branch-protection finding
  });

  test("genuine finding: /protection 404 + branch read protection.enabled=false → 'unprotected' with the full baseline drift", async () => {
    stubRoutes({
      protection: status(404),
      branch: okJson({ name: "main", protection: { enabled: false } }),
    });
    const protection = await gate.readProtection();
    expect(protection.state).toBe("unprotected");
    const drift = gate.driftEntries(protection);
    expect(drift.length).toBeGreaterThan(0);
    expect(drift.every((d) => d.actual === "<branch not protected>")).toBe(true);
  });

  test("ambiguous path: both reads fail → 'unreadable', never 'unprotected'", async () => {
    stubRoutes({ protection: status(404), branch: status(403) });
    const protection = await gate.readProtection();
    expect(protection.state).toBe("unreadable");
    expect(protection.detail).toMatch(/404/);
    expect(protection.detail).toMatch(/403/);
    expect(gate.driftEntries(protection)).toEqual([]);
  });

  test("ambiguous payload: branch read 200 but protection.enabled missing → 'unreadable'", async () => {
    stubRoutes({ protection: status(404), branch: okJson({ name: "main" }) });
    const protection = await gate.readProtection();
    expect(protection.state).toBe("unreadable");
    expect(gate.driftEntries(protection)).toEqual([]);
  });

  test("invariant: a non-404 primary failure (403) classifies 'unreadable', never 'unprotected'", async () => {
    stubRoutes({ protection: status(403), branch: okJson({ name: "main" }) });
    const protection = await gate.readProtection();
    expect(protection.state).toBe("unreadable");
  });

  test("admin read still wins: /protection 200 → 'read' with baseline fields (behavior unchanged)", async () => {
    stubRoutes({
      protection: okJson({
        required_pull_request_reviews: { required_approving_review_count: 1, dismiss_stale_reviews: true },
        enforce_admins: { enabled: true },
      }),
    });
    const protection = await gate.readProtection();
    expect(protection.state).toBe("read");
    expect(protection.actual["required_pull_request_reviews.required_approving_review_count"]).toBe(1);
  });

  test("invariant pin: --fail-on-findings fails only on a genuine 'unprotected' — 'protected'/'unreadable' never fail the scan (THI-5683)", () => {
    const src = readFileSync(new URL("./check-merge-gate.mjs", import.meta.url), "utf8");
    expect(src).toContain('|| protection.state === "unprotected")');
    expect(src).not.toContain('|| protection.state !== "read")');
  });
});
