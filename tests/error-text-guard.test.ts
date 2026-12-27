// THI-5101 standing norm (docs/security.md §6, docs/metrics.md): error
// messages that can leave the process (telemetry captureException, logs) must
// never interpolate user-controlled values — nothing request-derived and no
// user-generated content. This test is the CI guard: it scans src/ error
// templates for such interpolation and fails the build on a hit.
//
// Scope: src/**.ts except src/import-cli/** (offline operator CLI — its
// errors never reach the served app's 500 path or PostHog). Internal
// identifiers (UUIDs, payment-intent ids, registry keys, enum values) are
// allowed; the marker list below targets request accessors and user-content
// fields. A legitimate exception needs a `thi-5101-allow` comment on the
// offending line (or the line above) plus a reviewer who can name why the
// value cannot be user-controlled.

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const SKIP_DIRS = new Set(["import-cli"]);

/** Error-constructor calls with a template-literal message. Template
 *  literals cannot contain raw backticks, so [^`]* is exact, not approximate. */
const ERROR_TEMPLATE =
  /\b(?:new\s+)?(?:Error|TypeError|RangeError|SyntaxError)\s*\(\s*`([^`]*)`/g;

/** Express request accessors — anything read off the request is user-controlled. */
const REQUEST_ACCESSOR =
  /\b(?:req|request)\s*\.\s*(?:body|query|params|headers|ip|files|originalUrl|url|path|get\s*\()/;
/** The web-pages param readers (paramStr narrows req.params; bodyStr-style
 *  helpers read parsed bodies) — same trust level as the accessors above. */
const PARAM_HELPERS = /\b(?:paramStr|bodyStr)\s*\(/;
/** User-generated content fields (DB values originating from seller/buyer input). */
const USER_CONTENT_FIELD =
  /\.\s*(?:email|title|description|display_name|displayName|contact)\b/i;
/** Interpolation inside the template — `${expr}`. */
const INTERP = /\$\{([^}]*)\}/g;

function tsFilesUnder(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...tsFilesUnder(full));
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

function violationsIn(source: string): string[] {
  const lines = source.split("\n");
  const violations: string[] = [];
  let match: RegExpExecArray | null;
  ERROR_TEMPLATE.lastIndex = 0;
  while ((match = ERROR_TEMPLATE.exec(source)) !== null) {
    const template = match[1];
    const lineNo = source.slice(0, match.index).split("\n").length;
    // Escape hatch: an explicit allow marker on the same or preceding line.
    const context = `${lines[lineNo - 2] ?? ""}\n${lines[lineNo - 1] ?? ""}`;
    if (context.includes("thi-5101-allow")) continue;
    for (const expr of template.matchAll(INTERP)) {
      const expression = expr[1];
      if (
        REQUEST_ACCESSOR.test(expression) ||
        PARAM_HELPERS.test(expression) ||
        USER_CONTENT_FIELD.test(expression)
      ) {
        violations.push(`src error template (line ${lineNo}) interpolates: ${expression.trim()}`);
      }
    }
  }
  return violations;
}

describe("error-text guard (THI-5101 norm)", () => {
  it("finds no user-controlled values interpolated into error templates", () => {
    const violations = tsFilesUnder(SRC_ROOT).flatMap((file) =>
      violationsIn(readFileSync(file, "utf8")).map((v) => `${path.relative(SRC_ROOT, file)}: ${v}`),
    );
    expect(violations).toEqual([]);
  });

  it("the scanner itself detects a planted violation (guard is not vacuous)", () => {
    const planted = [
      "export function f(req: { params: { id: string } }): void {",
      "  throw new Error(`item ${paramStr(req.params.id)} vanished`);",
      "}",
    ].join("\n");
    expect(violationsIn(planted)).toHaveLength(1);
    const plantedTitle = "throw new Error(`lost ${item.title}`);";
    expect(violationsIn(plantedTitle)).toHaveLength(1);
    // Internal ids and enum values stay allowed.
    expect(violationsIn("throw new Error(`no charge on ${charge.id}`);")).toEqual([]);
    expect(violationsIn("throw new Error(`bad mode ${mode}`);")).toEqual([]);
    // The allow marker suppresses a hit.
    const allowed = [
      "// thi-5101-allow: id is a server-generated UUID, not user input",
      "throw new Error(`gone ${paramStr(req.params.id)}`);",
    ].join("\n");
    expect(violationsIn(allowed)).toEqual([]);
  });
});
