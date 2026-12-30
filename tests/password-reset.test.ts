// THI-5278 (spec docs/specs/password-reset.md): forgot/reset password flow —
// HTTP surface + token contract + THI-2294 §S2 effects. The mailer module is
// mocked so CI needs no provider key; requires Postgres, skips otherwise.
//
// Coverage (spec test plan): E2E reset, single-use/expiry/uniform-failure,
// uniform response + send-off-response-path timing (no enumeration oracle),
// rate limits, all-sessions-dead after reset, RA1 clock cleared (§S2),
// outstanding-token invalidation, weak-password-does-not-burn-token, token
// hygiene (hash-pinned idempotency key), bilingual email, page/i18n wiring.

import { afterAll, beforeAll, describe, expect, it, vi, afterEach } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { pool } from "../src/db.js";
import { hasFreshCredentialAuth, PASSWORD_RESET_TOKEN_RE } from "../src/auth.js";
import { renderPasswordReset } from "../src/notify/templates.js";
import { screeningSafeRunTag } from "./screening-safe-tag.js";
import { listenLocal } from "./listen-local.js";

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
const publicDir = fileURLToPath(new URL("../public", import.meta.url));

describe.skipIf(!available)("password reset flow (THI-5278)", () => {
  let server: Server;
  let base: string;
  let db: pg.Client;
  // Letters-only tags (screening-safe): signup derives display names from the
  // local-part and digit runs would trip the contact-screening rule.
  const runTag = screeningSafeRunTag();

  /** Each call gets its own limter IP so buckets never collide across tests
   *  (trust proxy 1 → req.ip is the XFF client address). */
  let ipSeq = 0;
  const ip = () => `10.77.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;
  const hdrs = () => ({ ...JSON_HEADERS, "x-forwarded-for": ip() });

  async function signup(email: string, ipOverride?: string): Promise<void> {
    const res = await fetch(`${base}/api/signup`, {
      method: "POST",
      headers: ipOverride ? { ...JSON_HEADERS, "x-forwarded-for": ipOverride } : hdrs(),
      body: JSON.stringify({ email, password: "correct horse battery" }),
    });
    if (!res.ok) throw new Error(`signup failed: ${res.status}`);
  }

  async function login(email: string, password: string, ipOverride?: string): Promise<Response> {
    return fetch(`${base}/api/login`, {
      method: "POST",
      headers: ipOverride ? { ...JSON_HEADERS, "x-forwarded-for": ipOverride } : hdrs(),
      body: JSON.stringify({ email, password }),
    });
  }

  /** Requests a reset token for `email` (dev surfacing returns it outside
   *  production; same show-once rule as signup's verification token). */
  async function requestToken(email: string): Promise<string> {
    const res = await fetch(`${base}/api/forgot-password`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(PASSWORD_RESET_TOKEN_RE.test(body.password_reset.token)).toBe(true);
    return body.password_reset.token as string;
  }

  async function reset(token: string, password: string): Promise<Response> {
    return fetch(`${base}/api/reset-password`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ token, password }),
    });
  }

  beforeAll(async () => {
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
  afterEach(() => {
    vi.unstubAllEnvs();
    sendSpy.mockReset(); // clears calls AND once-implementations (deferred sends must not leak)
  });
  afterAll(async () => {
    server.close();
    await new Promise((r) => setTimeout(r, 50));
    await db.end().catch(() => {});
    await pool.end().catch(() => {});
  });

  it("E2E: forgot → reset → old password 401, new password 200", async () => {
    const email = `thi5278-e2e-${runTag}@example.test`;
    await signup(email);
    const token = await requestToken(email);

    const res = await reset(token, "fresh safe password 42");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    expect((await login(email, "correct horse battery")).status).toBe(401); // old password dead
    expect((await login(email, "fresh safe password 42")).status).toBe(200); // new password works
  });

  it("single-use + expiry + malformed are ONE uniform 400 (no oracle)", async () => {
    const email = `thi5278-once-${runTag}@example.test`;
    await signup(email);
    const token = await requestToken(email);
    const uniform = { error: "Invalid or expired reset link." };

    const ok = await reset(token, "another safe pass 99");
    expect(ok.status).toBe(200);

    const replay = await reset(token, "another safe pass 99"); // burned by first consume
    const malformed = await reset("garbage", "another safe pass 99");
    const absent = await reset("", "another safe pass 99");
    for (const res of [replay, malformed, absent]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(uniform); // identical body
    }

    // Expiry: age the token past its 1h TTL, request a fresh one, consume it —
    // an expired token must fail exactly like an unknown one.
    const token2 = await requestToken(email);
    await db.query(`UPDATE sellers SET password_reset_expires_at = now() - interval '1 second'
                     WHERE password_reset_token_hash IS NOT NULL AND email = $1`, [email]);
    const expired = await reset(token2, "another safe pass 99");
    expect(expired.status).toBe(400);
    expect(await expired.json()).toEqual(uniform);
  });

  it("production responses are IDENTICAL for existing vs non-existing emails, send stays off the response path", async () => {
    vi.stubEnv("NODE_ENV", "production"); // pin the production contract (no dev token surfacing)
    const existing = `thi5278-unif-exists-${runTag}@example.test`;
    await signup(existing);
    sendSpy.mockReset(); // drop the signup verification mail — only reset sends count here
    const missing = `thi5278-unif-missing-${runTag}@example.test`;

    // Slow mailer: the send promise resolves only when WE resolve it — the
    // response must never wait for it (spec §Decision 1, timing comparability).
    let releaseSend: (() => void) | null = null;
    sendSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSend = () => resolve({ ok: true as const });
        }),
    );

    const t0 = Date.now();
    const resExisting = await fetch(`${base}/api/forgot-password`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: existing }),
    });
    const bodyExisting = await resExisting.json();
    const elapsed = Date.now() - t0;
    expect(resExisting.status).toBe(200);
    expect(bodyExisting).toEqual({ ok: true });
    expect(elapsed).toBeLessThan(1000); // returned while the send is still in flight
    expect(sendSpy.mock.calls.length).toBe(1); // one email planned for the existing address
    const plannedMsg = sendSpy.mock.calls[0][0] as { to: string };
    expect(plannedMsg.to).toBe(existing);
    expect(releaseSend).not.toBeNull();
    releaseSend!(); // let the background send settle
    await new Promise((r) => setTimeout(r, 10));

    const resMissing = await fetch(`${base}/api/forgot-password`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: missing }),
    });
    expect(resMissing.status).toBe(resExisting.status); // identical status …
    expect(await resMissing.json()).toEqual(bodyExisting); // … identical body …
    expect(resMissing.headers.get("content-type")).toBe(resExisting.headers.get("content-type"));
    expect(sendSpy.mock.calls.length).toBe(1); // … and no email for the unknown address
  });

  it("rate limits: 11th forgot request per IP and 4th per email → 429; 61st reset attempt per IP → 429", async () => {
    // Per-IP cap (10/h): ten DISTINCT addresses from one IP — the 11th trips.
    const tripIp = ip(); // dedicated IP — other tests keep separate buckets
    let last: Response | null = null;
    for (let i = 0; i < 10; i++) {
      last = await fetch(`${base}/api/forgot-password`, {
        method: "POST",
        headers: { ...JSON_HEADERS, "x-forwarded-for": tripIp },
        body: JSON.stringify({ email: `thi5278-ipcapped-${runTag}-${i}@example.test` }),
      });
    }
    expect(last!.status).toBe(200); // the per-IP budget is exactly 10/hour
    const overIp = await fetch(`${base}/api/forgot-password`, {
      method: "POST",
      headers: { ...JSON_HEADERS, "x-forwarded-for": tripIp },
      body: JSON.stringify({ email: `thi5278-ipcapped-${runTag}-extra@example.test` }),
    });
    expect(overIp.status).toBe(429);

    // Per-email cap (3/h): a fresh IP hammers one address — the 4th trips.
    const cappedEmail = `thi5278-emailcap-${runTag}@example.test`;
    let lastEmail: Response | null = null;
    for (let i = 0; i < 3; i++) {
      lastEmail = await fetch(`${base}/api/forgot-password`, {
        method: "POST",
        headers: hdrs(),
        body: JSON.stringify({ email: cappedEmail }),
      });
    }
    expect(lastEmail!.status).toBe(200);
    const overEmail = await fetch(`${base}/api/forgot-password`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: cappedEmail }),
    });
    expect(overEmail.status).toBe(429);

    // Reset-consumption cap (60/h per IP): 60 garbage attempts pass the DB
    // (no token), the 61st is limited. One fixed IP so the bucket fills.
    const resetIp = ip();
    let lastReset: Response | null = null;
    for (let i = 0; i < 60; i++) {
      lastReset = await fetch(`${base}/api/reset-password`, {
        method: "POST",
        headers: { ...JSON_HEADERS, "x-forwarded-for": resetIp },
        body: JSON.stringify({ token: `garbage-${i}`, password: "whatever pass 123" }),
      });
    }
    expect(lastReset!.status).toBe(400); // uniform failure, not a limit hit
    const overReset = await fetch(`${base}/api/reset-password`, {
      method: "POST",
      headers: { ...JSON_HEADERS, "x-forwarded-for": resetIp },
      body: JSON.stringify({ token: "garbage-61", password: "whatever pass 123" }),
    });
    expect(overReset.status).toBe(429);
  });

  it("after a reset every old session is dead and the RA1 clock is cleared (THI-2294 §S2)", async () => {
    const email = `thi5278-sess-${runTag}@example.test`;
    await signup(email);
    const sellerId = (await db.query(`SELECT id FROM sellers WHERE email = $1`, [email])).rows[0].id as string;
    const loginRes = await login(email, "correct horse battery");
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]; // pre-reset session
    // The login itself refreshed the RA1 clock (markCredentialAuth) — prove it,
    // so the post-reset false below shows the reset CLEARED it.
    expect(await hasFreshCredentialAuth(sellerId, 15)).toBe(true);

    const token = await requestToken(email);
    expect((await reset(token, "brand new pass 77")).status).toBe(200);

    const me = await fetch(`${base}/api/me`, { headers: { cookie } });
    expect(await me.json()).toEqual({ seller: null }); // old cookie no longer authenticates

    // RA1 (THI-2294 §S2): last_credential_auth_at must be NULL — bank-detail
    // changes require a fresh password proof after a reset (fails closed).
    const row = await db.query(`SELECT last_credential_auth_at FROM sellers WHERE email = $1`, [email]);
    expect(row.rows[0].last_credential_auth_at).toBeNull();
    expect(await hasFreshCredentialAuth(sellerId, 15)).toBe(false);
  });

  it("a new request invalidates the outstanding token; weak password does not burn the token", async () => {
    const email = `thi5278-inval-${runTag}@example.test`;
    await signup(email);
    const first = await requestToken(email);
    const second = await requestToken(email); // same account — first link must die
    expect(first).not.toBe(second);

    const deadFirst = await reset(first, "yet another pw 12");
    expect(deadFirst.status).toBe(400); // invalidated by the newer request
    expect((await reset(second, "the final pass 88")).status).toBe(200);

    // Weak password: rejected BEFORE consumption — the fresh token survives.
    const third = await requestToken(email);
    const weak = await reset(third, "short");
    expect(weak.status).toBe(400);
    expect((await reset(third, "now a strong pw 5")).status).toBe(200); // same token still works
  });

  it("token hygiene: token only in the link body, idempotency key pins the HASH", async () => {
    const email = `thi5278-hyg-${runTag}@example.test`;
    await signup(email);
    sendSpy.mockReset(); // drop the signup verification mail — only the reset send counts
    await requestToken(email);
    expect(sendSpy.mock.calls.length).toBe(1); // only the reset send
    const msg = sendSpy.mock.calls[0][0] as {
      to: string; subject: string; text: string; html: string; idempotencyKey: string;
    };
    expect(msg.idempotencyKey).toMatch(/^password-reset:[0-9a-f]{64}$/); // hash, never plaintext
    expect(msg.subject).not.toMatch(/thgp_/); // token never leaves the body/link
    // The link (and only the link) carries the token:
    const tokenInLink = msg.text.match(/reset-password\.html\?token=(thgp_[A-Za-z0-9_-]{43})/);
    expect(tokenInLink).not.toBeNull();
    expect(msg.html).toContain(`token=${tokenInLink![1]}`);
  });

  it("reset email is bilingual EN + IT with the canonical sentence", () => {
    const url = "https://thingery.dev/reset-password.html?token=thgp_x";
    const mail = renderPasswordReset({ resetUrl: url, ttlMinutes: 60 });
    expect(mail.text).toContain("reset the password for your Thingery account");
    expect(mail.text).toContain("reimpostazione della password");
    expect(mail.text).toContain(url);
    expect(mail.html).toContain("Choose a new password");
    expect(mail.html).toContain("Scegli una nuova password");
    expect(mail.html).toContain("open item database and MCP server"); // canonical sentence, verbatim
    expect(mail.text).toContain("open item database and MCP server");
  });

  it("pages: forgot link on /login, token entry on both pages, i18n wiring present", () => {
    // Pages are static files — read from disk (the test app mounts API routes
    // only; static serving is covered by the website test suite).
    const loginHtml = readFileSync(`${publicDir}/login.html`, "utf8");
    expect(loginHtml).toContain('href="/forgot-password.html"');
    expect(loginHtml).toContain('data-i18n="acct.forgot"');

    const forgotHtml = readFileSync(`${publicDir}/forgot-password.html`, "utf8");
    expect(forgotHtml).toContain('id="forgot-form"');
    expect(forgotHtml).toContain('data-i18n="pw.forgot.ok"');

    const resetHtml = readFileSync(`${publicDir}/reset-password.html`, "utf8");
    expect(resetHtml).toContain('id="reset-form"');
    expect(resetHtml).toContain('data-i18n="pw.reset.err"');
  });
});
