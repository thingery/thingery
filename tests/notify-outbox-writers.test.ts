// THI-3863 (spec rev 9fecd3df; Security verdict THI-4172 APPROVE): static
// drift detector + namespace-guard tests for the ops.* email_outbox writer
// allowlist. No DB. Three layers:
//
//   1. Writer-file-set detector — every `INSERT INTO email_outbox` in src/
//      must live in the audited five-file allowlist. A sixth writer fails CI
//      until the allowlist is consciously updated — the review moment where
//      the invariant is re-affirmed (spec §4-D).
//   2. ops.* template pin — inside the writer files, quoted string literals
//      may start with "ops." only in operator.ts and only as the single
//      pinned ops.item_reported.v1. The scan is comment-aware (THI-4172
//      note 1): the operator.ts module header and docstrings mention the
//      literal too and must not trip the detector.
//   3. Namespace guards — the two generic writers (planAccountNotification,
//      planSecurityEmailRows) throw on reserved ops./operator. values and
//      proceed end-to-end on their legit namespaces (asserted against a fake
//      client — no DB, no mocks).

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { EMAIL_TEMPLATE_KEYS } from "../src/notify/templates.js";
import { planAccountNotification } from "../src/notify/items.js";
import { planSecurityEmailRows } from "../src/notify/seller-security.js";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

/** Audited writer allowlist (spec THI-3863 §2, base 346e2e8; re-verified at
 *  fa0e1ed by Security THI-4172). Posix paths relative to src/. */
const WRITER_ALLOWLIST = [
  "notify/fanout.ts",
  "notify/operator.ts",
  "notify/items.ts",
  "notify/seller-security.ts",
  "notify/digest.ts",
];
const OPS_WRITER = "notify/operator.ts";
const OPS_PINNED_TEMPLATE = "ops.item_reported.v1";

function listSrcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSrcFiles(p));
    else if (entry.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

/** Strip // and slash-star block comments while preserving string-literal
 *  content (single-, double-quoted, template). Single-pass state machine:
 *  comments are blanked out, strings copied verbatim (escapes honored).
 *  ${...} inside a template literal is treated as literal content —
 *  conservative: it can only over-preserve, never silently drop, an ops.*
 *  literal. */
function stripComments(src: string): string {
  let out = "";
  let i = 0;
  type State = "code" | "line" | "block" | "single" | "double" | "template";
  let state: State = "code";
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (state === "code") {
      if (c === "/" && next === "/") {
        state = "line";
        i += 2;
        out += "  ";
        continue;
      }
      if (c === "/" && next === "*") {
        state = "block";
        i += 2;
        out += "  ";
        continue;
      }
      if (c === "'") state = "single";
      else if (c === '"') state = "double";
      else if (c === "`") state = "template";
      out += c;
      i++;
      continue;
    }
    if (state === "line") {
      if (c === "\n") {
        state = "code";
        out += c;
      } else out += " ";
      i++;
      continue;
    }
    if (state === "block") {
      if (c === "*" && next === "/") {
        state = "code";
        out += "  ";
        i += 2;
        continue;
      }
      out += c === "\n" ? "\n" : " ";
      i++;
      continue;
    }
    // string states: copy verbatim, honoring escapes
    if (c === "\\") {
      out += src.slice(i, i + 2);
      i += 2;
      continue;
    }
    if ((state === "single" && c === "'") || (state === "double" && c === '"') || (state === "template" && c === "`")) {
      state = "code";
    }
    out += c;
    i++;
  }
  return out;
}

/** Quoted string-literal contents that start with "ops." on comment-stripped
 *  code — the ops.* template-value signature (spec §3: template starts with
 *  "ops."). Mid-string mentions (error copy, dedupe prefixes) are not
 *  template values and do not trip the pin. */
function opsTemplateLiterals(code: string): string[] {
  const hits: string[] = [];
  for (const m of code.matchAll(/(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g)) {
    if (m[2].startsWith("ops.")) hits.push(m[2]);
  }
  return hits;
}

function fakeClient(capture?: Array<{ sql: string; params: unknown[] }>): PoolClient {
  return {
    query: async (sql: string, params?: unknown[]) => {
      capture?.push({ sql, params: params ?? [] });
      if (sql.includes("INSERT INTO notifications")) return { rows: [{ id: "notif-1" }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
  } as unknown as PoolClient;
}

describe("ops.* outbox writer allowlist (THI-3863)", () => {
  it("drift detector: INSERT INTO email_outbox exists only in the audited five-file allowlist", () => {
    const writers = listSrcFiles(SRC)
      .filter((f) => readFileSync(f, "utf8").includes("INSERT INTO email_outbox"))
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .sort();
    expect(writers).toEqual([...WRITER_ALLOWLIST].sort());
  });

  it("ops.* pin: writer files carry no ops.* template literal except operator.ts's single pinned one", () => {
    for (const rel of WRITER_ALLOWLIST) {
      const hits = opsTemplateLiterals(stripComments(readFileSync(path.join(SRC, rel), "utf8")));
      if (rel === OPS_WRITER) expect(hits, OPS_WRITER).toEqual([OPS_PINNED_TEMPLATE]);
      else expect(hits, `${rel} must not write ops.* templates`).toEqual([]);
    }
  });

  it("registry reference lives in templates.ts (deployment-reserved renderers stay declared)", () => {
    expect(EMAIL_TEMPLATE_KEYS.opsSellerNotice).toBe("ops.seller_notice.v1");
  });

  it("detector self-test: comment mentions of ops.* are not literals", () => {
    const code = stripComments(
      [
        "// ops.seller_notice.v1 mentioned in a comment",
        "/* ops.* doc mention */",
        'const t = "ops.item_reported.v1"; // trailing ops.x mention',
        "const u = `operator.${kind}.v1`;",
      ].join("\n"),
    );
    expect(opsTemplateLiterals(code)).toEqual([OPS_PINNED_TEMPLATE]);
  });

  it("guard: planAccountNotification throws on reserved ops./operator. event types (before any DB use)", async () => {
    for (const eventType of ["ops.seller_notice", "operator.dead_letter", "ops.seller_notice.v1"]) {
      await expect(
        planAccountNotification({
          recipientId: "00000000-0000-0000-0000-000000000001",
          toEmail: "seller@example.test",
          eventType,
          role: "seller",
          subject: "payload-controlled copy must not ride the gate exemption",
          payload: { title: "Click here" },
          dedupeKey: `thi3864:${eventType}`,
        }),
      ).rejects.toThrow(/THI-3863/);
    }
  });

  it("guard: planSecurityEmailRows throws on reserved ops./operator. templates (before any DB use)", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    for (const template of ["ops.seller_notice", "operator.dead_letter"]) {
      await expect(
        planSecurityEmailRows(fakeClient(queries), {
          tos: ["seller@example.test"],
          template,
          payload: {},
          identity: `thi3864:${template}`,
        }),
      ).rejects.toThrow(/THI-3863/);
    }
    expect(queries).toHaveLength(0); // no queries ran — guard fired first
  });

  it("legit path: planAccountNotification accepts seller.* and derives the .v1 template (fake client, no DB)", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const id = await planAccountNotification({
      recipientId: "00000000-0000-0000-0000-000000000001",
      toEmail: "seller@example.test",
      eventType: "seller.payout_add_bank",
      role: "seller",
      subject: "Bank account added",
      payload: {},
      dedupeKey: "thi3864:legit",
      client: fakeClient(queries),
    });
    expect(id).toBe("notif-1");
    const outbox = queries.find((q) => q.sql.includes("INSERT INTO email_outbox"));
    expect(outbox).toBeDefined();
    expect(outbox?.params[3]).toBe("seller.payout_add_bank.v1");
  });

  it("legit path: planSecurityEmailRows accepts security.* and writes the .v1 template (fake client, no DB)", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    await planSecurityEmailRows(fakeClient(queries), {
      tos: ["seller@example.test", null],
      template: "security.bank_change",
      payload: { hold_until_iso: "2026-12-18T00:00:00.000Z" },
      identity: "thi3864:bank",
    });
    const outbox = queries.find((q) => q.sql.includes("INSERT INTO email_outbox"));
    expect(outbox).toBeDefined();
    expect(outbox?.params[2]).toBe("security.bank_change.v1");
    expect(queries.filter((q) => q.sql.includes("INSERT INTO email_outbox"))).toHaveLength(1); // null to skipped
  });
});
