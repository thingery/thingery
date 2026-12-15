// Two-identity-space contract — Security RV-3 (spec rev e01c1284, Phase 3).
//
// The canonical synthetic predicate (scripts/synthetic-sellers.sql) is the
// single source of truth for organic-vs-synthetic seller classification
// (docs/ops-smoke-policy.md "Audit"). This suite pins its identity contract
// in CI so a future predicate edit can never silently swallow the production
// namespace — the misclassification class that made a standing production
// account sweep/policy-targetable and got it direct-SQL-deleted twice:
//
//   FIXTURE space     rule-1 disposable forms `ops+thiXXX+<ts>@thingery.test`
//                     (and the predicate's legacy/test mail domains) MATCH
//                     the predicate — sweep-targetable, never hold content.
//   PRODUCTION space  standing first-party accounts `firstparty-<purpose>
//                     @thingery.dev` and arbitrary personal addresses on the
//                     company domain NEVER match — organic by construction
//                     (company-owned domain, `ops+` reserved to fixtures).
//
// The predicate is parsed from the SQL file itself (fail-closed on shape
// drift), never duplicated here. Prose contract:
// docs/ops-smoke-policy.md "Two identity spaces".
//
// Also pins the standing-exemption list post-exit state (the exit is the
// same change that landed this test): the list is empty and is expected to
// remain empty permanently; entries must keep passing the consumers'
// fail-closed format contract (empty list -> both consumers emit no
// exemption clause and no dead-exemption alarm, by their documented bash
// semantics: zero entries -> no exclusion predicate built).
//
// Pure file-contract suite: no database, no network.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const predicateSql = readFileSync(
  new URL("../scripts/synthetic-sellers.sql", import.meta.url),
  "utf8",
);
const exemptionsTxt = readFileSync(
  new URL("../scripts/synthetic-exemptions.txt", import.meta.url),
  "utf8",
);

// SQL LIKE -> RegExp (Postgres semantics: case-sensitive, whole-string).
// Supports exactly the wildcard forms the predicate file is allowed to use:
// `%` = any run of characters, `_` = one character; everything else is
// literal (regex metachars escaped — `ops+%` must not become a quantifier).
function likeToRegex(pattern: string): RegExp {
  let out = "^";
  for (const ch of pattern) {
    if (ch === "%") out += "[\\s\\S]*";
    else if (ch === "_") out += "[\\s\\S]";
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(out + "$");
}

// The predicate file's format contract (docs/ops-smoke-policy.md "Audit"):
// full-line `--` comments and blank lines only; consumers strip those and
// join the rest. Anything else in the file must land as a reviewed edit to
// this suite, never silently.
const predicateText = predicateSql
  .split("\n")
  .filter((line) => !line.startsWith("--") && line.trim() !== "")
  .join(" ")
  .trim();

const CLAUSE = /^s\.email LIKE '([^']*)'$/;
const terms = predicateText.split(" OR ").map((t) => t.trim());
const patterns: string[] = terms.map((term) => {
  const m = CLAUSE.exec(term);
  expect(m, `unexpected predicate fragment (shape drift): ${term}`).not.toBeNull();
  return m![1];
});

const matchesPredicate = (email: string): boolean =>
  patterns.some((p) => likeToRegex(p).test(email));

// The consumers' fail-closed exemptions contract (check-fixture-leaks.sh /
// daily-metrics.sh parse loop): strip full-line `#` comments and blank lines;
// every remaining line must be a strict exact email — no whitespace, no
// wildcards/quotes/inline-comment characters, no `--`, max 254 chars — or the
// consumer aborts with exit 2 rather than skipping the line.
const EXEMPTION_EMAIL = /^[A-Za-z0-9.+]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
function parseExemptions(raw: string): string[] {
  const entries: string[] = [];
  const lines = raw.split("\n");
  for (const [i, rawLine] of lines.entries()) {
    const line = rawLine.replace(/\r$/, "");
    if (line === "" || line.startsWith("#")) continue;
    expect(line.length, `synthetic-exemptions.txt line ${i + 1}: longer than 254 chars`).toBeLessThanOrEqual(254);
    expect(
      line,
      `synthetic-exemptions.txt line ${i + 1}: not a strict exact email (local@domain.tld; no wildcards/quotes/whitespace/inline comments)`,
    ).toMatch(EXEMPTION_EMAIL);
    expect(line, `synthetic-exemptions.txt line ${i + 1}: invalid shape (contains --)`).not.toMatch(/--/);
    entries.push(line);
  }
  return entries;
}

describe("synthetic predicate shape (scripts/synthetic-sellers.sql)", () => {
  it("parses into a non-empty disjunction of s.email LIKE terms", () => {
    expect(patterns.length).toBeGreaterThan(0);
    for (const p of patterns) expect(typeof p).toBe("string");
  });

  it("carries no production-namespace clause (no @thingery.dev carve-out)", () => {
    // No carve-outs in either direction: the bare company-owned production
    // domain never enters the predicate as a clause (docs/ops-smoke-policy.md
    // "Two identity spaces"). The fixture subdomains (test./demo.thingery.dev)
    // stay; a clause like '%@thingery.dev' would swallow the whole production
    // namespace. Belt-and-suspenders with the never-match tests below: shape
    // guard here, functional guarantee there.
    for (const p of patterns) {
      expect(p.endsWith("@thingery.dev"), `predicate clause for the production domain: ${p}`).toBe(false);
    }
  });
});

describe("fixture identity space (rule-1 disposable forms) MATCHES the predicate", () => {
  it("ops+thiXXX+<ts>@thingery.test forms match", () => {
    expect(matchesPredicate("ops+thi822+20261210t0516z@thingery.test")).toBe(true);
    expect(matchesPredicate("ops+thi4212+20261215t1930z@thingery.test")).toBe(true);
    expect(matchesPredicate("ops+thi999+19700101t000000z@thingery.test")).toBe(true);
  });

  it("other predicate-covered fixture domains still match", () => {
    expect(matchesPredicate("probe@example.com")).toBe(true);
    expect(matchesPredicate("legacy@test.thingery.dev")).toBe(true);
  });
});

describe("production identity space NEVER matches the predicate", () => {
  it("firstparty-feed@thingery.dev never matches", () => {
    expect(matchesPredicate("firstparty-feed@thingery.dev")).toBe(false);
  });

  it("a representative firstparty-<purpose>@thingery.dev never matches", () => {
    expect(matchesPredicate("firstparty-inventory@thingery.dev")).toBe(false);
    expect(matchesPredicate("firstparty-support@thingery.dev")).toBe(false);
  });

  it("an arbitrary personal address on the company domain never matches", () => {
    expect(matchesPredicate("local@thingery.dev")).toBe(false);
    expect(matchesPredicate("someone.else@thingery.dev")).toBe(false);
  });
});

describe("standing-exemptions list post-exit state (scripts/synthetic-exemptions.txt)", () => {
  it("parses clean under the consumers' fail-closed format contract", () => {
    expect(() => parseExemptions(exemptionsTxt)).not.toThrow();
  });

  it("is empty — the permanent expected state (empty-forever norm)", () => {
    // The single entry this list ever carried (the thi822 standing exception)
    // was removed the day its reason lapsed: the account was migrated out of
    // fixture identity space into the firstparty-<purpose>@thingery.dev
    // production space. The list is expected to remain empty permanently;
    // a future entry is a Security-gated, recorded-decision event and must
    // update this assertion in the same reviewed change — the consumers
    // build no exclusion clause for an empty list and the dead-exemption
    // alarm stays silent (their documented empty-list semantics).
    expect(parseExemptions(exemptionsTxt)).toEqual([]);
  });
});
