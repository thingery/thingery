// THI-5447 — individual prefill for payout onboarding (parent THI-5352;
// Security THI-5356 APPROVE CONDITIONAL C1–C7; CEO sign-off 1924e982).
// Covered here: C1 fail-closed rejection mapping (no undeclared fallback
// create), C2 explicit entity choice (server-side parameterized, never
// inferred), C3 seller-confirmed sources (own address row by id), C4 exact
// field list on the wire, C5 PII redaction (nothing in responses or logs),
// C6 pre-onboarding guard (fail closed) — regression pins that FAIL against
// the parent commit (verified: see PR description). Stripe client faked
// (setStripeForTests) — no network; DB-backed (skips without Postgres).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import crypto from "node:crypto";
import express from "express";
import type Stripe from "stripe";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mountApiRoutes } from "../src/routes.js";
import { SESSION_COOKIE, signSession } from "../src/auth.js";
import { setStripeForTests, redactStripeAccount, payoutCountries } from "../src/stripe.js";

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

type Handler = (arg: any, opts: any) => unknown;

/** Stripe-shaped invalid_fields rejection (sandbox-probed machine shape on
 *  pin 2026-11-18.endive): error.code = "invalid_fields" + invalid_fields[]
 *  carrying field paths AND (hazard being guarded) echo values. */
function stripeInvalidFieldsError(fields: Array<{ field: string; message: string }>): unknown {
  const e = new Error(`Request req_test: ${fields.map((f) => f.message).join("; ")}`) as unknown as {
    code: string;
    raw: { code: string; invalid_fields: unknown[]; message: string; statusCode: number };
  };
  e.code = "invalid_fields";
  e.raw = { code: "invalid_fields", invalid_fields: fields, message: "identity.individual rejected", statusCode: 400 };
  return e;
}

/** Stripe fake recording every call; canned responses overridable per test.
 *  Extends the SB-3 fake with `v2.core.accounts.update` (THI-5447 server-side
 *  DOB + ToS preludes) — a revert to a create-only fake fails loudly. */
function fakeStripe(overrides: Record<string, Handler> = {}) {
  const calls: Array<{ method: string; arg: unknown; opts: unknown }> = [];
  const base: Record<string, Handler> = {
    "accounts.retrieve": () => ({
      id: "acct_r", type: "none", country: "EE", capabilities: {},
      controller: { requirement_collection: "application" },
      created: Math.floor(Date.now() / 1000) - 86400 * 10,
    }),
    "v2.core.accounts.create": () => ({ id: `acct_new_${calls.length}` }),
    "v2.core.accounts.update": () => ({ id: "acct_upd" }),
    "balanceSettings.update": () => ({ payments: { payouts: { schedule: { interval: "manual" } } } }),
    "accountSessions.create": () => ({ client_secret: "accs_secret_test_1" }),
    ...overrides,
  };
  const rec = (method: string, handler: Handler) => (arg: unknown, opts?: unknown) => {
    calls.push({ method, arg, opts });
    return handler(arg, opts);
  };
  const client = {
    accounts: { retrieve: rec("accounts.retrieve", base["accounts.retrieve"]) },
    v2: {
      core: {
        accounts: {
          create: rec("v2.core.accounts.create", base["v2.core.accounts.create"]),
          update: rec("v2.core.accounts.update", base["v2.core.accounts.update"]),
        },
      },
    },
    balanceSettings: { update: rec("balanceSettings.update", base["balanceSettings.update"]) },
    accountSessions: { create: rec("accountSessions.create", base["accountSessions.create"] ?? (() => ({}))) },
  } as unknown as Stripe;
  const of = (m: string) => calls.filter((c) => c.method === m);
  return { client, calls, of };
}

const GIVEN = "Mari";
const SURNAME = "Maasikas";
const PII_VALUE = `${GIVEN} ${SURNAME}`;

function profileBody(addressId: string) {
  return {
    selling_as: "individual",
    profile: {
      given_name: GIVEN,
      surname: SURNAME,
      date_of_birth: { day: 12, month: 3, year: 1990 },
      address_id: addressId,
      business_url: "https://thingery.dev/u/mari-1a2b",
    },
  };
}

describe.skipIf(!available)("THI-5447 individual prefill", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  const savedEnv: Record<string, string | undefined> = {};

  interface SellerHandle { id: string; cookie: string; addressId: string }

  /** Fresh seller row with one saved EE address (the payout country), a
   *  verified email, fresh credential auth (RA1), and no connected account
   *  yet. */
  async function mkSeller(): Promise<SellerHandle> {
    const tag = crypto.randomBytes(4).toString("hex");
    const r = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name, email_verified_at, email_verification_token_hash,
                            stripe_account_id, stripe_onboarded_at, last_credential_auth_at)
       VALUES ($1, 'x', 'Prefill Seller', now(), NULL, NULL, NULL, now()) RETURNING id`,
      [`pf-${tag}-${crypto.randomUUID().slice(0, 8)}@example.test`],
    );
    const id = r.rows[0].id;
    const a = await db.query<{ id: string }>(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country, is_default)
       VALUES ($1, 'Home', 'Prefill Seller', 'Pärnu mnt 12', 'Tartu', '51007', 'EE', true) RETURNING id`,
      [id],
    );
    return { id, cookie: `${SESSION_COOKIE}=${signSession(id)}`, addressId: a.rows[0].id };
  }

  const post = (p: string, cookie: string, body?: unknown) =>
    fetch(`${base}${p}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const dbState = async (sellerId: string) =>
    (
      await db.query<{ stripe_account_id: string | null; payout_entity_type: string | null }>(
        "SELECT stripe_account_id, payout_entity_type FROM sellers WHERE id = $1",
        [sellerId],
      )
    ).rows[0];

  beforeAll(async () => {
    for (const k of ["STRIPE_SECRET_KEY", "SELLER_MANUAL_PAYOUTS", "PUBLIC_BASE_URL"]) savedEnv[k] = process.env[k];
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
    process.env.SELLER_MANUAL_PAYOUTS = "true";
    process.env.PUBLIC_BASE_URL = "http://localhost:4123";
    process.env.STRIPE_SECRET_KEY = "sk_test_thi5447";
    const app = express();
    app.use(express.json({ limit: "100kb" }));
    mountApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });

  afterEach(() => {
    setStripeForTests(null);
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    server.close();
    await db.end().catch(() => {});
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // --- C2: explicit choice, server-side parameterized ----------------------

  it("C2: selling_as individual creates the account DECLARED + prefilled, entity type stored", async () => {
    const s = await mkSeller();
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, profileBody(s.addressId));
    expect(res.status).toBe(200);
    const created = fake.of("v2.core.accounts.create");
    expect(created).toHaveLength(1);
    const arg = created[0].arg as any;
    // C4 exact wire list — nothing beyond the documented fields:
    expect(arg.identity.entity_type).toBe("individual");
    expect(arg.identity.individual.given_name).toBe(GIVEN);
    expect(arg.identity.individual.surname).toBe(SURNAME);
    expect(arg.identity.individual.address).toEqual({ line1: "Pärnu mnt 12", city: "Tartu", postal_code: "51007", country: "EE" });
    expect(Object.keys(arg.identity.individual).sort()).toEqual(["address", "given_name", "surname"]);
    expect(Object.keys(arg.identity.individual.address).sort()).toEqual(["city", "country", "line1", "postal_code"]);
    expect(arg.defaults.profile.business_url).toBe("https://thingery.dev/u/mari-1a2b");
    expect(arg.include).toEqual(["configuration.recipient"]);
    // C5 (THI-5356 F2): the create response can no longer echo identity
    // fields — "identity" is dropped from include (asserted above); the
    // identity keys in the params are the write-only declaration itself.
    // Server-side preludes (CEO 1924e982): DOB + ToS attestation in ONE call.
    const upd = fake.of("v2.core.accounts.update");
    expect(upd).toHaveLength(1);
    // accounts.update(accountId, params) — the body rides the 2nd positional.
    expect(typeof upd[0].arg).toBe("string");
    const uarg = upd[0].opts as any;
    expect(uarg.identity.individual.date_of_birth).toEqual({ day: 12, month: 3, year: 1990 });
    expect(uarg.identity.attestations.terms_of_service.account.ip).toBeTruthy();
    expect(new Date(uarg.identity.attestations.terms_of_service.account.date).getTime()).not.toBeNaN();
    expect(Object.keys(uarg.identity.individual).sort()).toEqual(["date_of_birth"]);
    // Our DB is the only source of truth for the choice (Stripe write-only).
    expect(await dbState(s.id)).toEqual({ stripe_account_id: expect.any(String), payout_entity_type: "individual" });
  });

  it("C2: selling_as company stores the choice, keeps today's baseline shape", async () => {
    const s = await mkSeller();
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, { selling_as: "company" });
    expect(res.status).toBe(200);
    const arg = fake.of("v2.core.accounts.create")[0].arg as any;
    expect(arg.identity).toEqual({ country: "EE" }); // no declaration, no prefill
    expect(fake.of("v2.core.accounts.update")).toHaveLength(0);
    expect((await dbState(s.id)).payout_entity_type).toBe("company");
  });

  it("C2: absent selling_as keeps the baseline byte-shape and NULL entity type (existing callers unchanged)", async () => {
    const s = await mkSeller();
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, {});
    expect(res.status).toBe(200);
    const arg = fake.of("v2.core.accounts.create")[0].arg as any;
    expect(arg.identity).toEqual({ country: "EE" });
    expect(arg.include).toEqual(["configuration.recipient"]);
    expect(fake.of("v2.core.accounts.update")).toHaveLength(0);
    expect((await dbState(s.id)).payout_entity_type).toBeNull();
  });

  it("C2 fail closed: individual without profile → 400, no Stripe call, no account", async () => {
    const s = await mkSeller();
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, { selling_as: "individual" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("prefill_required");
    expect(fake.calls).toHaveLength(0);
    expect((await dbState(s.id)).stripe_account_id).toBeNull();
  });

  it("C2 fail closed: unknown selling_as value → 400 prefill_invalid", async () => {
    const s = await mkSeller();
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, { selling_as: "cooperative" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("prefill_invalid");
    expect(fake.calls).toHaveLength(0);
  });

  // --- C3: seller-confirmed sources only -----------------------------------

  it("C3 fail closed: address not owned by the seller → 400, no create", async () => {
    const s = await mkSeller();
    const other = await mkSeller();
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, profileBody(other.addressId));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("prefill_address_invalid");
    expect(fake.calls).toHaveLength(0);
    expect((await dbState(s.id)).stripe_account_id).toBeNull();
  });

  it("C3 fail closed: address in a different payout country → 400, no create", async () => {
    const s = await mkSeller();
    const foreign = await db.query<{ id: string }>(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country)
       VALUES ($1, 'Abroad', 'Prefill Seller', 'Via Roma 1', 'Milano', '20121', 'IT') RETURNING id`,
      [s.id],
    );
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, profileBody(foreign.rows[0].id));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("prefill_address_country");
    expect(fake.calls).toHaveLength(0);
    expect((await dbState(s.id)).stripe_account_id).toBeNull();
  });

  it("C3: prefill values come from the seller's own address row, never free text", async () => {
    const s = await mkSeller();
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const body = profileBody(s.addressId);
    // The client cannot smuggle an address payload — only the id is read.
    (body.profile as Record<string, unknown>).address = { line1: "Fake Street 1", city: "Nowhere", postal_code: "00000", country: "US" };
    await post("/api/payouts/account-session", s.cookie, body);
    const arg = fake.of("v2.core.accounts.create")[0].arg as any;
    expect(arg.identity.individual.address.line1).toBe("Pärnu mnt 12");
    expect(arg.identity.individual.address.country).toBe("EE");
  });

  // --- C1: fail closed on Stripe rejection (no undeclared fallback) --------

  it("C1: Stripe rejects the declaration → 422 with field paths, NO fallback create, no account stored", async () => {
    const s = await mkSeller();
    const fake = fakeStripe({
      "v2.core.accounts.create": (arg: any) => {
        if (arg?.identity?.entity_type === "individual") {
          throw stripeInvalidFieldsError([
            { field: "identity.individual.given_name", message: `Invalid given_name: ${PII_VALUE}` },
            { field: "identity.individual.address.line1", message: "Invalid address" },
          ]);
        }
        return { id: "acct_baseline_fallback" }; // a fallback create would surface THIS id
      },
    });
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, profileBody(s.addressId));
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("prefill_rejected");
    expect(body.fields).toEqual(["identity.individual.given_name", "identity.individual.address.line1"]);
    // Fail closed: exactly one create attempt — never a second, undeclared one.
    expect(fake.of("v2.core.accounts.create")).toHaveLength(1);
    expect(fake.of("v2.core.accounts.create")[0].arg).toHaveProperty("identity.entity_type", "individual");
    expect((await dbState(s.id)).stripe_account_id).toBeNull();
    expect((await dbState(s.id)).payout_entity_type).toBeNull();
  });

  it("C1: prelude (DOB/ToS) rejection → 422 with field paths, update attempted once", async () => {
    const s = await mkSeller();
    const fake = fakeStripe({
      "v2.core.accounts.update": () => {
        throw stripeInvalidFieldsError([{ field: "identity.individual.date_of_birth.day", message: "Invalid day" }]);
      },
    });
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, profileBody(s.addressId));
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("prefill_rejected");
    expect(body.fields).toEqual(["identity.individual.date_of_birth.day"]);
    expect(fake.of("v2.core.accounts.update")).toHaveLength(1);
  });

  // --- C5: no PII in responses or logs -------------------------------------

  it("C5: rejection response + all log lines carry field paths only, never name/address values", async () => {
    const s = await mkSeller();
    const fake = fakeStripe({
      "v2.core.accounts.create": () => {
        throw throwWith(stripeInvalidFieldsError([{ field: "identity.individual.given_name", message: `Invalid value: ${PII_VALUE}` }]), {
          raw_message_with_pii: `invalid given_name '${PII_VALUE}' for account`,
        });
      },
    });
    setStripeForTests(fake.client);
    const spies = ["log", "error", "warn", "info"].map((m) => vi.spyOn(console, m as "log").mockImplementation(() => {}));
    const res = await post("/api/payouts/account-session", s.cookie, profileBody(s.addressId));
    const text = await res.text();
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(PII_VALUE);
        expect(JSON.stringify(call)).not.toContain("Pärnu mnt 12");
      }
    }
    expect(text).not.toContain(PII_VALUE);
    expect(text).not.toContain("Pärnu mnt 12");
    expect(text).toContain("identity.individual.given_name");
  });

  it("C5: redactStripeAccount drops everything but ids/capability state", () => {
    const redacted = redactStripeAccount({
      id: "acct_x",
      country: "EE",
      type: "none",
      closed: false,
      capabilities: { transfers: "active" },
      identity: { individual: { given_name: GIVEN, surname: SURNAME, address: { line1: "Pärnu mnt 12" } } },
      requirements: { currently_due: ["individual_verification.document"] },
    });
    expect(redacted).toEqual({ id: "acct_x", country: "EE", type: "none", closed: false, transfers_active: true });
    expect(JSON.stringify(redacted)).not.toContain(PII_VALUE);
    expect(JSON.stringify(redacted)).not.toContain("Pärnu mnt 12");
    expect(JSON.stringify(redacted)).not.toContain("requirements");
  });

  // --- C6: prefill writes are pre-onboarding only (guard, fail closed) ------

  it("C6: prefill refused when transfers capability is already active → 409, no update call", async () => {
    const s = await mkSeller();
    const fake = fakeStripe({
      "accounts.retrieve": () => ({ id: "acct_r", type: "none", country: "EE", capabilities: { transfers: "active" } }),
    });
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, profileBody(s.addressId));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("prefill_not_allowed");
    expect(fake.of("v2.core.accounts.update")).toHaveLength(0);
    expect(fake.of("accountSessions.create")).toHaveLength(0);
  });

  it("C6: prefill refused for legacy v1 accounts → 409, no update call", async () => {
    const s = await mkSeller();
    const fake = fakeStripe({
      "accounts.retrieve": () => ({ id: "acct_legacy", type: "express", country: "EE", capabilities: {} }),
    });
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", s.cookie, profileBody(s.addressId));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("prefill_not_allowed");
    expect(fake.of("v2.core.accounts.update")).toHaveLength(0);
  });

  it("C6: syncPayoutCountry stays a no-op for active-transfer accounts (existing guard intact)", async () => {
    // An already-onboarded seller replays the account-session mint: the early
    // return path runs syncPayoutCountry, which must NOT issue any update.
    const tag = crypto.randomBytes(4).toString("hex");
    const r = await db.query<{ id: string }>(
      `INSERT INTO sellers (email, password_hash, display_name, email_verified_at, email_verification_token_hash,
                            stripe_account_id, stripe_onboarded_at, last_credential_auth_at)
       VALUES ($1, 'x', 'Live Seller', now(), NULL, $2, now(), now()) RETURNING id`,
      [`pf-live-${tag}@example.test`, `acct_live_${tag}`],
    );
    const fake = fakeStripe({
      "accounts.retrieve": () => ({ id: `acct_live_${tag}`, type: "none", country: "EE", capabilities: { transfers: "active" } }),
    });
    setStripeForTests(fake.client);
    const res = await post("/api/payouts/account-session", `${SESSION_COOKIE}=${signSession(r.rows[0].id)}`, {});
    expect(res.status).toBe(200);
    expect(fake.of("v2.core.accounts.update")).toHaveLength(0);
    expect(fake.of("v2.core.accounts.create")).toHaveLength(0);
  });

  // --- input validation mirrors Stripe constraints --------------------------

  it("rejects an impossible calendar date (Feb 30) before any Stripe call", async () => {
    const s = await mkSeller();
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const body = profileBody(s.addressId);
    (body.profile as any).date_of_birth = { day: 30, month: 2, year: 1990 };
    const res = await post("/api/payouts/account-session", s.cookie, body);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("prefill_invalid");
    expect(fake.calls).toHaveLength(0);
  });

  it("rejects an http:// business_url (https only)", async () => {
    const s = await mkSeller();
    const fake = fakeStripe();
    setStripeForTests(fake.client);
    const body = profileBody(s.addressId);
    (body.profile as any).business_url = "http://thingery.dev/u/mari-1a2b";
    const res = await post("/api/payouts/account-session", s.cookie, body);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("prefill_invalid");
    expect(fake.calls).toHaveLength(0);
  });

  // --- /api/me additive payout payload (THI-5354 item) ----------------------

  it("/api/me payouts gains entity_type, keeps the existing booleans", async () => {
    const s = await mkSeller();
    await db.query("UPDATE sellers SET stripe_account_id = 'acct_me_test', payout_entity_type = 'individual' WHERE id = $1", [s.id]);
    const res = await fetch(`${base}/api/me`, { headers: { cookie: s.cookie } });
    const body = await res.json();
    expect(body.seller.payouts).toEqual({ configured: true, started: true, onboarded: false, entity_type: "individual" });
    await db.query("UPDATE sellers SET payout_entity_type = NULL WHERE id = $1", [s.id]);
    const again = await (await fetch(`${base}/api/me`, { headers: { cookie: s.cookie } })).json();
    expect(again.seller.payouts.entity_type).toBeNull();
  });

  it("supported-countries list unchanged (prefill adds no new collection)", () => {
    expect(payoutCountries()).toContain("EE");
  });
});

/** Attaches a PII-bearing message to the thrown error, modeling the hazard
 *  Security flagged (THI-5356 F2): an echo path that would log the raw body. */
function throwWith(err: unknown, extra: Record<string, string>): unknown {
  const e = err as { raw?: Record<string, unknown> };
  Object.assign(e.raw ?? {}, extra);
  e.raw!.message_with_pii = extra.raw_message_with_pii;
  return e;
}
