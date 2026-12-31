// THI-6350: /llms-full.txt is the expanded companion of /llms.txt, served from
// the same two repo variants (llms-full.txt.express flag-off / llms-full.txt.balance
// flag-on) selected by the deployment's SELLER_MANUAL_PAYOUTS env. Four layers,
// mirroring the SB-10 llms.txt posture (tests/llms-txt-serving.test.ts):
//   1. selection behavior — the handler serves the variant file byte-identical
//      for the CURRENT env;
//   2. expansion shape — each variant starts with its base llms.txt variant
//      byte-identically (the expansion appends, it never mutates the base),
//      is strictly larger, and the two variants are distinct;
//   3. content truthfulness — the generated sections are really there (tool
//      JSON schemas, category taxonomy, order state machine) and mode-true:
//      the flag-conditional get_seller_balance schema exists only in the
//      balance variant;
//   4. wiring pin — src/index.ts registers the route before the static mount
//      (THI-1197 pattern), and the committed files match the generator output
//      (run npm run docs:llms-full after changing a tool, the category seed or
//      the transition table).

import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import express from "express";

import { llmsFullTxtHandler, llmsTxtMode } from "../src/llms-txt.js";
import { listenLocal } from "./listen-local.js";
import { renderLlmsFullBalance, renderLlmsFullExpress } from "../scripts/gen-llms-full.js";

const FLAG = "SELLER_MANUAL_PAYOUTS";

const expressVariant = () => readFileSync(new URL("../public/llms-full.txt.express", import.meta.url), "utf8");
const balanceVariant = () => readFileSync(new URL("../public/llms-full.txt.balance", import.meta.url), "utf8");
const baseVariant = (mode: "express" | "balance") =>
  readFileSync(new URL(`../public/llms.txt.${mode}`, import.meta.url), "utf8");

async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  app.get("/llms-full.txt", llmsFullTxtHandler);
  const server: Server = await listenLocal(app);
  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

afterEach(() => {
  delete process.env[FLAG];
});

describe("GET /llms-full.txt flag-selected variant (THI-6350)", () => {
  it("flag off (default) serves the express variant byte-identical", async () => {
    delete process.env[FLAG];
    expect(llmsTxtMode()).toBe("express");
    await withServer(async (base) => {
      const res = await fetch(`${base}/llms-full.txt`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/plain");
      expect(await res.text()).toBe(expressVariant());
    });
  });

  it("flag on (\"1\" / \"true\") serves the balance variant byte-identical", async () => {
    for (const value of ["1", "true"]) {
      process.env[FLAG] = value;
      expect(llmsTxtMode()).toBe("balance");
      await withServer(async (base) => {
        const res = await fetch(`${base}/llms-full.txt`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/plain");
        expect(await res.text()).toBe(balanceVariant());
      });
      delete process.env[FLAG];
    }
  });
});

describe("expansion shape", () => {
  it("each variant starts with its base llms.txt variant byte-identically and is strictly larger", () => {
    for (const [full, base] of [
      [expressVariant(), baseVariant("express")],
      [balanceVariant(), baseVariant("balance")],
    ] as const) {
      expect(full.startsWith(base)).toBe(true);
      expect(full.length).toBeGreaterThan(base.length);
    }
  });

  it("keeps the two variants distinct (they differ in tools and payout copy)", () => {
    expect(expressVariant()).not.toBe(balanceVariant());
    // Mode truthfulness (SB-10 §S7 posture): the flag-conditional tool's schema
    // exists only where the deployment registers the tool.
    expect(expressVariant()).not.toContain("### `get_seller_balance`");
    expect(balanceVariant()).toContain("### `get_seller_balance`");
  });
});

describe("generated sections are present and truthful", () => {
  it("carries the full MCP tool JSON schemas section with a real schema", () => {
    const full = balanceVariant();
    expect(full).toContain("## Full MCP tool JSON schemas");
    // A registered tool rendered with its access label and a JSON Schema block.
    const section = full.split("### `create_order`")[1]?.split("### `")[0] ?? "";
    expect(section).toContain("seller auth");
    expect(section).toContain("```json");
    expect(section).toContain('"shipping_address"');
  });

  it("carries the complete category taxonomy from the seed", () => {
    const full = balanceVariant();
    expect(full).toContain("## Complete category taxonomy");
    expect(full).toContain("### `sneakers` (leaf — parent: `shoes`)");
    // Declared attribute fields survive into the taxonomy.
    expect(full).toContain('"size_eu"');
  });

  it("carries the order state machine transition table", () => {
    const full = balanceVariant();
    expect(full).toContain("## Order state machine");
    expect(full).toContain("| 1 | *(none — creates the order)* | `pending` | `create_order` | `buyer` | — | reserved |");
    expect(full).toContain("*(terminal)*");
  });
});

// Mount-wiring drift pin (THI-1197 pattern): /llms-full.txt must come from the
// flag-selected route, registered before the static mount — same contract as
// /llms.txt.
const indexSrc = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

describe("production wiring pin (THI-6350)", () => {
  it("src/index.ts registers the llms-full.txt route before the static mount", () => {
    const routeAt = indexSrc.indexOf('app.get("/llms-full.txt", llmsFullTxtHandler);');
    const staticAt = indexSrc.indexOf("app.use(express.static(publicDir,");
    expect(routeAt).toBeGreaterThan(-1);
    expect(staticAt).toBeGreaterThan(-1);
    expect(routeAt).toBeLessThan(staticAt);
  });
});

describe("committed files match the generator (docs:llms-full)", () => {
  it("public/llms-full.txt.{express,balance} equal the rendered output", () => {
    expect(expressVariant()).toBe(renderLlmsFullExpress());
    expect(balanceVariant()).toBe(renderLlmsFullBalance());
  });
});
