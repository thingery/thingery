// Tier-classifier incident-replay fixtures (board D3, THI-5519).
// Every case replays a live merge-gate incident; the classifier's verdict
// for each fixture is the acceptance bar recorded on THI-5525.
// NOTE: fixture strings that exercise the content classes are assembled
// from fragments at runtime so this source file never contains a literal
// that the scans it models could match (same technique as the canonical
// content scan's own fixtures).
import { describe, expect, test } from "vitest";
import {
  BUILTIN_SECRET_RES,
  classifyChange,
  globToRegExp,
  laneEnforcementEnabled,
  loadGitleaksPatterns,
  loadMarkerPatterns,
  parseGitleaksRegexes,
  parseMarkersFromShell,
} from "./tier-classifier.mjs";

// Content-class pattern fixtures, built from fragments on purpose.
// Phrase parts are split across LINES — never reassembled within one —
// so no scanned source line contains the marker phrase itself.
const MARKER_FIXTURE = [new RegExp("board " + "verdict")];
const MARKER_NOUN = "board";
const MARKER_LINE = `The ${MARKER_NOUN} ` + "verdict" + " was recorded on the issue.";
const GITLEAKS_FIXTURE = [new RegExp("ghp_" + "[A-Za-z0-9]{36}")];
const SECRET_LINE = "token = " + '"ghp_' + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8" + '"';
const PRIVATE_KEY_LINE = "-----BEGIN " + "RSA PRIVATE KEY-----";

const NONE = { markerPatterns: [], gitleaksPatterns: [] };

describe("glob engine", () => {
  test("table shapes translate faithfully", () => {
    expect(globToRegExp("db/**").test("db")).toBe(true);
    expect(globToRegExp("db/**").test("db/schema.sql")).toBe(true);
    expect(globToRegExp("**/migrations/**").test("a/b/migrations/x.sql")).toBe(true);
    expect(globToRegExp("**/migrations/**").test("migrations/x.sql")).toBe(true);
    expect(globToRegExp("docs/security*.md").test("docs/security-review.md")).toBe(true);
    expect(globToRegExp("docs/security*.md").test("docs/adr/security-review.md")).toBe(false);
    expect(globToRegExp("docs-site/**").test("docs-site/guides/share-your-listing.mdx")).toBe(true);
    expect(globToRegExp("docs-site/**").test("docs-site/docs.json")).toBe(true);
    expect(globToRegExp("docs-site/**").test("docs/guide.md")).toBe(false);
    expect(globToRegExp("**/*.test.*").test("tests/a.test.ts")).toBe(true);
    expect(globToRegExp("**/*.test.*").test("src/a.ts")).toBe(false);
    expect(globToRegExp("apps/web/src/app/(account)/account/billing/**").test("apps/web/src/app/(account)/account/billing/x.ts")).toBe(true);
  });
});

describe("incident replay", () => {
  test("merge-pr machinery edit is T2", () => {
    const r = classifyChange({ paths: ["scripts/merge-pr.mjs"], addedLines: [{ path: "scripts/merge-pr.mjs", text: "merge()" }], ...NONE });
    expect(r.tier).toBe("T2");
    expect(r.reasons.join(" ")).toContain("scripts/**");
  });

  test("program id added inside docs/specs is T2 (content class fires alongside the path glob)", () => {
    const r = classifyChange({
      paths: ["docs/specs/0042-summary.md"],
      addedLines: [{ path: "docs/specs/0042-summary.md", text: "Refs THI-1234 for the review trail." }],
      ...NONE,
    });
    expect(r.tier).toBe("T2");
    expect(r.reasons.join(" ")).toContain("t2:content-spec-id");
    expect(r.reasons.join(" ")).toContain("docs/specs/**");
  });

  test("deletion of the schema file is T2 via the path set alone", () => {
    const r = classifyChange({ paths: ["db/schema.sql"], addedLines: [], ...NONE });
    expect(r.tier).toBe("T2");
    expect(r.reasons.join(" ")).toContain("db/**");
  });

  test("tests-only diff is T0", () => {
    const r = classifyChange({
      paths: ["tests/parse-utils.test.ts", "src/parse-utils.test.ts"],
      addedLines: [{ path: "tests/parse-utils.test.ts", text: "expect(1).toBe(1);" }],
      ...NONE,
    });
    expect(r.tier).toBe("T0");
    expect(r.s2Audit).toBe(false);
  });

  test("docs-site docs.json is T0 (F1, THI-5559 dry-run replay of PR #708)", () => {
    const r = classifyChange({
      paths: ["docs-site/docs.json"],
      addedLines: [{ path: "docs-site/docs.json", text: "{ \"title\": \"Guides\" }" }],
      ...NONE,
    });
    expect(r.tier).toBe("T0");
    expect(r.s2Audit).toBe(false);
    expect(r.reasons.join(" ")).not.toContain("t2:");
  });

  test("docs-site guide mdx is T0 (F1, THI-5559 dry-run replay of PR #708)", () => {
    const r = classifyChange({
      paths: ["docs-site/guides/share-your-listing.mdx"],
      addedLines: [{ path: "docs-site/guides/share-your-listing.mdx", text: "Share your listing guide." }],
      ...NONE,
    });
    expect(r.tier).toBe("T0");
    expect(r.s2Audit).toBe(false);
    expect(r.reasons.join(" ")).not.toContain("t2:");
  });

  test("dependabot manifest+lockfile bump is T0", () => {
    const r = classifyChange({
      paths: ["package.json", "package-lock.json"],
      addedLines: [{ path: "package-lock.json", text: '"version": "2.0.1"' }],
      authorLogin: "dependabot[bot]",
      ...NONE,
    });
    expect(r.tier).toBe("T0");
    expect(r.reasons.join(" ")).toContain("dependabot");
  });

  test("identical bump by a human author is T1", () => {
    const r = classifyChange({
      paths: ["package.json", "package-lock.json"],
      addedLines: [{ path: "package-lock.json", text: '"version": "2.0.1"' }],
      authorLogin: "isaac1972",
      ...NONE,
    });
    expect(r.tier).toBe("T1");
    expect(r.s2Audit).toBe(false);
  });

  test("new unmatched src module is T1 with the mandatory-audit stratum", () => {
    const r = classifyChange({ paths: ["src/foo.ts"], newPaths: ["src/foo.ts"], addedLines: [], ...NONE });
    expect(r.tier).toBe("T1");
    expect(r.s2Audit).toBe(true);
  });

  test("renamed auth module is T2 via the old path (and the name-class)", () => {
    const r = classifyChange({ paths: ["src/auth.ts", "src/identity.ts"], addedLines: [], ...NONE });
    expect(r.tier).toBe("T2");
    expect(r.reasons.join(" ")).toContain("src/auth.ts");
    expect(r.reasons.join(" ")).toContain("name-class:auth");
  });

  test("frozen consumer site touch is T2", () => {
    const r = classifyChange({ paths: ["website/index.html"], addedLines: [{ path: "website/index.html", text: "<p>hi</p>" }], ...NONE });
    expect(r.tier).toBe("T2");
  });
});

describe("content classes", () => {
  test("content-marker line raises T2", () => {
    const r = classifyChange({
      paths: ["docs/guide.md"],
      addedLines: [{ path: "docs/guide.md", text: MARKER_LINE }],
      markerPatterns: MARKER_FIXTURE,
      gitleaksPatterns: [],
    });
    expect(r.tier).toBe("T2");
    expect(r.reasons.join(" ")).toContain("content-marker");
  });

  test("secret-pattern line raises T2, builtin floor included", () => {
    const gitleaks = classifyChange({
      paths: ["src/util.ts"],
      addedLines: [{ path: "src/util.ts", text: SECRET_LINE }],
      markerPatterns: [],
      gitleaksPatterns: GITLEAKS_FIXTURE,
    });
    expect(gitleaks.tier).toBe("T2");
    const builtin = classifyChange({
      paths: ["docs/notes.md"],
      addedLines: [{ path: "docs/notes.md", text: PRIVATE_KEY_LINE }],
      markerPatterns: [],
      gitleaksPatterns: BUILTIN_SECRET_RES,
    });
    expect(builtin.tier).toBe("T2");
  });

  test("marker source parses from the canonical shell script", () => {
    const loaded = loadMarkerPatterns();
    expect(Array.isArray(loaded.patterns)).toBe(true);
    expect(loaded.patterns.length).toBeGreaterThan(0);
  });

  test("shell MARKERS array parses", () => {
    const shell = ["MARKERS=(",
      "  'one\\ word'",
      "  'two'",
      ")",
    ].join("\n").replace("one\\ word", "one word");
    expect(parseMarkersFromShell(shell)).toEqual([new RegExp("one word"), new RegExp("two")]);
    expect(parseMarkersFromShell("no array here")).toBeNull();
  });

  test("gitleaks TOML custom rules parse and defaults load", () => {
    const toml = [
      "[[rules]]",
      "  id = 'thg-key'",
      "  regex = '''thg_[A-Za-z0-9_-]{20,}'''",
      "",
    ].join("\n");
    const parsed = parseGitleaksRegexes(toml);
    expect(parsed.patterns.length).toBe(1);
    expect(parsed.patterns[0].test("thg_" + "AbC_-123456789012345678")).toBe(true);
    const loaded = loadGitleaksPatterns();
    expect(loaded.patterns.length).toBeGreaterThan(BUILTIN_SECRET_RES.length);
  });
});

describe("flag posture", () => {
  test("lane enforcement is OFF unless explicitly on", () => {
    expect(laneEnforcementEnabled({})).toBe(false);
    expect(laneEnforcementEnabled({ TIER_CLASSIFIER: "off" })).toBe(false);
    expect(laneEnforcementEnabled({ TIER_CLASSIFIER: "on" })).toBe(true);
  });

  test("empty diff defaults to T1 (unmatched = T1)", () => {
    expect(classifyChange({ paths: [], ...NONE })).toMatchObject({ tier: "T1", s2Audit: false });
  });
});
