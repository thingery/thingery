// THI-6155 — structured payout outcome log.
//
// Covered here: the emission unit (one JSON line per outcome, JSONL file
// capture under a mounted path, size-cap rotation, console-only degradation
// when the sink is unusable) and the /api/payouts/account-session route's
// non-200 outcome lines (route slug + machine code + HTTP status + seller
// id ONLY — with a no-leak assertion that a faked Stripe error message and
// request id never appear in any emitted line). Stripe client faked — no
// network; route tests are DB-backed (skip without Postgres).

import { existsSync, readFileSync, mkdtempSync, writeFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import crypto from "node:crypto";
import express, { type Express } from "express";
import type Stripe from "stripe";
import StripeCtor from "stripe";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mountApiRoutes } from "../src/routes.js";
import { SESSION_COOKIE, signSession } from "../src/auth.js";
import { setStripeForTests } from "../src/stripe.js";
import { logAccountSessionOutcome, logPayoutOutcome, resetPayoutOutcomeLogForTests } from "../src/payout-outcome-log.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
const connectionString =
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

async function dbAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => {});
    return false;
  }
}

const available = await dbAvailable();

/** Parse the emitted console lines into outcome objects. */
function outcomeLines(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls
    .map((c) => String(c[0]))
    .filter((s) => s.startsWith("{") && s.includes("POST /api/payouts/account-session"))
    .map((s) => JSON.parse(s) as Record<string, unknown>);
}

describe("payout outcome log emission (unit)", () => {
  let tmp: string;
  let errSpy: ReturnType<typeof vi.spyOn>;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "thi6155-"));
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const k of ["PAYOUT_OUTCOME_LOG_PATH", "PAYOUT_OUTCOME_LOG_MAX_BYTES"]) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    resetPayoutOutcomeLogForTests();
  });

  afterEach(() => {
    errSpy.mockRestore();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetPayoutOutcomeLogForTests();
  });

  it("route outcome: one JSON console line with route + code + status + seller id only", () => {
    logAccountSessionOutcome("stripe_mint_failed", 503, "seller-uuid-1");
    const lines = outcomeLines(errSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      route: "POST /api/payouts/account-session",
      code: "stripe_mint_failed",
      status: 503,
      sellerId: "seller-uuid-1",
    });
    // No-payload rule: the key set is CLOSED — only identifiers/machine codes.
    expect(Object.keys(lines[0]).sort()).toEqual(["code", "route", "sellerId", "status", "ts"]);
  });

  it("unauthenticated outcome: same line without a seller id", () => {
    logAccountSessionOutcome("session_required", 401);
    const lines = outcomeLines(errSpy);
    expect(lines[0]).toMatchObject({ code: "session_required", status: 401 });
    expect(lines[0].sellerId).toBeUndefined();
  });

  it("fail-safe clear outcome: machine reason code, no error text", () => {
    logPayoutOutcome({
      route: "stripe.getOrCreateStripeAccount",
      code: "stored_account_mismatch_cleared",
      sellerId: "seller-uuid-2",
      accountId: "acct_old_test",
      reason: "account_invalid",
    });
    const lines = errSpy.mock.calls.map((c) => String(c[0])).filter((s) => s.startsWith("{"));
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      route: "stripe.getOrCreateStripeAccount",
      code: "stored_account_mismatch_cleared",
      reason: "account_invalid",
    });
    expect(Object.keys(parsed).sort()).toEqual(["accountId", "code", "reason", "route", "sellerId", "ts"]);
  });

  it("durable capture: lines land in the JSONL file at PAYOUT_OUTCOME_LOG_PATH", () => {
    const file = path.join(tmp, "payout-outcomes.jsonl");
    process.env.PAYOUT_OUTCOME_LOG_PATH = file;
    resetPayoutOutcomeLogForTests();
    logAccountSessionOutcome("rate_limited", 429, "seller-uuid-3");
    logPayoutOutcome({ route: "balance-sweep", code: "stored_account_mismatch_cleared", sellerId: "s4", accountId: "acct_x", reason: "resource_missing" });
    const raw = readFileSync(file, "utf8").trimEnd().split("\n");
    expect(raw).toHaveLength(2);
    const first = JSON.parse(raw[0]) as Record<string, unknown>;
    expect(first).toMatchObject({ code: "rate_limited", status: 429, sellerId: "seller-uuid-3" });
    expect(raw[1]).toContain("stored_account_mismatch_cleared");
    // Every emitted line is also still on console.error (journald parity).
    expect(outcomeLines(errSpy)).toHaveLength(1);
  });

  it("rotation: file self-caps at the byte limit; at most current + one rotated neighbor", () => {
    const file = path.join(tmp, "payout-outcomes.jsonl");
    process.env.PAYOUT_OUTCOME_LOG_PATH = file;
    process.env.PAYOUT_OUTCOME_LOG_MAX_BYTES = "300";
    resetPayoutOutcomeLogForTests();
    for (let i = 0; i < 30; i++) logAccountSessionOutcome("internal_error", 500, `seller-${i}`);
    const dir = readdirSync(tmp);
    expect(dir.filter((f) => f.startsWith("payout-outcomes"))).toHaveLength(2); // current + .1
    for (const f of dir) {
      expect(statSync(path.join(tmp, f)).size).toBeLessThan(300 + 200); // cap + one line of slack
    }
    // The rotated neighbor exists and every line parses.
    expect(existsSync(file + ".1")).toBe(true);
    for (const f of dir) {
      for (const line of readFileSync(path.join(tmp, f), "utf8").trimEnd().split("\n")) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    }
  });

  it("unusable sink degrades to console-only, never throws", () => {
    // Parent "directory" is a FILE — every append must fail (ENOTDIR/EEXIST).
    const blocker = path.join(tmp, "blocker");
    writeFileSync(blocker, "not a dir");
    process.env.PAYOUT_OUTCOME_LOG_PATH = path.join(blocker, "sub", "log.jsonl");
    resetPayoutOutcomeLogForTests();
    expect(() => logAccountSessionOutcome("invalid_set", 400, "seller-uuid-5")).not.toThrow();
    expect(outcomeLines(errSpy)).toHaveLength(1);
    // The failure is remembered: a second call stays console-only (no retry churn).
    expect(() => logAccountSessionOutcome("invalid_set", 400, "seller-uuid-5")).not.toThrow();
    expect(outcomeLines(errSpy)).toHaveLength(2);
    expect(existsSync(path.join(blocker, "sub"))).toBe(false);
  });

  it("default path without a mounted directory: console-only, no stray dirs", () => {
    // No PAYOUT_OUTCOME_LOG_PATH; /app/logs does not exist on a dev host.
    expect(existsSync("/app/logs")).toBe(false);
    expect(() => logAccountSessionOutcome("session_required", 401)).not.toThrow();
    expect(outcomeLines(errSpy)).toHaveLength(1);
    expect(existsSync("/app")).toBe(false);
  });
});

describe.skipIf(!available)("THI-6155 account-session outcome lines (route)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  const savedEnv: Record<string, string | undefined> = {};
  const LEAK_MESSAGE = "Simulated Stripe outage THI6155LEAK does not have access to account";
  const LEAK_REQUEST_ID = "req_thi6155_leak";

  interface SellerHandle { id: string; cookie: string }

  async function mkSeller(opts: { takeoverBlock?: boolean } = {}): Promise<SellerHandle> {
    const tag = crypto.randomBytes(4).toString("hex");
    const r = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name, stripe_account_id, stripe_onboarded_at,
                            payout_takeover_block)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        `thi6155-${tag}-${crypto.randomUUID().slice(0, 8)}@example.test`,
        "x",
        "THI-6155 Seller",
        `acct_test_${tag}`,
        new Date(),
        opts.takeoverBlock ?? false,
      ],
    );
    const id = r.rows[0].id;
    return { id, cookie: `${SESSION_COOKIE}=${signSession(id)}` };
  }

  const post = (p: string, headers: Record<string, string>, body?: unknown) =>
    fetch(`${base}${p}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  /** Stripe fake mirroring the payout-endpoints harness; accountSessions.create
   *  overridable. A transport-shaped failure carries the leak markers so the
   *  no-payload assertion is meaningful. */
  function fakeStripe(overrides: Record<string, (arg: any) => unknown> = {}): Stripe {
    const base: Record<string, (arg: any) => unknown> = {
      "accounts.retrieve": () => ({
        id: "acct_snap", type: "none", country: "EE", capabilities: {},
        controller: { requirement_collection: "application" },
        created: Math.floor(Date.now() / 1000) - 86400 * 10,
      }),
      "balanceSettings.update": () => ({ payments: { payouts: { schedule: { interval: "manual" } } } }),
      "accountSessions.create": () => ({ client_secret: "accs_secret_test_1" }),
      ...overrides,
    };
    const client = {
      accounts: { retrieve: base["accounts.retrieve"] },
      balanceSettings: { update: base["balanceSettings.update"] },
      accountSessions: { create: base["accountSessions.create"] },
    } as unknown as Stripe;
    return client;
  }

  function transportError(): Stripe.StripeError {
    const e = new StripeCtor.errors.StripeAPIError({ message: LEAK_MESSAGE });
    (e as unknown as { requestId?: string }).requestId = LEAK_REQUEST_ID;
    return e;
  }

  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    for (const k of ["STRIPE_SECRET_KEY", "SELLER_MANUAL_PAYOUTS", "PUBLIC_BASE_URL", "PAYOUT_OUTCOME_LOG_PATH"]) {
      savedEnv[k] = process.env[k];
    }
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    process.env.SELLER_MANUAL_PAYOUTS = "true";
    process.env.STRIPE_SECRET_KEY = "sk_test_thi6155";
    process.env.PAYOUT_OUTCOME_LOG_PATH = path.join(mkdtempSync(path.join(os.tmpdir(), "thi6155-route-")), "payout-outcomes.jsonl");
    const app: Express = express();
    app.use(express.json({ limit: "100kb" }));
    mountApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });

  beforeEach(() => {
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    resetPayoutOutcomeLogForTests();
  });

  afterEach(() => {
    errSpy.mockRestore();
    setStripeForTests(null);
  });

  afterAll(async () => {
    server.close();
    await db.end().catch(() => {});
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("Stripe transport failure → 503: one structured line (code stripe_mint_failed), seller id, NO Stripe message/request id in ANY line", async () => {
    const s = await mkSeller();
    setStripeForTests(fakeStripe({ "accountSessions.create": () => { throw transportError(); } }));
    const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "balance" });
    expect(res.status).toBe(503);
    const lines = outcomeLines(errSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      route: "POST /api/payouts/account-session",
      code: "stripe_mint_failed",
      status: 503,
      sellerId: s.id,
    });
    expect(Object.keys(lines[0]).sort()).toEqual(["code", "route", "sellerId", "status", "ts"]);
    // No-payload rule (§6/C5/F2): neither the faked Stripe error message nor
    // the request id may surface — on stderr OR in the JSONL file.
    const everything = [
      ...errSpy.mock.calls.map((c) => String(c[0])),
      readFileSync(process.env.PAYOUT_OUTCOME_LOG_PATH!, "utf8"),
    ].join("\n");
    expect(everything).not.toContain("THI6155LEAK");
    expect(everything).not.toContain(LEAK_REQUEST_ID);
    expect(everything).not.toContain("does not have access");
  });

  it("early guards each emit their line: session_required (no seller id) and invalid_set", async () => {
    const r401 = await post("/api/payouts/account-session", {});
    expect(r401.status).toBe(401);
    const s = await mkSeller();
    const r400 = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "everything" });
    expect(r400.status).toBe(400);
    const lines = outcomeLines(errSpy);
    expect(lines.map((l) => l.code)).toEqual(["session_required", "invalid_set"]);
    expect(lines[0].sellerId).toBeUndefined();
    expect(lines[1]).toMatchObject({ status: 400, sellerId: s.id });
  });

  it("reauth_required and payout_takeover_blocked guards emit their lines with the seller id", async () => {
    const plain = await mkSeller(); // last_credential_auth_at NULL → activation refuses
    const r403 = await post("/api/payouts/account-session", { cookie: plain.cookie }, { set: "activation" });
    expect(r403.status).toBe(403);
    const blocked = await mkSeller({ takeoverBlock: true });
    const rBlock = await post("/api/payouts/account-session", { cookie: blocked.cookie }, { set: "balance" });
    expect(rBlock.status).toBe(403);
    const lines = outcomeLines(errSpy);
    expect(lines.map((l) => l.code)).toEqual(["reauth_required", "payout_takeover_blocked"]);
    expect(lines[0]).toMatchObject({ status: 403, sellerId: plain.id });
    expect(lines[1]).toMatchObject({ status: 403, sellerId: blocked.id });
  });

  it("rate_limited (21st mint of the hour) emits its line", async () => {
    const s = await mkSeller();
    setStripeForTests(fakeStripe());
    let saw429 = false;
    for (let i = 0; i < 21; i++) {
      const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "activation" });
      if (res.status === 429) saw429 = true;
    }
    expect(saw429).toBe(true);
    expect(outcomeLines(errSpy).some((l) => l.code === "rate_limited" && l.status === 429 && l.sellerId === s.id)).toBe(true);
  });

  it("unhandled throw → 500: internal_error line, no error text leak", async () => {
    const s = await mkSeller();
    setStripeForTests(fakeStripe({ "accountSessions.create": () => { throw new Error("boom-thi6155-secret"); } }));
    const res = await post("/api/payouts/account-session", { cookie: s.cookie }, { set: "balance" });
    expect(res.status).toBe(500);
    const lines = outcomeLines(errSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ code: "internal_error", status: 500, sellerId: s.id });
    const everything = [
      ...errSpy.mock.calls.map((c) => String(c[0])),
      readFileSync(process.env.PAYOUT_OUTCOME_LOG_PATH!, "utf8"),
    ].join("\n");
    expect(everything).not.toContain("boom-thi6155-secret");
  });
});
