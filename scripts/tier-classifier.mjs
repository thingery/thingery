#!/usr/bin/env node
/**
 * tier-classifier.mjs — machine-computed change-risk tier for every PR
 * (board D3, THI-5519; ADR 0007 change-risk-tier amendment; ships behind
 * the `TIER_CLASSIFIER` flag, default OFF — tiers are advisory until the
 * flag is flipped, and human cards keep working unchanged until then).
 *
 * Tiers, computed from the diff alone (+ PR author identity CLASS —
 * dependabot bot detection only):
 *   T0 — docs/tests-only/dependabot bumps: machine review, auto-merge
 *        eligible on green checks.
 *   T1 — normal code: machine review + queue; 15% seeded post-merge
 *        Security spot-audit; stratum-S2 diffs (routes/server, the web API
 *        tree on platform, new top-level src modules) are mandatory-audit.
 *   T2 — gate machinery + trust boundaries: Security review + human/board
 *        card; NEVER auto-merge. Tier lanes never override the author-
 *        identity rules of the merge gate (author != approver), and merges
 *        outside the sanctioned path are void at every tier.
 *
 * THIS MODULE IS THE CANONICAL TIER TABLE. It is self-protected: `scripts/**`
 * is itself T2, so changing tier rules requires the full review stack. No
 * duplicate table exists elsewhere — ADR 0007 and AGENTS.md reference this
 * config instead of restating it.
 *
 * Inputs (deterministic):
 *   - the changed-path set: union of old+new paths (renames count via the
 *     old path; deletions count — the path set, not the surviving hunk, is
 *     the signal);
 *   - added-line content: content classes are (a) the content-marker set of
 *     `.github/scripts/check-company-markers.sh` run repo-wide over ADDED
 *     lines (the canonical marker table stays in that script — the public
 *     content scan deliberately keeps its own pattern strings outside the
 *     scanned scope, and so does this module, by loading instead of
 *     restating), (b) secret-pattern hits from `.gitleaks.toml` custom
 *     rules plus a high-signal builtin set, (c) program ids inside
 *     `docs/specs/**`;
 *   - PR author identity class: dependabot bot detection only.
 *
 * Algorithm:
 *   1. T2 if ANY path matches a T2 glob or name-class, or any content
 *      class fires;
 *   2. else T0 only if ALL paths are in the T0 allowlist (dependabot bumps
 *      additionally require the bot author + manifest/lockfile consistency);
 *   3. else T1 (unmatched = T1).
 *
 * CLI:
 *   node scripts/tier-classifier.mjs --diff <base>...<head> [--author <login>] [--json]
 *
 * Exit codes: 0 classified, 2 usage/operational error. The classifier never
 * gates a merge by itself — it labels; lanes are enforced (only when
 * `TIER_CLASSIFIER=on`) by the review machinery, and the tier label travels
 * in merge evidence either way.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- flag

export const TIER_CLASSIFIER_FLAG_ENV = "TIER_CLASSIFIER";

/** Lane ENFORCEMENT (T0 auto-merge eligibility, T1 queue/spot-audit, T2
 * card) is armed only by an explicit `TIER_CLASSIFIER=on`; anything else —
 * unset included — is the default-OFF advisory posture (THI-5519 D3). */
export function laneEnforcementEnabled(env = process.env) {
  return (env[TIER_CLASSIFIER_FLAG_ENV] ?? "").trim().toLowerCase() === "on";
}

export const LANES = {
  T0: "machine review; auto-merge eligible on green checks",
  T1: "machine review + queue; 15% seeded post-merge Security spot-audit (S2 strata mandatory-audit)",
  T2: "Security review + human/board card; no auto-merge",
};

// ------------------------------------------------------- canonical table

/** T2 glob classes, public repo. Anchored, git-style: `**/` spans any
 * number of leading segments, a trailing `/**` matches the directory
 * itself plus everything under it, `*` stays inside one segment. */
export const T2_PATH_GLOBS = [
  ".github/**",
  ".gitleaks.toml",
  ".github/zizmor.yml", // subsumed by .github/**; kept for table fidelity with the AGENTS.md summary
  "scripts/**",
  "db/**",
  "**/migrations/**",
  "docs/adr/**",
  "docs/security*.md",
  "docs/db-migrations.md",
  "docs/specs/**",
  "website/**", // frozen legacy consumer site — company-side per a 2026-11-10 board ruling
  "skills/**",
  "plugins/**",
  "mcpb/**",
  "server.json",
  "glama.json",
  "llms-install.md",
  "SECURITY.md",
  "AGENTS.md",
  "src/auth.ts",
  "src/oauth*.ts",
  "src/chatgpt-oauth*.ts",
  "src/login-codes.ts",
  "src/passkeys.ts",
  "src/sessions*.ts",
  "src/mcp-gate.ts",
  "src/rate-limit.ts",
  "src/anon-page-limit.ts",
  "src/chat-limits.ts",
  "src/stripe.ts",
  "src/paypal-direct.ts",
  "src/fees.ts",
  "src/images.ts",
  "src/security-events.ts",
  "src/security-headers.ts",
  "src/llm-credentials.ts",
  "src/openai-apps-challenge.ts",
  "src/config.ts",
  "src/body-parsers.ts",
  "src/admin-views.ts",
];

/** `.env*` from the canonical table — basename prefix at ANY depth (env
 * files carry secret material wherever they sit, e.g. `apps/web/.env*` on
 * the platform side). */
export const T2_BASENAME_PREFIXES = [".env"];

/** T2 name-classes (both repos, any depth): basename contains the token,
 * case-insensitive — a new file matching anywhere is T2 from birth. */
export const T2_NAME_CLASSES = [
  "auth",
  "oauth",
  "session",
  "passkey",
  "login",
  "credential",
  "secret",
  "stripe",
  "paypal",
  "billing",
  "payout",
  "payment",
  "rate-limit",
  "upload",
  "admin",
  "migration",
];

/** T0 allowlist — ALL changed paths must match, and no content class may
 * have fired, for T0. */
export const T0_PATH_GLOBS = [
  "docs/**", // minus the T2 doc paths — those already fired in step 1
  "docs-site/**", // docs-site tree (F1, THI-5559 dry-run): pure docs, no T2 name-classes fire
  "README*",
  "CHANGELOG*",
  "LICENSE",
  "CONTRIBUTING.md",
  "examples/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/e2e/**",
  "**/fixtures/**",
  ".editorconfig",
];

/** ESLint/CI config is deliberately NOT in the T0 allowlist (T1 per the
 * policy) and neither is anything else unmatched. */

/** Dependency-bump paths a dependabot PR must stay inside for T0
 * consistency (manifests + lockfiles only). */
export const DEPENDABOT_PATH_GLOBS = [
  "**/package.json",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "go.mod",
  "go.sum",
  "Cargo.toml",
  "Cargo.lock",
  "requirements*.txt",
  "requirements*.in",
  "Pipfile",
  "Pipfile.lock",
  "poetry.lock",
  "Gemfile",
  "Gemfile.lock",
  "composer.json",
  "composer.lock",
];

/** The only bot identity class the classifier trusts for the dependabot
 * T0 lane (PR author identity CLASS — dependabot detection ONLY; no other
 * bot authorship is special). */
export const DEPENDABOT_LOGIN = "dependabot[bot]";

/** Stratum-S2 mandatory-audit surfaces (T1 only): routes/server here; the
 * platform twin classifies `apps/web/src/app/api/**` and its own src tree. */
export const S2_PATH_GLOBS = ["src/routes.ts", "src/server.ts"];
export const S2_NEW_TOPLEVEL_RE = /^src\/[^/]+\.ts$/;

/** Program ids inside specs are company choreography (the spec-scope
 * marker of the content scan); ADRs may cite their review trail, so the
 * class is scoped to `docs/specs/**` only. */
export const SPEC_ID_PATH_GLOBS = ["docs/specs/**"];
export const SPEC_ID_RE = /THI-[0-9]+/;

// ------------------------------------------------------------ glob engine

/** Translate one git-style glob (see T2_PATH_GLOBS) into an anchored
 * RegExp. Deterministic; throws on globs it cannot express faithfully. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (i === 0 && glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else if (i + 2 === glob.length && re.endsWith("/")) {
          re = re.slice(0, -1) + "(?:/.*)?";
          i += 1;
        } else if (i + 1 === glob.length) {
          re += ".*";
          i += 1;
        } else {
          throw new Error(`tier-classifier: unsupported glob shape: ${glob}`);
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

const compile = (globs) => globs.map((g) => ({ glob: g, re: globToRegExp(g) }));

const T2_COMPILED = compile(T2_PATH_GLOBS);
const T0_COMPILED = compile(T0_PATH_GLOBS);
const DEPENDABOT_COMPILED = compile(DEPENDABOT_PATH_GLOBS);
const S2_COMPILED = compile(S2_PATH_GLOBS);
const SPEC_ID_COMPILED = compile(SPEC_ID_PATH_GLOBS);

function matchesAny(path, compiled) {
  return compiled.find((c) => c.re.test(path))?.glob ?? null;
}

function normalizePath(p) {
  return String(p ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

// ------------------------------------------------------- content classes

/** High-signal builtin secret shapes — the floor under `.gitleaks.toml`
 * custom rules (which extend the gitleaks DEFAULT ruleset; the tier
 * classifier approximates that default set with these shapes plus the
 * repo's own custom rules). Built so the source never contains a string
 * that matches a secret rule itself (fragments are joined at runtime). */
export const BUILTIN_SECRET_RES = [
  new RegExp("-----BEGIN [A-Z ]*" + "PRIVATE KEY-----"),
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
  /\bghp_[A-Za-z0-9]{36}\b/,
  /\bgho_[A-Za-z0-9]{36}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk_live_[A-Za-z0-9]{16,}\b/,
  /\bwhsec_[A-Za-z0-9]{16,}\b/,
];

/** Parse `regex = '''…'''` / `regexes = ['''…''']` custom rules out of a
 * gitleaks TOML (single-line values only — the shape this repo's config
 * uses). Invalid regexes are skipped and counted; null on unreadable
 * input so the caller can record a note. */
export function parseGitleaksRegexes(tomlText) {
  if (typeof tomlText !== "string") return null;
  const out = [];
  let invalid = 0;
  for (const m of tomlText.matchAll(/^\s*(?:regex|regexes)\s*=\s*(.+)$/gm)) {
    for (const v of m[1].matchAll(/'''(.*?)'''/g)) {
      try {
        out.push(new RegExp(v[1]));
      } catch {
        invalid += 1;
      }
    }
  }
  return { patterns: out, invalid };
}

/** Parse the MARKERS array out of the content-scan shell script — the
 * canonical marker table stays THERE (outside the scanned scope); this
 * module loads it instead of restating it. Returns null when the source
 * is absent or has no parsable array. */
export function parseMarkersFromShell(shellText) {
  if (typeof shellText !== "string") return null;
  const block = shellText.match(/^MARKERS=\(\n([\s\S]*?)^\)/m);
  if (!block) return null;
  const patterns = [];
  for (const line of block[1].split("\n")) {
    const m = line.match(/^\s*'((?:[^'\\]|\\.)*)'/);
    if (m) {
      try {
        patterns.push(new RegExp(m[1]));
      } catch {
        return null; // a marker we cannot compile must not silently vanish
      }
    }
  }
  return patterns.length ? patterns : null;
}

const MARKER_SOURCE = join(REPO_ROOT, ".github", "scripts", "check-company-markers.sh");
const GITLEAKS_SOURCE = join(REPO_ROOT, ".gitleaks.toml");

const cache = new Map();
function cached(key, load) {
  if (!cache.has(key)) cache.set(key, load());
  return cache.get(key);
}

/** Content-marker patterns from the canonical shell source; empty set (+
 * recorded note) when the source is absent — on the platform twin there
 * is no such file and the marker class is intentionally empty there
 * (company content is native to that repo, not a boundary violation). */
export function loadMarkerPatterns() {
  return cached("markers", () => {
    try {
      const parsed = parseMarkersFromShell(readFileSync(MARKER_SOURCE, "utf8"));
      if (parsed) return { patterns: parsed, note: null };
      return { patterns: [], note: "marker-source-unparsable" };
    } catch {
      return { patterns: [], note: "marker-source-absent" };
    }
  });
}

/** Secret patterns: `.gitleaks.toml` custom rules + the builtin floor. A
 * missing/unparsable config degrades to the builtin floor with a recorded
 * note — the CI secret scan remains the enforcing control; this class only
 * raises the tier. */
export function loadGitleaksPatterns() {
  return cached("gitleaks", () => {
    const notes = [];
    let custom = [];
    try {
      const parsed = parseGitleaksRegexes(readFileSync(GITLEAKS_SOURCE, "utf8"));
      if (parsed) {
        custom = parsed.patterns;
        if (parsed.invalid) notes.push(`gitleaks-custom-invalid:${parsed.invalid}`);
      } else {
        notes.push("gitleaks-config-unparsable");
      }
    } catch {
      notes.push("gitleaks-config-absent");
    }
    return { patterns: [...custom, ...BUILTIN_SECRET_RES], notes };
  });
}

// ------------------------------------------------------------ classifier

/** Classify one change. Pure: all repo-file loading happens through the
 * pattern arguments (defaults resolve the in-repo canonical sources).
 * Returns { tier, reasons, s2Audit, notes } — deterministic iteration
 * order everywhere. */
export function classifyChange({
  paths,
  newPaths = [],
  addedLines = [],
  authorLogin = "",
  markerPatterns,
  gitleaksPatterns,
} = {}) {
  const notes = [];
  const reasons = [];
  const norm = [...new Set((paths ?? []).map(normalizePath).filter(Boolean))].sort();
  const newSet = new Set((newPaths ?? []).map(normalizePath));

  const markers = markerPatterns ?? loadMarkerPatterns().patterns;
  if (!markerPatterns && loadMarkerPatterns().note) notes.push(loadMarkerPatterns().note);
  const secrets = gitleaksPatterns ?? loadGitleaksPatterns().patterns;
  if (!gitleaksPatterns) notes.push(...loadGitleaksPatterns().notes);

  if (!norm.length) {
    return { tier: "T1", reasons: ["empty-diff:unmatched-defaults-T1"], s2Audit: false, notes };
  }

  // Step 1 — T2: path globs, basename prefixes, name-classes, content.
  for (const p of norm) {
    const glob = matchesAny(p, T2_COMPILED);
    if (glob) reasons.push(`t2:path-glob:${glob} (${p})`);
    const base = p.split("/").pop();
    for (const prefix of T2_BASENAME_PREFIXES) {
      if (base.startsWith(prefix)) reasons.push(`t2:basename-prefix:${prefix} (${p})`);
    }
    const lowerBase = base.toLowerCase();
    for (const cls of T2_NAME_CLASSES) {
      if (lowerBase.includes(cls)) reasons.push(`t2:name-class:${cls} (${p})`);
    }
  }
  for (const { path, text } of addedLines ?? []) {
    const p = normalizePath(path);
    markers.forEach((re, i) => {
      if (re.test(text)) reasons.push(`t2:content-marker:${i} (${p})`);
    });
    if (matchesAny(p, SPEC_ID_COMPILED) && SPEC_ID_RE.test(text)) {
      reasons.push(`t2:content-spec-id (${p})`);
    }
    secrets.forEach((re, i) => {
      if (re.test(text)) reasons.push(`t2:content-secret:${i} (${p})`);
    });
  }
  if (reasons.length) {
    return { tier: "T2", reasons, s2Audit: false, notes };
  }

  // Step 2 — T0: allowlist over ALL paths; dependabot bumps need the bot
  // author class AND manifest/lockfile consistency.
  const isDependabot = authorLogin === DEPENDABOT_LOGIN;
  const allT0 = norm.every((p) => matchesAny(p, T0_COMPILED));
  const depConsistent = isDependabot && norm.every((p) => matchesAny(p, DEPENDABOT_COMPILED));
  if (allT0 || depConsistent) {
    if (depConsistent && !allT0) reasons.push("t0:dependabot-manifest-lockfile-consistent");
    return { tier: "T0", reasons, s2Audit: false, notes };
  }

  // Step 3 — T1; flag the S2 mandatory-audit strata.
  const s2 = norm.some((p) => matchesAny(p, S2_COMPILED)) || [...newSet].some((p) => S2_NEW_TOPLEVEL_RE.test(p));
  if (s2) reasons.push("s2:mandatory-audit-stratum");
  return { tier: "T1", reasons, s2Audit: s2, notes };
}

// ----------------------------------------------------------------- CLI

function diffInputs(range) {
  const ns = execFileSync("git", ["diff", "--diff-filter=ACMRT", "--name-status", "-z", range], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const fields = ns.split("\0").filter((s) => s !== "");
  const paths = [];
  const newPaths = [];
  for (let i = 0; i < fields.length; ) {
    const status = fields[i++];
    if (status.startsWith("R") || status.startsWith("C")) {
      paths.push(fields[i++], fields[i++]); // old + new both in the path set
      if (status.startsWith("C")) newPaths.push(fields[i - 1]);
    } else {
      const p = fields[i++];
      paths.push(p);
      if (status === "A") newPaths.push(p);
    }
  }
  const patch = execFileSync("git", ["diff", "--diff-filter=ACMRT", "-U0", range], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const addedLines = [];
  let current = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) current = normalizePath(line.slice(4).replace(/^b\//, ""));
    else if (line.startsWith("+") && !line.startsWith("+++") && current) {
      addedLines.push({ path: current, text: line.slice(1) });
    }
  }
  return { paths, newPaths, addedLines };
}

async function main(argv) {
  let range = null;
  let author = "";
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--diff") range = argv[++i];
    else if (a === "--author") author = argv[++i];
    else if (a === "--json") json = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!range) throw new Error("usage: tier-classifier.mjs --diff <base>...<head> [--author <login>] [--json]");
  const { paths, newPaths, addedLines } = diffInputs(range);
  const result = classifyChange({ paths, newPaths, addedLines, authorLogin: author });
  if (json) {
    console.log(JSON.stringify({ ...result, lane: LANES[result.tier], enforcement: laneEnforcementEnabled() ? "on" : "off" }, null, 2));
  } else {
    console.log(`tier: ${result.tier}`);
    for (const r of result.reasons) console.log(`reason: ${r}`);
    for (const n of result.notes) console.log(`note: ${n}`);
    console.log(`s2-audit: ${result.s2Audit ? "yes" : "no"}`);
    console.log(`lane: ${LANES[result.tier]}`);
    console.log(`enforcement: ${laneEnforcementEnabled() ? "on" : "off (advisory until TIER_CLASSIFIER=on)"}`);
  }
  return 0;
}

const isDirectRun = process.argv[1]?.endsWith("tier-classifier.mjs");
if (isDirectRun) process.exitCode = await main(process.argv.slice(2)).catch((err) => {
  console.error(`tier-classifier: ${err.message}`);
  return 2;
});
