// THI-4227: /.well-known/agents.json is served at runtime from one of two
// repo variants — agents.json.express (flag off, Stripe-managed payouts) or
// agents.json.balance (flag on, seller balances) — selected by the
// deployment's SELLER_MANUAL_PAYOUTS env. Mirrors the SB-10 llms.txt split
// (tests/llms-txt-serving.test.ts); the drift this fixes: the hosted
// flag-on deployment served a static manifest pinned to the flag-off tool
// set, omitting the live get_seller_balance tool. Three layers:
//   1. selection behavior — the handler serves the variant file byte-identical
//      for the CURRENT env (flag off default, "1"/"true" flag on);
//   2. variant parity — both repo variants are distinct and non-empty (a
//      copy-paste drift to two identical files fails here);
//   3. wiring pin — src/index.ts registers the route before the static mount
//      (a revert to plain static serving of a single agents.json fails CI;
//      THI-1197 pattern).

import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import express from "express";

import { agentsJsonHandler, agentsJsonMode } from "../src/agents-json.js";
import { listenLocal } from "./listen-local.js";

const expressVariant = () =>
  readFileSync(new URL("../public/.well-known/agents.json.express", import.meta.url), "utf8");
const balanceVariant = () =>
  readFileSync(new URL("../public/.well-known/agents.json.balance", import.meta.url), "utf8");

const FLAG = "SELLER_MANUAL_PAYOUTS";

async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  app.get("/.well-known/agents.json", agentsJsonHandler);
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

describe("GET /.well-known/agents.json flag-selected variant (THI-4227)", () => {
  it("flag off (default) serves the express variant byte-identical", async () => {
    delete process.env[FLAG];
    expect(agentsJsonMode()).toBe("express");
    await withServer(async (base) => {
      const res = await fetch(`${base}/.well-known/agents.json`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.text()).toBe(expressVariant());
    });
  });

  it("flag on (\"1\" / \"true\") serves the balance variant byte-identical", async () => {
    for (const value of ["1", "true"]) {
      process.env[FLAG] = value;
      expect(agentsJsonMode()).toBe("balance");
      await withServer(async (base) => {
        const res = await fetch(`${base}/.well-known/agents.json`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("application/json");
        expect(await res.text()).toBe(balanceVariant());
      });
      delete process.env[FLAG];
    }
  });

  it("keeps both repo variants distinct (no copy-paste drift)", () => {
    const express = expressVariant();
    const balance = balanceVariant();
    expect(express.length).toBeGreaterThan(0);
    expect(balance.length).toBeGreaterThan(0);
    expect(express).not.toBe(balance);
    // Mode truthfulness is pinned for mode-true copy in
    // tests/discoverability-drift.test.ts; here just the headline split:
    // only the balance variant knows the flag-conditional balance tool.
    expect(express).not.toContain("get_seller_balance");
    expect(balance).toContain("get_seller_balance");
  });
});

// Mount-wiring drift pin (THI-1197 pattern): /.well-known/agents.json must
// come from the flag-selected route, registered before the static mount —
// not from a static file (a repo agents.json would freeze one mode's copy
// for both modes, the exact drift THI-4227 fixes).
const indexSrc = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

describe("production wiring pin (THI-4227)", () => {
  it("src/index.ts registers the agents.json route before the static mount", () => {
    const routeAt = indexSrc.indexOf('app.get("/.well-known/agents.json", agentsJsonHandler);');
    const staticAt = indexSrc.indexOf("app.use(express.static(publicDir,");
    expect(routeAt).toBeGreaterThan(-1);
    expect(staticAt).toBeGreaterThan(-1);
    expect(routeAt).toBeLessThan(staticAt);
  });
});
