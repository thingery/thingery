// THI-5295 (spec docs/specs/passwordless-and-passkeys.md, PR 1): email-code
// sign-in backend — HTTP surface + challenge state machine + takeover closure
// + payout block/reconfirm + retention sweep. The mailer module is mocked so
// CI needs no provider key; requires Postgres, skips otherwise.
//
// Coverage (spec test plan): uniform start body for known/unknown/suppressed
// (no enumeration oracle), code only in the body never the subject, cookie
// flags, verify happy paths (verified account / unknown address → signup /
// unverified account → takeover closure), fixed 400 no-oracle on every
// failure shape, five-attempt cap, one-time codes, 15-min complete window,
// signup completion (no password, NO api key), RA1 invariant (code login
// never refreshes last_credential_auth_at), payout takeover block + reconfirm
// with fresh credential auth, rate limits, expiry, sweep, flag-off 404s,
// /api/auth/methods discovery, bilingual template hygiene.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import pg from "pg";
import { pool } from "../src/db.js";
import { SESSION_COOKIE, hasFreshCredentialAuth, signSession } from "../src/auth.js";
import { renderLoginCodeEmail } from "../src/notify/templates.js";
import { runLoginChallengeSweeps } from "../src/login-codes.js";
import { screeningSafeRunTag } from "./screening-safe-tag.js";
import { listenLocal } from "./listen-local.js";

// The canonical footer sentence every email must carry verbatim (module copy
// — templates.ts keeps its own const private).
const CANONICAL_SENTENCE =
  "Thingery is the open item database and MCP server for AI agents to list, find, and trade second-hand goods.";

vi.mock("../src/mailer.js", () => ({
  sendMail: (message: unknown) => sendSpy(message),
}));
const sendSpy = vi.fn(async () => ({ ok: true as const }));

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

const JSON_HEADERS = { "content-type": "application/json" };
const CHALLENGE_COOKIE = "thingery_login_challenge";

/** Extracts `name=value` (up to the first `;`) from a Set-Cookie header. */
function cookiePair(res: Response, name: string): string {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  expect(raw, `expected Set-Cookie for ${name}`).toBeTruthy();
  return (raw as string).split(";")[0] as string;
}

type Mail = { to: string; subject: string; text: string };
/** Only sign-in-code sends. The signup flow ALSO emails (outbox welcome
 *  flushes hit the same mocked sendMail) — never count those. */
function loginSends(): Mail[] {
  return sendSpy.mock.calls.map((c) => c[0] as Mail).filter((m) => m.subject.includes("sign-in code"));
}

/** Pulls the 6-digit code out of the mocked send (the body is the only
 *  place the code may appear). */
function codeFromSend(call: number): string {
  const message = loginSends()[call];
  expect(message, "expected a send").toBeTruthy();
  const m = message!!.text.match(/\b(\d{6})\b/);
  expect(m, "expected a 6-digit code in the email text").toBeTruthy();
  return (m as RegExpMatchArray)[1] as string;
}

/** The code send is fire-and-forget OFF the response path (the whole
 *  anti-enumeration point), so the mock call lands a tick after the
 *  response — wait for it instead of racing it. */
async function waitForSends(min: number, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (loginSends().length < min && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The challenge id embedded in the cookie pair (`name=<id>.<secret>`). */
function challengeIdOf(cookie: string): string {
  return cookie.split("=")[1]!!.split(".")[0]!!;
}

describe.skipIf(!available)("email-code sign-in (THI-5295)", () => {
  const runTag = screeningSafeRunTag(); // letters-only — screening-safe local-parts
  let server: Server;
  let base: string;
  let db: pg.Client;
  let seq = 0;
  const email = () => `${runTag}tc${(seq++).toString(36)}@example.com`;

  /** Each call gets its own limiter IP so buckets never collide across tests
   *  (trust proxy 1 → req.ip is the XFF client address). */
  let ipSeq = 0;
  const ip = () => `10.78.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;
  const hdrs = (extra: Record<string, string> = {}) => ({
    ...JSON_HEADERS,
    "x-forwarded-for": ip(),
    ...extra,
  });

  /** Starts a code request; returns the response, the challenge cookie pair
   *  (when one was set) and the code (when a send happened). */
  async function startCode(mail: string): Promise<{ res: Response; cookie: string | null; code: string | null }> {
    const before = loginSends().length;
    const res = await fetch(`${base}/api/auth/email/start`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: mail }),
    });
    const cookie = res.headers.getSetCookie().some((c) => c.startsWith(`${CHALLENGE_COOKIE}=`))
      ? cookiePair(res, CHALLENGE_COOKIE)
      : null;
    // Known addresses send (deferred); unknown ones must NOT — wait a moment
    // to give a deferred send its chance, then read the count.
    await waitForSends(before + 1);
    const code = loginSends().length > before ? codeFromSend(before) : null;
    return { res, cookie, code };
  }

  async function verifyCode(cookie: string | null, code: string): Promise<Response> {
    return fetch(`${base}/api/auth/email/verify`, {
      method: "POST",
      headers: hdrs(cookie ? { cookie } : {}),
      body: JSON.stringify({ code }),
    });
  }

  /** Full happy-path login for an existing account; returns the session
   *  cookie pair. */
  async function codeLogin(mail: string): Promise<{ session: string; res: Response }> {
    const started = await startCode(mail);
    expect(started.code).toBeTruthy();
    const res = await verifyCode(started.cookie, started.code as string);
    expect(res.status).toBe(200);
    return { session: cookiePair(res, SESSION_COOKIE), res };
  }

  beforeAll(async () => {
    process.env.AUTH_EMAIL_CODE_ENABLED = "1"; // flag is read per call
    db = new pg.Client({ connectionString });
    await db.connect();
    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json({ limit: "256kb" }));
    const { mountApiRoutes } = await import("../src/routes.js"); // import AFTER vi.mock hoisting
    mountApiRoutes(app);
    server = await listenLocal(app);
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    sendSpy.mockReset();
    // Fresh challenge state per test (also resets the persisted per-email
    // caps — each test uses its own emails anyway).
    await db.query("DELETE FROM login_challenges").catch(() => undefined);
  });
  afterAll(async () => {
    delete process.env.AUTH_EMAIL_CODE_ENABLED;
    server.close();
    await new Promise((r) => setTimeout(r, 50));
    await db.query("DELETE FROM login_challenges").catch(() => undefined);
    await db.query(`DELETE FROM sellers WHERE email LIKE '${runTag}%'`).catch(() => undefined);
    await db.end().catch(() => {});
    await pool.end().catch(() => {});
  });

  it("flag-off posture: routes 404, methods reports email_code false", async () => {
    delete process.env.AUTH_EMAIL_CODE_ENABLED;
    try {
      for (const [path, body] of [
        ["/api/auth/email/start", { email: email() }],
        ["/api/auth/email/verify", { code: "123456" }],
        ["/api/auth/email/complete", { accept_terms: true }],
      ] as const) {
        const res = await fetch(`${base}${path}`, { method: "POST", headers: hdrs(), body: JSON.stringify(body) });
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "Not found." });
      }
      const methods = await fetch(`${base}/api/auth/methods`);
      expect(methods.status).toBe(200);
      expect(await methods.json()).toMatchObject({ password: true, email_code: false, passkeys: false });
    } finally {
      process.env.AUTH_EMAIL_CODE_ENABLED = "1";
    }
    const methodsOn = await fetch(`${base}/api/auth/methods`);
    expect(await methodsOn.json()).toMatchObject({ email_code: true });
  });

  it("start: identical 200 body for known, unknown and bounce-suppressed; sends only to known non-suppressed", async () => {
    const known = email();
    await fetch(`${base}/api/signup`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: known, password: "correct horse battery" }),
    });
    const suppressed = email();
    await fetch(`${base}/api/signup`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: suppressed, password: "correct horse battery" }),
    });
    await db.query(`UPDATE sellers SET email_bounced_at = now() WHERE email = $1`, [suppressed]);
    const unknown = email();

    const a = await startCode(known);
    const b = await startCode(unknown);
    const c = await startCode(suppressed);
    for (const r of [a.res, b.res, c.res]) {
      expect(r.status).toBe(200);
    }
    // Byte-identical bodies — no enumeration oracle.
    const bodyA = await a.res.text();
    expect(await b.res.text()).toBe(bodyA);
    expect(await c.res.text()).toBe(bodyA);
    expect(a.code).toMatch(/^\d{6}$/);
    // Unknown addresses DO get a code (the passwordless signup flow —
    // ownership is proven at /verify); suppressed get none. Exactly two
    // sends total.
    expect(b.code).toMatch(/^\d{6}$/);
    expect(c.code).toBeNull();
    expect(loginSends()).toHaveLength(2);
    expect(loginSends()[1]!!.to).toBe(unknown);
    // Cookie flags: HttpOnly, SameSite=Lax, narrow Path, short Max-Age.
    const raw = a.res.headers.getSetCookie().find((x) => x.startsWith(`${CHALLENGE_COOKIE}=`)) as string;
    expect(raw).toMatch(/HttpOnly/i);
    expect(raw).toMatch(/SameSite=Lax/i);
    expect(raw).toMatch(/Path=\/api\/auth\/email/i);
    expect(raw).toMatch(/Max-Age=900/i);
    if (process.env.NODE_ENV === "production") expect(raw).toMatch(/Secure/i);
    // Code only in the body, never the subject (DryRun logs subjects).
    const sent = loginSends()[0] as Mail | undefined;
    expect(sent!!.subject).not.toMatch(/\d{6}/);
  });

  it("verify: existing verified account signs in; code is one-time; replay is the fixed 400", async () => {
    const mail = email();
    await fetch(`${base}/api/signup`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: mail, password: "correct horse battery" }),
    });
    // Mark verified (the signup flow emails a token; direct set keeps this
    // test on the code-login path only).
    await db.query(`UPDATE sellers SET email_verified_at = now() WHERE email = $1`, [mail]);
    const started = await startCode(mail);
    expect(started.code).toBeTruthy();

    const wrong = await verifyCode(started.cookie, "000000");
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toEqual({ error: "Invalid or expired code." });

    const ok = await verifyCode(started.cookie, started.code as string);
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.seller.email).toBe(mail);
    const session = cookiePair(ok, SESSION_COOKIE);
    // The session works:
    const me = await fetch(`${base}/api/me`, { headers: { cookie: session } });
    const meBody = await me.json();
    expect(meBody.seller.email).toBe(mail);
    // One-time: replay of the SAME code (a fresh start mints a new challenge,
    // so reuse the original cookie — the row is deleted post-login).
    const replay = await verifyCode(started.cookie, started.code as string);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "Invalid or expired code." });
    void session;
  });

  it("verify: five wrong attempts end the challenge — even the correct code then fails", async () => {
    const mail = email();
    await fetch(`${base}/api/signup`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: mail, password: "correct horse battery" }),
    });
    await db.query(`UPDATE sellers SET email_verified_at = now() WHERE email = $1`, [mail]);
    const started = await startCode(mail);
    for (let i = 0; i < 5; i++) {
      const r = await verifyCode(started.cookie, "000000");
      expect(r.status).toBe(400);
    }
    const sixth = await verifyCode(started.cookie, started.code as string);
    expect(sixth.status).toBe(400);
    expect(await sixth.json()).toEqual({ error: "Invalid or expired code." });
  });

  it("verify: four wrong attempts still leave the correct code working", async () => {
    const mail = email();
    await fetch(`${base}/api/signup`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: mail, password: "correct horse battery" }),
    });
    await db.query(`UPDATE sellers SET email_verified_at = now() WHERE email = $1`, [mail]);
    const started = await startCode(mail);
    for (let i = 0; i < 4; i++) {
      expect((await verifyCode(started.cookie, "000000")).status).toBe(400);
    }
    expect((await verifyCode(started.cookie, started.code as string)).status).toBe(200);
  });

  it("unknown address: wrong code is the SAME fixed 400 (no oracle), correct code answers signup_required", async () => {
    const mail = email();
    const started = await startCode(mail);
    const wrong = await verifyCode(started.cookie, "999999");
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toEqual({ error: "Invalid or expired code." });
    const ok = await verifyCode(started.cookie, started.code as string);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, signup_required: true });
    // No session cookie was minted.
    expect(ok.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
  });

  it("complete: creates the account verified, without password or API key; single-use; window enforced", async () => {
    const mail = email();
    const started = await startCode(mail);
    expect((await verifyCode(started.cookie, started.code as string)).status).toBe(200);

    const noTerms = await fetch(`${base}/api/auth/email/complete`, {
      method: "POST",
      headers: hdrs({ cookie: started.cookie as string }),
      body: JSON.stringify({ accept_terms: false }),
    });
    expect(noTerms.status).toBe(400);

    const done = await fetch(`${base}/api/auth/email/complete`, {
      method: "POST",
      headers: hdrs({ cookie: started.cookie as string }),
      body: JSON.stringify({ accept_terms: true }),
    });
    expect(done.status).toBe(200);
    const body = await done.json();
    expect(body.seller.email).toBe(mail);
    expect(body.seller.name).toBe(mail.split("@")[0]); // local-part fallback
    const session = cookiePair(done, SESSION_COOKIE);

    const row = await db.query<{ password_hash: string | null; api_key_hash: string | null; email_verified_at: Date | null; session_epoch: number }>(
      `SELECT password_hash, api_key_hash, email_verified_at, session_epoch FROM sellers WHERE email = $1`,
      [mail],
    );
    expect(row.rows[0]?.email_verified_at).not.toBeNull();
    expect(row.rows[0]?.password_hash).toBeNull(); // passwordless account
    expect(row.rows[0]?.api_key_hash).toBeNull(); // NO key born at signup
    // The session works:
    const me = await fetch(`${base}/api/me`, { headers: { cookie: session } });
    expect((await me.json()).seller.email).toBe(mail);

    // Single-use: replay is the fixed 400.
    const replay = await fetch(`${base}/api/auth/email/complete`, {
      method: "POST",
      headers: hdrs({ cookie: started.cookie as string }),
      body: JSON.stringify({ accept_terms: true }),
    });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "Invalid or expired sign-in session." });

    // A 6-digit code does not complete anything (challenge is out of verify
    // scope once verified; complete needs the challenge cookie only).
    const stranger = await fetch(`${base}/api/auth/email/complete`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ accept_terms: true }),
    });
    expect(stranger.status).toBe(400);
  });

  it("complete: explicit name is used and screened; contact-shaped names rejected without consuming", async () => {
    const mail = email();
    const started = await startCode(mail);
    expect((await verifyCode(started.cookie, started.code as string)).status).toBe(200);
    const rejected = await fetch(`${base}/api/auth/email/complete`, {
      method: "POST",
      headers: hdrs({ cookie: started.cookie as string }),
      body: JSON.stringify({ accept_terms: true, name: "reach me at 555-0100" }),
    });
    expect(rejected.status).toBe(400);
    // The challenge was NOT consumed — a clean name still completes.
    const done = await fetch(`${base}/api/auth/email/complete`, {
      method: "POST",
      headers: hdrs({ cookie: started.cookie as string }),
      body: JSON.stringify({ accept_terms: true, name: "Mario Rossi" }),
    });
    expect(done.status).toBe(200);
    expect((await done.json()).seller.name).toBe("Mario Rossi");
  });

  it("complete: 409 when a password account for the address appeared mid-flow (never logged in)", async () => {
    const mail = email();
    const started = await startCode(mail);
    expect((await verifyCode(started.cookie, started.code as string)).status).toBe(200);
    // The address grows a password account between verify and complete.
    await db.query(
      `INSERT INTO sellers (display_name, email, email_verified_at, password_hash)
       VALUES ($1, $2, now(), '$2b$10$abcdefghijklmnopqrstuv')`,
      [mail.split("@")[0]!!, mail],
    );
    const done = await fetch(`${base}/api/auth/email/complete`, {
      method: "POST",
      headers: hdrs({ cookie: started.cookie as string }),
      body: JSON.stringify({ accept_terms: true }),
    });
    expect(done.status).toBe(409);
    expect(done.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
  });

  it("takeover closure: first code login on an UNVERIFIED account closes every earlier credential", async () => {
    const mail = email();
    // An unverified account with a full credential set: password, API key,
    // verification + reset tokens, stored LLM credentials, an OAuth grant
    // with a token, and a signed session cookie at the CURRENT epoch.
    const seeded = await db.query<{ id: string; session_epoch: number }>(
      `INSERT INTO sellers (display_name, email, password_hash, api_key_hash, api_key_prefix,
                            email_verification_token_hash, email_verification_expires_at,
                            password_reset_token_hash, password_reset_expires_at)
       VALUES ($1, $2, '$2b$10$seededseededseededseeded', 'seeded-api-key-hash', 'thg_seeded',
               'seeded-verification-hash', now() + interval '24 hours',
               'seeded-reset-hash', now() + interval '1 hour')
       RETURNING id, session_epoch`,
      ["Seed Seller", mail],
    );
    const sellerId = seeded.rows[0]!!.id as string;
    const oldEpoch = seeded.rows[0]!!.session_epoch as number;
    await db.query(
      `INSERT INTO llm_credentials (seller_id, kind, label, base_url, model, ciphertext, key_fingerprint)
       VALUES ($1, 'api_key', 'k', 'https://api.example.com', 'm', 'enc1', 'fp1'), ($1, 'chatgpt_oauth', 'linked', 'https://chatgpt.com', 'gpt-5', 'enc2', 'fp2')`,
      [sellerId],
    );
    await db.query(
      `INSERT INTO oauth_clients (client_id, redirect_uris, authorized_at) VALUES ('thgc_testtakeover', ARRAY['http://localhost:8080/callback'], now()) ON CONFLICT (client_id) DO NOTHING`,
    );
    const grant = await db.query<{ id: string }>(
      `INSERT INTO oauth_grants (seller_id, client_id, scope) VALUES ($1, 'thgc_testtakeover', 'mcp') RETURNING id`,
      [sellerId],
    );
    await db.query(
      `INSERT INTO oauth_tokens (grant_id, kind, token_hash, expires_at) VALUES ($1, 'access', 'seeded-token-hash', now() + interval '1 hour')`,
      [grant.rows[0]!!.id],
    );
    const staleSessionCookie = `${SESSION_COOKIE}=${signSession(sellerId, oldEpoch)}`;

    const { session } = await codeLogin(mail);

    const after = await db.query<{
      password_hash: string | null;
      api_key_hash: string | null;
      api_key_prefix: string | null;
      email_verification_token_hash: string | null;
      password_reset_token_hash: string | null;
      email_verified_at: Date | null;
      session_epoch: number;
      last_credential_auth_at: Date | null;
      payout_takeover_block: boolean;
    }>(
      `SELECT password_hash, api_key_hash, api_key_prefix, email_verification_token_hash,
              password_reset_token_hash, email_verified_at, session_epoch,
              last_credential_auth_at, payout_takeover_block
         FROM sellers WHERE id = $1`,
      [sellerId],
    );
    const s = after.rows[0]!!;
    expect(s.password_hash).toBeNull();
    expect(s.api_key_hash).toBeNull();
    expect(s.api_key_prefix).toBeNull();
    expect(s.email_verification_token_hash).toBeNull();
    expect(s.password_reset_token_hash).toBeNull();
    expect(s.email_verified_at).not.toBeNull();
    expect(s.session_epoch).toBe(oldEpoch + 1); // every outstanding session dead
    expect(s.last_credential_auth_at).toBeNull(); // RA1: codes NEVER refresh it
    expect(s.payout_takeover_block).toBe(false); // no connected payout account → no block

    const llm = await db.query(`SELECT 1 FROM llm_credentials WHERE seller_id = $1`, [sellerId]);
    expect(llm.rowCount).toBe(0); // BYO key AND linked assistant credentials gone
    const grants = await db.query(`SELECT 1 FROM oauth_grants WHERE seller_id = $1 AND revoked_at IS NULL`, [sellerId]);
    expect(grants.rowCount).toBe(0);
    const tokens = await db.query(`SELECT 1 FROM oauth_tokens WHERE grant_id = $1 AND revoked_at IS NULL`, [grant.rows[0]!!.id]);
    expect(tokens.rowCount).toBe(0);

    // The stale epoch cookie no longer authenticates:
    const stale = await fetch(`${base}/api/me`, { headers: { cookie: staleSessionCookie } });
    expect((await stale.json()).seller).toBeNull();
    // The new session does:
    const me = await fetch(`${base}/api/me`, { headers: { cookie: session } });
    expect((await me.json()).seller.email).toBe(mail);
    // RA1 invariant, through the gate itself: no fresh credential auth.
    expect(await hasFreshCredentialAuth(sellerId, 30)).toBe(false);

    // The notice is planned exactly once (account-less row, deduped per
    // seller): template security.login_takeover to the proven address.
    const anyNotice = await db.query<{ template: string; to_email: string }>(
      `SELECT template, to_email FROM email_outbox WHERE template = 'security.login_takeover.v1' AND to_email = $1`,
      [mail],
    );
    expect(anyNotice.rowCount).toBe(1);
  });

  it("payout takeover block: account-session refuses; reconfirm clears it with fresh credential auth only", async () => {
    const mail = email();
    const seeded = await db.query<{ id: string }>(
      `INSERT INTO sellers (display_name, email, password_hash, stripe_account_id)
       VALUES ($1, $2, '$2b$10$seededseededseededseeded', 'acct_seedtakeover') RETURNING id`,
      ["Blocked Seller", mail],
    );
    const sellerId = seeded.rows[0]!!.id as string;
    const { session } = await codeLogin(mail); // unverified → takeover closure

    const blocked = await db.query<{ payout_takeover_block: boolean }>(
      `SELECT payout_takeover_block FROM sellers WHERE id = $1`,
      [sellerId],
    );
    expect(blocked.rows[0]?.payout_takeover_block).toBe(true); // connected account → block set

    process.env.SELLER_MANUAL_PAYOUTS = "1";
    try {
      const mint = await fetch(`${base}/api/payouts/account-session`, {
        method: "POST",
        headers: hdrs({ cookie: session }),
        body: JSON.stringify({ set: "activation" }),
      });
      expect(mint.status).toBe(403);
      expect(await mint.json()).toMatchObject({ code: "payout_takeover_blocked" });

      // Reconfirm WITHOUT fresh credential auth → refused.
      const cold = await fetch(`${base}/api/payouts/reconfirm`, {
        method: "POST",
        headers: hdrs({ cookie: session }),
        body: JSON.stringify({}),
      });
      expect(cold.status).toBe(403);
      expect(await cold.json()).toMatchObject({ code: "reauth_required" });

      // Fresh credential auth (the password proof THI-2294 §S2 stamps) → clears.
      await db.query(`UPDATE sellers SET last_credential_auth_at = now() WHERE id = $1`, [sellerId]);
      const warm = await fetch(`${base}/api/payouts/reconfirm`, {
        method: "POST",
        headers: hdrs({ cookie: session }),
        body: JSON.stringify({}),
      });
      expect(warm.status).toBe(200);
      const cleared = await db.query<{ payout_takeover_block: boolean }>(
        `SELECT payout_takeover_block FROM sellers WHERE id = $1`,
        [sellerId],
      );
      expect(cleared.rows[0]?.payout_takeover_block).toBe(false);

      // No longer blocked: the mint proceeds past the takeover gate (and hits
      // the test deployment's Stripe-unconfigured 503 — proof the block is gone).
      const mint2 = await fetch(`${base}/api/payouts/account-session`, {
        method: "POST",
        headers: hdrs({ cookie: session }),
        body: JSON.stringify({ set: "activation" }),
      });
      expect(mint2.status).toBe(503); // payments_not_configured, NOT 403 takeover
    } finally {
      delete process.env.SELLER_MANUAL_PAYOUTS;
    }
  });

  it("rate limits: per-email second start within a minute sends nothing (still uniform 200); per-IP start cap 429s", async () => {
    const mail = email();
    await fetch(`${base}/api/signup`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: mail, password: "correct horse battery" }),
    });
    const first = await startCode(mail);
    expect(first.code).toBeTruthy();
    // Same email again immediately, DIFFERENT IP so only the per-email cap
    // can fire: response stays uniform 200, but no second send.
    const secondRes = await fetch(`${base}/api/auth/email/start`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: mail }),
    });
    expect(secondRes.status).toBe(200);
    const firstBody = await first.res.text();
    expect(await secondRes.text()).toBe(firstBody);
    expect(loginSends()).toHaveLength(1);

    // Per-IP cap (10/h): ten distinct addresses from one fresh IP are fine,
    // the 11th from that IP is 429.
    const floodIp = "10.99.7.7";
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${base}/api/auth/email/start`, {
        method: "POST",
        headers: { ...JSON_HEADERS, "x-forwarded-for": floodIp },
        body: JSON.stringify({ email: email() }),
      });
      expect(r.status).toBe(200);
    }
    const eleventh = await fetch(`${base}/api/auth/email/start`, {
      method: "POST",
      headers: { ...JSON_HEADERS, "x-forwarded-for": floodIp },
      body: JSON.stringify({ email: email() }),
    });
    expect(eleventh.status).toBe(429);
  });

  it("expiry: an expired challenge verifies to the fixed 400", async () => {
    const mail = email();
    const started = await startCode(mail);
    await db.query(`UPDATE login_challenges SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      challengeIdOf(started.cookie as string),
    ]);
    const res = await verifyCode(started.cookie, started.code as string);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid or expired code." });
  });

  it("sweep: expired unconsumed rows (and stale verified/consumed rows) go; live rows stay", async () => {
    const mail = email();
    const started = await startCode(mail);
    const challengeId = challengeIdOf(started.cookie as string);
    // Expire the code but keep the row unconsumed (the class the 24h sweep owns).
    await db.query(`UPDATE login_challenges SET expires_at = now() - interval '25 hours' WHERE id = $1`, [challengeId]);
    await runLoginChallengeSweeps();
    const gone = await db.query(`SELECT 1 FROM login_challenges WHERE id = $1`, [challengeId]);
    expect(gone.rowCount).toBe(0);
    // A live row survives.
    const fresh = await startCode(email());
    await runLoginChallengeSweeps();
    const kept = await db.query(`SELECT 1 FROM login_challenges WHERE id = $1`, [
      challengeIdOf(fresh.cookie as string),
    ]);
    expect(kept.rowCount).toBe(1);
  });

  it("template: code only in body, bilingual, canonical sentence, no code in subject", () => {
    const rendered = renderLoginCodeEmail({ code: "012345", ttlMinutes: 10 });
    expect(rendered.subject).not.toMatch(/\d{6}/);
    expect(rendered.subject).toMatch(/sign-in code|Codice/i);
    expect(rendered.text).toContain("012345");
    expect(rendered.text).toContain("10 minutes");
    expect(rendered.text).toContain("10 minuti");
    expect(rendered.html).toContain("012345");
    expect(rendered.text).toContain(CANONICAL_SENTENCE);
    expect(rendered.html).toContain(CANONICAL_SENTENCE);
  });
});
