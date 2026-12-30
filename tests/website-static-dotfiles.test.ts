// THI-3419 / GH thingery/thingery#588 regression: /.well-known/agents.json
// returned 404 on the hosted service — the account-page static mount
// (src/index.ts) ran with serve-static's default dotfiles policy, and with
// serve-static 2.x / send 1.x the default drops every dot-directory segment
// (repro on the exact repo public/ tree: /robots.txt → 200,
// /.well-known/agents.json → 404). The mount now pins dotfiles: "allow",
// which is safe on this surface: public/ is repo-committed and its only
// dotfile content is .well-known/ — the inventory pin below fails
// CI if any future dotfile lands in public/ while "allow" is in effect.
// THI-4227: /.well-known/agents.json itself moved to the flag-selected route
// in src/agents-json.ts (registered before this mount); the variant files
// agents.json.express/.balance remain plain statics here, pinned
// byte-identical in tests/agents-json-serving.test.ts.
// Three layers, mirroring tests/draft-listing-body-cap.test.ts:
//   1. behavior — the static mount still serves the plain statics and never
//      invents dotfile content;
//   2. inventory — public/ carries no other dotfiles;
//   3. wiring pin — src/index.ts keeps the explicit dotfiles: "allow"
//      (a revert to default options fails CI; THI-1197 pattern).

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import { describe, expect, it } from "vitest";
import express from "express";
import { listenLocal } from "./listen-local.js";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

// Same mount as src/index.ts (kept textually in sync by the wiring pin below).
function buildApp(): Promise<Server> {
  const app = express();
  app.use(express.static(publicDir, { extensions: ["html"], dotfiles: "allow" }));
  return listenLocal(app);
}

async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
  const server = await buildApp();
  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("well-known statics serving (THI-3419, GH #588; THI-4227 route split)", () => {
  it("serves the plain statics and never lists dot-directories", async () => {
    await withServer(async (base) => {
      // robots.txt stands in for the plain statics (THI-2384 SB-10: /llms.txt
      // moved to the flag-selected route in src/llms-txt.ts; THI-4227:
      // /.well-known/agents.json likewise to src/agents-json.ts — both
      // registered before this mount; the variant files remain plain
      // statics here, pinned byte-identical in the serving tests).
      expect((await fetch(`${base}/robots.txt`)).status).toBe(200);
      expect((await fetch(`${base}/llms.txt.express`)).status).toBe(200);
      expect((await fetch(`${base}/llms.txt.balance`)).status).toBe(200);
      expect((await fetch(`${base}/.well-known/agents.json.express`)).status).toBe(200);
      expect((await fetch(`${base}/.well-known/agents.json.balance`)).status).toBe(200);
      // "allow" serves what exists in public/ — it invents nothing.
      expect((await fetch(`${base}/.secret`)).status).toBe(404);
      // Directory requests stay unlistable (serve-static has no index here).
      expect((await fetch(`${base}/.well-known/`)).status).toBe(404);
    });
  });
});

describe("public/ dotfile inventory (dotfiles:\"allow\" blast radius)", () => {
  it("public/ carries exactly the .well-known variant files", () => {
    const dotfiles: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir)) {
        const rel = prefix ? `${prefix}/${entry}` : entry;
        const abs = path.join(dir, entry);
        const isDir = statSync(abs).isDirectory();
        const dotted = rel.split("/").some((seg) => seg.startsWith("."));
        if (dotted && !isDir) dotfiles.push(rel);
        if (isDir) walk(abs, rel);
      }
    };
    walk(publicDir, "");
    expect(dotfiles).toEqual([".well-known/agents.json.balance", ".well-known/agents.json.express"]);
  });
});

// Mount-wiring drift pin (THI-1197 pattern, tests/draft-listing-body-cap.test.ts):
// index.ts reverting to default static options — the exact GH #588 drift — fails CI.
const indexSrc = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

describe("production wiring pin (THI-3419)", () => {
  it("src/index.ts serves the public dir with dotfiles: \"allow\"", () => {
    expect(indexSrc).toContain('express.static(publicDir, { extensions: ["html"], dotfiles: "allow" })');
  });
});
