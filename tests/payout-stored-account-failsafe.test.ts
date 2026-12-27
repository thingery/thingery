// THI-5319 fail-safe — a stored Stripe connected account must be usable by
// the ACTIVE key. Payout readiness is derived from `stripe_account_id` +
// `stripe_onboarded_at` alone; a pre-flip TEST-mode id under the live key
// (THI-4940/THI-5317 prod evidence: 403 StripePermissionError /
// account_invalid on every stored id) makes rows flagged payout-ready that
// no payout can succeed against. Covered here: the mismatch classifier, the
// get-or-create re-onboard path (mismatch ⇒ stored id + onboarded flag
// cleared ⇒ readiness collapses to false ⇒ fresh active-key-owned account),
// unchanged behavior for usable/transient cases, and the balance sweep's
// reconciliation of unusable accounts (account_not_ready, not sweep_error).
// Stripe client faked — no network; DB-backed (skips without Postgres).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import Stripe from "stripe";
import { afterEach, afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getOrCreateStripeAccount,
  isDefinitiveAccountMismatch,
  clearUnusableStoredAccount,
  checkStoredAccountUsable,
  scrubStripeSecrets,
} from "../src/stripe.js";
import { runBalanceSweep } from "../src/balance-sweep.js";
import { setStripeForTests } from "../src/stripe.js";
import { registerTools } from "../src/tools.js";
import type StripeType from "stripe";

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

/** The exact prod answer (THI-5319 probe, 2026-12-23: live key → stored
 *  TEST-mode id): 403 StripePermissionError, code account_invalid. */
function prodShapeMismatchError(accountId: string): Stripe.StripeError {
  return new Stripe.errors.StripePermissionError({
    message:
      `The provided key 'sk_live_****' does not have access to account '${accountId}' ` +
      "(or that account does not exist). Application access may have been revoked.",
    code: "account_invalid",
    statusCode: 403,
  });
}

function transientError(): Stripe.StripeError {
  return new Stripe.errors.StripeAPIError({ message: "Internal server error", statusCode: 500 });
}

describe("isDefinitiveAccountMismatch (THI-5319 classifier)", () => {
  it("403 account_invalid (prod evidence shape) is definitive", () => {
    expect(isDefinitiveAccountMismatch(prodShapeMismatchError("acct_test_old"))).toBe(true);
  });

  it("resource_missing / 'No such account' are definitive", () => {
    const rm = new Stripe.errors.StripeInvalidRequestError({
      message: "No such connected account: 'acct_x'",
      code: "resource_missing",
      statusCode: 404,
    });
    expect(isDefinitiveAccountMismatch(rm)).toBe(true);
    const noCode = new Stripe.errors.StripeInvalidRequestError({
      message: "No such account: 'acct_y'",
      statusCode: 404,
    });
    expect(isDefinitiveAccountMismatch(noCode)).toBe(true);
  });

  it("transient failures (5xx, rate limit, connection, plain Error, null) are NOT mismatches", () => {
    expect(isDefinitiveAccountMismatch(transientError())).toBe(false);
    expect(
      isDefinitiveAccountMismatch(new Stripe.errors.StripeRateLimitError({ message: "Too many requests" })),
    ).toBe(false);
    expect(isDefinitiveAccountMismatch(new Stripe.errors.StripeConnectionError({ message: "conn reset" }))).toBe(false);
    expect(isDefinitiveAccountMismatch(new Error("boom"))).toBe(false);
    expect(isDefinitiveAccountMismatch(null)).toBe(false);
    expect(isDefinitiveAccountMismatch(undefined)).toBe(false);
  });
});

// THI-5319 R2 (THI-5459) — Stripe-message log hygiene. Stripe's own messages
// mask keys to prefix+last4 today, but that masking is the provider's
// behavior, not ours: one shared sanitizer scrubs key-shaped tokens before
// any third-party error text reaches a log line or an operator alert.
describe("scrubStripeSecrets (THI-5319 R2 sanitizer)", () => {
  it("replaces key-shaped tokens (sk_live/sk_test/rk/whsec) with ***", () => {
    expect(scrubStripeSecrets("key sk_live_abc123DEF leaked")).toBe("key *** leaked");
    expect(scrubStripeSecrets("key sk_test_5319xyz leaked")).toBe("key *** leaked");
    expect(scrubStripeSecrets("restricted rk_DEADBEEF99 leaked")).toBe("restricted *** leaked");
    expect(scrubStripeSecrets("whsec_1a2b3c4d5e leaked")).toBe("*** leaked");
    expect(scrubStripeSecrets("sk_live_a and sk_test_b")).toBe("*** and ***");
  });

  it("leaves non-secret text and already-masked shapes untouched", () => {
    expect(scrubStripeSecrets("The provided key 'sk_live_****' does not have access to account 'acct_x'.")).toBe(
      "The provided key 'sk_live_****' does not have access to account 'acct_x'.",
    );
    expect(scrubStripeSecrets("no tokens here acct_123 rk-safe workaround")).toBe(
      "no tokens here acct_123 rk-safe workaround",
    );
    expect(scrubStripeSecrets("")).toBe("");
  });
});

describe.skipIf(!available)("stored-account usability fail-safe (THI-5319, DB)", () => {
  let client: pg.Client;

  beforeAll(async () => {
    client = new pg.Client({ connectionString });
    await client.connect();
    await client.query(readFileSync(schemaPath, "utf8"));
    await client.query("TRUNCATE order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE");
  });
  afterAll(async () => {
    await client.end();
  });

  afterEach(() => {
    setStripeForTests(null);
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.SELLER_MANUAL_PAYOUTS;
    vi.restoreAllMocks();
  });

  const seedSeller = async (email: string, accountId: string | null, onboarded: boolean): Promise<string> => {
    const r = await client.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email, stripe_account_id, stripe_onboarded_at)
       VALUES ($1, 's', $2, $3, $4) RETURNING id`,
      [email, email, accountId, onboarded ? new Date() : null],
    );
    const sellerId = r.rows[0].id;
    await client.query(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country, is_default)
       VALUES ($1, 'Home', 'Seller', 'Street 1', 'City', '10111', 'EE', true)`,
      [sellerId],
    );
    return sellerId;
  };

  const sellerRow = async (sellerId: string) =>
    (
      await client.query<{
        stripe_account_id: string | null;
        stripe_onboarded_at: Date | null;
        payout_ready: boolean;
      }>(
        `SELECT stripe_account_id, stripe_onboarded_at,
                (stripe_account_id IS NOT NULL AND stripe_onboarded_at IS NOT NULL) AS payout_ready
           FROM sellers WHERE id = $1`,
        [sellerId],
      )
    ).rows[0];

  /** Fake Stripe client with a configurable stored-account probe. */
  function fakeStripe(probe: (accountId: string) => unknown): { client: StripeType; creates: string[] } {
    const creates: string[] = [];
    const client = {
      accounts: {
        retrieve: (accountId: string) => probe(accountId) as unknown,
      },
      v2: {
        core: {
          accounts: {
            create: () => {
              creates.push(`acct_fresh_${creates.length + 1}`);
              return { id: `acct_fresh_${creates.length}`, type: "none" };
            },
            update: () => ({}),
          },
          accountLinks: { create: () => ({ url: "https://onboard.test/x" }) },
        },
      },
    } as unknown as StripeType;
    return { client, creates };
  }

  it("stored TEST-mode id + live key ⇒ mismatch: stored id + onboarded flag cleared, fresh account created, seller NOT payout-ready (clean re-onboard)", async () => {
    const sellerId = await seedSeller("fs-mismatch@t.dev", "acct_stale_test_mode", true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client: stripe, creates } = fakeStripe((accountId) => {
      throw prodShapeMismatchError(accountId);
    });

    const id = await getOrCreateStripeAccount(sellerId, stripe);

    // Fresh active-key-owned account stored and returned…
    expect(id).toMatch(/^acct_fresh_/);
    expect(creates).toHaveLength(1);
    const row = await sellerRow(sellerId);
    expect(row.stripe_account_id).toBe(id);
    // …with the onboarded flag cleared: readiness derivation is FALSE until
    // the seller re-onboards (the activation state machine's last step).
    expect(row.stripe_onboarded_at).toBeNull();
    expect(row.payout_ready).toBe(false);
    // The mismatch is logged (never silent) — THI-6155 structured line.
    const clearLines = errSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((s) => s.includes("stored_account_mismatch_cleared"));
    expect(clearLines).toHaveLength(1);
    expect(JSON.parse(clearLines[0])).toMatchObject({
      route: "stripe.getOrCreateStripeAccount",
      code: "stored_account_mismatch_cleared",
      sellerId,
      accountId: "acct_stale_test_mode",
      reason: "account_invalid",
    });
  });

  it("usable stored id ⇒ unchanged behavior: same id returned, row untouched, no new account", async () => {
    const sellerId = await seedSeller("fs-usable@t.dev", "acct_usable_live", true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client: stripe, creates } = fakeStripe((accountId) => ({
      id: accountId,
      type: "none",
      country: "EE",
      capabilities: {},
    }));

    const id = await getOrCreateStripeAccount(sellerId, stripe);

    expect(id).toBe("acct_usable_live");
    expect(creates).toHaveLength(0);
    const row = await sellerRow(sellerId);
    expect(row.stripe_account_id).toBe("acct_usable_live");
    expect(row.stripe_onboarded_at).not.toBeNull();
    expect(row.payout_ready).toBe(true);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("transient probe failure ⇒ NOT a mismatch: stored id kept, behavior unchanged", async () => {
    const sellerId = await seedSeller("fs-transient@t.dev", "acct_transient", true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client: stripe, creates } = fakeStripe(() => {
      throw transientError();
    });

    const id = await getOrCreateStripeAccount(sellerId, stripe);

    expect(id).toBe("acct_transient");
    expect(creates).toHaveLength(0);
    const row = await sellerRow(sellerId);
    expect(row.stripe_account_id).toBe("acct_transient");
    expect(row.stripe_onboarded_at).not.toBeNull();
    expect(row.payout_ready).toBe(true);
    // Transient failures are loud but non-destructive.
    expect(errSpy.mock.calls.some((c) => String(c[0]).includes("transiently"))).toBe(true);
  });

  it("clearUnusableStoredAccount is CAS: never clobbers a newer stored id", async () => {
    const sellerId = await seedSeller("fs-cas@t.dev", "acct_old", true);
    await client.query("UPDATE sellers SET stripe_account_id = 'acct_newer' WHERE id = $1", [sellerId]);
    const cleared = await clearUnusableStoredAccount(sellerId, "acct_old");
    expect(cleared).toBe(false);
    const row = await sellerRow(sellerId);
    expect(row.stripe_account_id).toBe("acct_newer");
    expect(row.stripe_onboarded_at).not.toBeNull();
  });

  it("THI-5319 R2: probe.reason is scrubbed — a key-shaped token in a Stripe message never reaches logs (regression: fails against pre-R2 code)", async () => {
    const leaking = new Stripe.errors.StripePermissionError({
      // Hypothetical unmasked-provider shape — the sanitizer must not depend
      // on Stripe's own redaction (defense in depth).
      message: "The provided key 'sk_test_SECRETVALUE123' does not have access to account 'acct_x'.",
      code: "account_invalid",
      statusCode: 403,
    });
    const { client: stripe } = fakeStripe(() => {
      throw leaking;
    });

    const probe = await checkStoredAccountUsable("acct_x", stripe);

    expect(probe.usable).toBe(false);
    expect(probe.mismatch).toBe(true);
    expect(probe.reason).not.toContain("sk_test_SECRETVALUE123");
    expect(probe.reason).toContain("***");
    expect(probe.reason).toContain("account_invalid"); // type/code context preserved
  });
});

describe.skipIf(!available)("balance-sweep reconciliation of unusable stored accounts (THI-5319, DB)", () => {
  let db: pg.Client;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ["SELLER_MANUAL_PAYOUTS", "STRIPE_SECRET_KEY", "OPERATOR_ALERT_EMAIL", "PAYOUT_HOLDING_LIMIT_DAYS", "PAYOUT_AUTO_TRANSFER_DAYS", "PAYOUT_LIMIT_WARN_DAYS", "PAYOUT_ESCALATION_DAYS"];
  const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);

  /** Sweep fake: every call against the given accounts throws `err`
   *  (what Stripe actually does for an account the active key cannot use). */
  function sweepFake(errFor: (accountId: string) => Stripe.StripeError | null): { client: StripeType } {
    const probe = (accountId?: string) => {
      const err = errFor(accountId ?? "");
      if (err) throw err;
      return { id: accountId, type: "none", country: "EE", created: Math.floor(NOW / 1000), requirements: { past_due: [] }, external_accounts: { data: [{ id: "ba_1" }] }, metadata: {} };
    };
    return {
      client: {
        accounts: { retrieve: (a: unknown) => probe(typeof a === "string" ? a : (a as { id?: string })?.id) },
        balance: { retrieve: (_a: unknown, opts: { stripeAccount?: string }) => probe(opts?.stripeAccount) },
        payouts: {
          list: (_a: unknown, opts: { stripeAccount?: string }) => probe(opts?.stripeAccount),
          create: () => ({ id: "po_x", amount: 1, currency: "eur", status: "pending" }),
        },
        balanceSettings: { update: () => ({ payments: { payouts: { schedule: { interval: "manual" } } } }) },
      } as unknown as StripeType,
    };
  }

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    process.env.SELLER_MANUAL_PAYOUTS = "true";
    process.env.STRIPE_SECRET_KEY = "sk_test_5319";
    process.env.OPERATOR_ALERT_EMAIL = "ops-5319@example.test";
    process.env.PAYOUT_HOLDING_LIMIT_DAYS = "90";
    process.env.PAYOUT_AUTO_TRANSFER_DAYS = "75";
    process.env.PAYOUT_LIMIT_WARN_DAYS = "82";
    process.env.PAYOUT_ESCALATION_DAYS = "7";
  });

  afterAll(async () => {
    await db.end().catch(() => {});
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const seedCandidate = async (email: string, accountId: string): Promise<{ sellerId: string; accountId: string }> => {
    const r = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name, stripe_account_id, stripe_onboarded_at)
       VALUES ($1, 'x', 'FS Seller', $2, now()) RETURNING id`,
      [email, accountId],
    );
    return { sellerId: r.rows[0].id, accountId };
  };

  const rowOf = (sellerId: string) =>
    db
      .query<{ stripe_account_id: string | null; stripe_onboarded_at: Date | null }>(
        "SELECT stripe_account_id, stripe_onboarded_at FROM sellers WHERE id = $1",
        [sellerId],
      )
      .then((r) => r.rows[0]);

  it("stored account unusable by the active key ⇒ account_not_ready (not sweep_error) + stored id + onboarded flag cleared", async () => {
    const { sellerId, accountId } = await seedCandidate("fs-sweep-bad@t.dev", "acct_sweep_stale");
    const { client } = sweepFake(() => prodShapeMismatchError(accountId));

    const states = await runBalanceSweep({ now: NOW, stripe: client, sellerFilter: sellerId });

    const state = states.find((s) => s.accountId === accountId);
    expect(state?.classification).toBe("account_not_ready");
    expect(state?.detail).toMatch(/not usable by the active key/);
    const row = await rowOf(sellerId);
    expect(row.stripe_account_id).toBeNull();
    expect(row.stripe_onboarded_at).toBeNull();
  });

  it("transient Stripe failure ⇒ sweep_error, stored row untouched", async () => {
    const { sellerId, accountId } = await seedCandidate("fs-sweep-t@t.dev", "acct_sweep_transient");
    const { client } = sweepFake(() => transientError());

    const states = await runBalanceSweep({ now: NOW, stripe: client, sellerFilter: sellerId });

    const state = states.find((s) => s.accountId === accountId);
    expect(state?.classification).toBe("sweep_error");
    const row = await rowOf(sellerId);
    expect(row.stripe_account_id).toBe(accountId);
    expect(row.stripe_onboarded_at).not.toBeNull();
  });

  it("THI-5319 R2: sweep_error detail is scrubbed — a key-shaped token in an error message never reaches the run states/alerts (regression: fails against pre-R2 code)", async () => {
    const { sellerId, accountId } = await seedCandidate("fs-sweep-scrub@t.dev", "acct_sweep_scrub");
    const { client } = sweepFake(() =>
      new Stripe.errors.StripeAPIError({
        message: "balance retrieve failed with key sk_test_SWEEPSECRET9 — retry",
        statusCode: 500,
      }),
    );

    const states = await runBalanceSweep({ now: NOW, stripe: client, sellerFilter: sellerId });

    const state = states.find((s) => s.accountId === accountId);
    expect(state?.classification).toBe("sweep_error");
    expect(state?.detail).not.toContain("sk_test_SWEEPSECRET9");
    expect(state?.detail).toContain("***");
  });
});

// THI-5319 R1 (THI-5459) — probe completeness: the bare accounts.retrieve
// probe is not a universal liveness oracle. External Stripe-behavior evidence
// (carbon's connect implementation) shows an account revoked at the deeper
// platform-grant level can keep answering a bare retrieve while calls needing
// the deeper grant (account_links) surface the definitive "does not have
// access to account … (Application access may have been revoked)" error.
// Regression: get_payout_setup must run the SAME fail-safe on that path
// (clearUnusableStoredAccount CAS + re-onboard) — this test fails against the
// pre-R1 code, where the mismatch escaped as a generic tool error and the
// readiness flag stayed overstated.
describe.skipIf(!available)("get_payout_setup account-links fail-safe (THI-5319 R1 / THI-5459, DB)", () => {
  let client: pg.Client;

  beforeAll(async () => {
    client = new pg.Client({ connectionString });
    await client.connect();
    await client.query(readFileSync(schemaPath, "utf8"));
    await client.query("TRUNCATE order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE");
  });
  afterAll(async () => {
    await client.end();
  });

  afterEach(() => {
    setStripeForTests(null);
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.SELLER_MANUAL_PAYOUTS;
    vi.restoreAllMocks();
  });

  const seedReadySeller = async (email: string, accountId: string): Promise<string> => {
    const r = await client.query<{ id: string }>(
      `INSERT INTO sellers (api_key_hash, display_name, email, stripe_account_id, stripe_onboarded_at)
       VALUES ($1, 's', $2, $3, now()) RETURNING id`,
      [email, email, accountId],
    );
    const sellerId = r.rows[0].id;
    await client.query(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country, is_default)
       VALUES ($1, 'Home', 'Seller', 'Street 1', 'City', '10111', 'EE', true)`,
      [sellerId],
    );
    return sellerId;
  };

  const rowOf = async (sellerId: string) =>
    (
      await client.query<{
        stripe_account_id: string | null;
        stripe_onboarded_at: Date | null;
        payout_ready: boolean;
      }>(
        `SELECT stripe_account_id, stripe_onboarded_at,
                (stripe_account_id IS NOT NULL AND stripe_onboarded_at IS NOT NULL) AS payout_ready
           FROM sellers WHERE id = $1`,
        [sellerId],
      )
    ).rows[0];

  /** Fake Stripe: bare retrieve answers usable (the revoked-Express edge),
   *  account_links.create behaves per `linksFailFor` (deepest-grant surface). */
  function revokedEdgeStripe(linksFailFor: (accountId: string) => Stripe.StripeError | null): {
    client: StripeType;
    creates: string[];
    linkCalls: string[];
  } {
    const creates: string[] = [];
    const linkCalls: string[] = [];
    const client = {
      accounts: {
        retrieve: (accountId: string) => ({ id: accountId, type: "none", country: "EE", capabilities: {} }),
      },
      v2: {
        core: {
          accounts: {
            create: () => {
              creates.push(`acct_fresh_${creates.length + 1}`);
              return { id: `acct_fresh_${creates.length}`, type: "none" };
            },
            update: () => ({}),
          },
          accountLinks: {
            create: (arg: { account: string }) => {
              linkCalls.push(arg.account);
              const err = linksFailFor(arg.account);
              if (err) throw err;
              return { url: `https://onboard.test/${linkCalls.length}` };
            },
          },
        },
      },
    } as unknown as StripeType;
    return { client, creates, linkCalls };
  }

  const callSetup = async (sellerId: string) => {
    const registered = new Map<
      string,
      { handler: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content?: { text?: string }[] }> }
    >();
    registerTools(
      {
        registerTool(name: string, _config: unknown, handler: never) {
          registered.set(name, { handler });
        },
      } as never,
      { seller: { id: sellerId, display_name: "r1" } } as never,
    );
    const result = await registered.get("get_payout_setup")!.handler({});
    return {
      isError: result.isError === true,
      body: result.content?.[0]?.text ? JSON.parse(result.content[0].text) : null,
    };
  };

  it("deep-grant revocation (bare retrieve OK, account_links 403 account_invalid) ⇒ stored id + onboarded flag cleared, fresh account re-onboarded, link minted for the FRESH account", async () => {
    const sellerId = await seedReadySeller("r1-revoked@t.dev", "acct_revoked_express");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.STRIPE_SECRET_KEY = "sk_test_r1";
    const { client: stripe, creates, linkCalls } = revokedEdgeStripe((accountId) =>
      accountId === "acct_revoked_express" ? prodShapeMismatchError(accountId) : null,
    );
    setStripeForTests(stripe);

    const { isError, body } = await callSetup(sellerId);

    // The tool SUCCEEDS on the fresh account (the seller re-onboards in the
    // same call) — pre-R1 code surfaced a generic tool error instead.
    expect(isError).toBe(false);
    expect(body.stripe_account_id).toMatch(/^acct_fresh_/);
    expect(body.onboarding_url).toMatch(/^https:\/\/onboard\.test\//);
    // Exactly one fresh account, and the link was minted for IT — never a
    // second attempt against the revoked id.
    expect(creates).toHaveLength(1);
    expect(linkCalls).toEqual(["acct_revoked_express", creates[0]]);
    // Stored state repaired: fresh id, onboarded flag NULL ⇒ NOT payout-ready
    // until the seller finishes onboarding (readiness derivation collapses).
    const row = await rowOf(sellerId);
    expect(row.stripe_account_id).toBe(creates[0]);
    expect(row.stripe_onboarded_at).toBeNull();
    expect(row.payout_ready).toBe(false);
    // The fail-safe is loud (never silent) — THI-6155 structured line
    // (console + durable JSONL), codes only.
    const clearLines = errSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((s) => s.includes("stored_account_mismatch_cleared"));
    expect(clearLines).toHaveLength(1);
    expect(JSON.parse(clearLines[0])).toMatchObject({
      route: "tools.get_payout_setup",
      code: "stored_account_mismatch_cleared",
      sellerId,
      accountId: "acct_revoked_express",
      reason: "account_invalid",
    });
  });

  it("transient account_links failure ⇒ NOT a mismatch: generic tool error, stored id + onboarded flag untouched, no new account", async () => {
    const sellerId = await seedReadySeller("r1-transient@t.dev", "acct_links_transient");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.STRIPE_SECRET_KEY = "sk_test_r1t";
    const { client: stripe, creates, linkCalls } = revokedEdgeStripe(() => transientError());
    setStripeForTests(stripe);

    const { isError, body } = await callSetup(sellerId);

    // Transient failures propagate as the existing generic error — never
    // destructive on a Stripe outage.
    expect(isError).toBe(true);
    expect(String(body.error)).toMatch(/get_payout_setup failed/);
    expect(creates).toHaveLength(0);
    expect(linkCalls).toEqual(["acct_links_transient"]);
    const row = await rowOf(sellerId);
    expect(row.stripe_account_id).toBe("acct_links_transient");
    expect(row.stripe_onboarded_at).not.toBeNull();
    expect(row.payout_ready).toBe(true);
    expect(errSpy.mock.calls.some((c) => String(c[0]).includes("DEFINITIVE"))).toBe(false);
  });
});
