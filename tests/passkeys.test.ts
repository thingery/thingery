// THI-5295 PR 3 (spec docs/specs/passwordless-and-passkeys.md): passkey
// sign-in + management backend — HTTP surface + WebAuthn challenge state
// machine + RA1 step-up (last_credential_auth_at vs step_up_from) + password
// removal + notices + retention sweep. The mailer module is mocked so CI
// needs no provider key; requires Postgres, skips otherwise.
//
// The WebAuthn responses below are built by a small REAL authenticator
// simulator (P-256 keypair, CBOR-encoded COSE key, fmt "none" attestation,
// ECDSA-over-authData assertions) so the library's actual verification —
// origin, RP ID, user verification, challenge binding, signature counters —
// is exercised end to end, not mocked.
//
// Coverage (spec test matrix): flag-off 404s + methods discovery, boot RP
// validation, login happy path, RA1 step-up denials (pending passkey never
// stamps; eligible stamps; register never stamps), fixed-400 failure shapes
// (wrong origin, wrong RP ID, reused challenge, missing UV, unknown/foreign
// credential, malformed body — one identical body, no oracle), counter
// regression, registration (+ another-session challenge binding, duplicate
// credential), passkey list/delete (fresh-auth gate, foreign 404), password
// removal (passkey_required, reauth gate, sessions survive, old password
// dead), security notices in the same transaction, challenge sweep.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import crypto from "node:crypto";
import pg from "pg";
import { pool } from "../src/db.js";
import { SESSION_COOKIE } from "../src/auth.js";
import { runWebauthnChallengeSweeps, assertPasskeysBootConfig } from "../src/passkeys.js";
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
const RP_ID = "thingery.test";
const ORIGIN = "https://thingery.test";

// ---------------------------------------------------------------------------
// Minimal CBOR (major types 0/1/2/3/5 only — enough for COSE keys and
// fmt-none attestation objects).

function head(major: number, n: number): Buffer {
  const mt = major << 5;
  if (n < 24) return Buffer.from([mt | n]);
  if (n < 0x100) return Buffer.from([mt | 0x18, n]);
  if (n < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = mt | 0x19;
    b.writeUInt16BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = mt | 0x1a;
  b.writeUInt32BE(n, 1);
  return b;
}
const cborUint = (n: number) => head(0, n);
const cborNeg = (n: number) => head(1, n); // value = -(n+1)
const cborTstr = (s: string) => Buffer.concat([head(3, Buffer.byteLength(s)), Buffer.from(s, "utf8")]);
const cborBstr = (b: Buffer) => Buffer.concat([head(2, b.length), b]);
const cborMap = (pairs: Array<[Buffer, Buffer]>) =>
  Buffer.concat([head(5, pairs.length), ...pairs.flatMap(([k, v]) => [k, v])]);

/** ES256 COSE public key (EC2/P-256) from a node KeyObject. */
function cosePublicKey(pub: crypto.KeyObject): Buffer {
  const jwk = pub.export({ format: "jwk" }) as { x: string; y: string };
  return cborMap([
    [cborUint(1), cborUint(2)], // kty: EC2
    [cborUint(3), cborNeg(6)], // alg: ES256 (-7)
    [cborNeg(0), cborUint(1)], // crv: P-256 (-1 → 1)
    [cborNeg(1), cborBstr(Buffer.from(jwk.x, "base64url"))], // -2: x
    [cborNeg(2), cborBstr(Buffer.from(jwk.y, "base64url"))], // -3: y
  ]);
}

// ---------------------------------------------------------------------------
// Authenticator simulator: one instance = one credential.

interface SimAuthenticator {
  credentialId: Buffer;
  privateKey: crypto.KeyObject;
  publicKeyCose: Buffer;
  counter: number;
}

function makeAuthenticator(): SimAuthenticator {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    credentialId: crypto.randomBytes(32),
    privateKey,
    publicKeyCose: cosePublicKey(publicKey),
    counter: 0,
  };
}

const b64u = (b: Buffer) => b.toString("base64url");
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest();

function clientDataJSON(type: "webauthn.create" | "webauthn.get", challenge: string, origin: string): Buffer {
  return Buffer.from(JSON.stringify({ type, challenge, origin }), "utf8");
}

interface AssertOverrides {
  origin?: string;
  rpId?: string;
  uv?: boolean;
  counter?: number;
}

/** Registration response for `auth` against a server challenge. */
function registrationResponse(
  auth: SimAuthenticator,
  challenge: string,
  o: AssertOverrides = {},
): Record<string, unknown> {
  const clientJSON = clientDataJSON("webauthn.create", challenge, o.origin ?? ORIGIN);
  const rpIdHash = sha256(Buffer.from(o.rpId ?? RP_ID));
  const flags = 0x41 | (o.uv === false ? 0x00 : 0x04); // UP + AT (+ UV)
  const lenBytes = Buffer.alloc(2);
  lenBytes.writeUInt16BE(auth.credentialId.length, 0);
  const authData = Buffer.concat([
    rpIdHash,
    Buffer.from([flags]),
    Buffer.from([0, 0, 0, 0]), // signCount (registration is 0)
    Buffer.alloc(16), // AAGUID
    lenBytes,
    auth.credentialId,
    auth.publicKeyCose,
  ]);
  const attestationObject = cborMap([
    [cborTstr("fmt"), cborTstr("none")],
    [cborTstr("attStmt"), cborMap([])],
    [cborTstr("authData"), cborBstr(authData)],
  ]);
  return {
    id: b64u(auth.credentialId),
    rawId: b64u(auth.credentialId),
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64u(clientJSON),
      attestationObject: b64u(attestationObject),
      transports: ["internal"],
    },
  };
}

/** Assertion response for `auth` (discoverable login). */
function assertionResponse(
  auth: SimAuthenticator,
  challenge: string,
  o: AssertOverrides = {},
): Record<string, unknown> {
  const clientJSON = clientDataJSON("webauthn.get", challenge, o.origin ?? ORIGIN);
  const counter = o.counter ?? ++auth.counter;
  const rpIdHash = sha256(Buffer.from(o.rpId ?? RP_ID));
  const flags = 0x01 | (o.uv === false ? 0x00 : 0x04); // UP (+ UV)
  const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), (() => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(counter, 0);
    return c;
  })()]);
  const signature = crypto.sign("sha256", Buffer.concat([authData, sha256(clientJSON)]), auth.privateKey);
  return {
    id: b64u(auth.credentialId),
    rawId: b64u(auth.credentialId),
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64u(clientJSON),
      authenticatorData: b64u(authData),
      signature: b64u(signature),
      userHandle: null,
    },
  };
}

// ---------------------------------------------------------------------------

describe.skipIf(!available)("passkey sign-in + management (THI-5295 PR 3)", () => {
  const runTag = screeningSafeRunTag().slice(0, 4) + "pk"; // letters-only — signup screening rejects digit-y local-parts
  let server: Server;
  let base: string;
  let db: pg.Client;
  let seq = 0;
  const email = () => `${runTag}${(seq++).toString(36)}@example.com`;
  let ipSeq = 0;
  const ip = () => `10.79.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;
  const hdrs = (extra: Record<string, string> = {}) => ({
    ...JSON_HEADERS,
    "x-forwarded-for": ip(),
    ...extra,
  });

  const PASSKEY_TEST_ENV = {
    AUTH_PASSKEYS_ENABLED: "1",
    WEBAUTHN_RP_ID: RP_ID,
    WEBAUTHN_ORIGIN: ORIGIN,
  } as const;

  async function signup(password = "correct horse battery"): Promise<{ id: string; email: string; password: string }> {
    const mail = email();
    const res = await fetch(`${base}/api/signup`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: mail, password }),
    });
    if (res.status !== 200) throw new Error(`signup failed: ${res.status} ${await res.text()}`);
    const row = await db.query<{ id: string }>(`SELECT id FROM sellers WHERE email = $1`, [mail]);
    return { id: row.rows[0]!!.id, email: mail, password };
  }

  function sessionOf(res: Response): string {
    const raw = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    expect(raw, "expected a session cookie").toBeTruthy();
    return (raw as string).split(";")[0] as string;
  }

  /** Password sign-in (also the fresh-credential-auth setup: it stamps
   *  last_credential_auth_at). */
  async function passwordLogin(seller: { email: string; password: string }): Promise<string> {
    const res = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: seller.email, password: seller.password }),
    });
    expect(res.status).toBe(200);
    return sessionOf(res);
  }

  /** Full passkey login: options → simulated assertion. */
  async function passkeyLogin(auth: SimAuthenticator, o: AssertOverrides = {}): Promise<Response> {
    const optionsRes = await fetch(`${base}/api/auth/passkey/options`, { method: "POST", headers: hdrs() });
    expect(optionsRes.status).toBe(200);
    const challenge = ((await optionsRes.json()) as { challenge: string }).challenge;
    return fetch(`${base}/api/auth/passkey/verify`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify(assertionResponse(auth, challenge, o)),
    });
  }

  /** Registers `auth` for a session owner (options → verify). */
  async function registerPasskey(
    session: string,
    auth: SimAuthenticator,
    o: AssertOverrides & { label?: string } = {},
  ): Promise<Response> {
    const optionsRes = await fetch(`${base}/api/me/passkeys/options`, {
      method: "POST",
      headers: hdrs({ cookie: session }),
    });
    expect(optionsRes.status).toBe(200);
    const challenge = ((await optionsRes.json()) as { challenge: string }).challenge;
    const payload = { ...registrationResponse(auth, challenge, o), ...(o.label !== undefined ? { label: o.label } : {}) };
    return fetch(`${base}/api/me/passkeys/verify`, {
      method: "POST",
      headers: hdrs({ cookie: session }),
      body: JSON.stringify(payload),
    });
  }

  const notices = (mail: string) =>
    db.query<{ template: string; payload: Record<string, unknown> }>(
      `SELECT template, payload FROM email_outbox WHERE to_email = $1 AND template LIKE 'security.%' ORDER BY created_at`,
      [mail],
    );

  beforeAll(async () => {
    Object.assign(process.env, PASSKEY_TEST_ENV); // flag + RP config, read per call
    db = new pg.Client({ connectionString });
    await db.connect();
    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json({ limit: "256kb" }));
    const { mountApiRoutes } = await import("../src/routes.js"); // after vi.mock hoisting
    mountApiRoutes(app);
    server = await listenLocal(app);
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    sendSpy.mockReset();
    await db.query("DELETE FROM webauthn_challenges").catch(() => undefined);
    await db.query("DELETE FROM email_outbox WHERE to_email LIKE $1", [`${runTag}%`]).catch(() => undefined);
  });

  afterAll(async () => {
    for (const k of ["AUTH_PASSKEYS_ENABLED", "WEBAUTHN_RP_ID", "WEBAUTHN_ORIGIN"] as const) {
      delete process.env[k];
    }
    server.close();
    await new Promise((r) => setTimeout(r, 50));
    await db.query("DELETE FROM webauthn_challenges").catch(() => undefined);
    await db.query("DELETE FROM email_outbox WHERE to_email LIKE $1", [`${runTag}%`]).catch(() => undefined);
    await db.query(`DELETE FROM sellers WHERE email LIKE '${runTag}%'`).catch(() => undefined);
    await db.end().catch(() => {});
    await pool.end().catch(() => {});
  });

  // --- flag posture + boot validation -------------------------------------

  it("flag-off posture: every route 404, methods reports passkeys false, boot validation skipped", async () => {
    const savedBase = process.env.PUBLIC_BASE_URL;
    for (const k of ["AUTH_PASSKEYS_ENABLED", "WEBAUTHN_RP_ID", "WEBAUTHN_ORIGIN", "PUBLIC_BASE_URL"] as const) {
      delete process.env[k];
    }
    try {
      for (const [path, method, body] of [
        ["/api/auth/passkey/options", "POST", undefined],
        ["/api/auth/passkey/verify", "POST", { id: "x" }],
        ["/api/me/passkeys", "GET", undefined],
        ["/api/me/passkeys/options", "POST", undefined],
        ["/api/me/passkeys/verify", "POST", { id: "x" }],
        ["/api/me/passkeys/00000000-0000-4000-8000-000000000000", "DELETE", undefined],
        ["/api/me/password", "DELETE", undefined],
      ] as const) {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: hdrs(),
          body: body ? JSON.stringify(body) : undefined,
        });
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "Not found." });
      }
      const methods = await fetch(`${base}/api/auth/methods`);
      expect(await methods.json()).toMatchObject({ password: true, email_code: false, passkeys: false });
      // Flag OFF: a broken RP config must NOT fail boot (byte-identical boot).
      expect(() => assertPasskeysBootConfig()).not.toThrow();
    } finally {
      Object.assign(process.env, PASSKEY_TEST_ENV);
      if (savedBase !== undefined) process.env.PUBLIC_BASE_URL = savedBase;
    }
    const methodsOn = await fetch(`${base}/api/auth/methods`);
    expect(await methodsOn.json()).toMatchObject({ passkeys: true });
  });

  it("boot validation: flag on + missing/invalid RP config fails startup; suffix RP ids pass", () => {
    const saved = process.env.WEBAUTHN_RP_ID;
    const savedOrigin = process.env.WEBAUTHN_ORIGIN;
    try {
      delete process.env.WEBAUTHN_RP_ID;
      delete process.env.WEBAUTHN_ORIGIN;
      delete process.env.PUBLIC_BASE_URL;
      // No config at all → refuse startup.
      expect(() => assertPasskeysBootConfig()).toThrow(/no WebAuthn RP is configured/i);
      // RP ID that is not a registrable suffix of the origin → refuse.
      process.env.WEBAUTHN_RP_ID = "evil.example";
      process.env.WEBAUTHN_ORIGIN = ORIGIN;
      expect(() => assertPasskeysBootConfig()).toThrow(/registrable suffix/i);
      // Origin with a path → refuse (assertions compare the exact origin).
      process.env.WEBAUTHN_RP_ID = RP_ID;
      process.env.WEBAUTHN_ORIGIN = `${ORIGIN}/app`;
      expect(() => assertPasskeysBootConfig()).toThrow(/origin only/i);
      // Exact host and subdomain suffix both pass.
      process.env.WEBAUTHN_ORIGIN = ORIGIN;
      expect(() => assertPasskeysBootConfig()).not.toThrow();
      process.env.WEBAUTHN_RP_ID = "thingery.test";
      process.env.WEBAUTHN_ORIGIN = "https://auth.thingery.test";
      expect(() => assertPasskeysBootConfig()).not.toThrow();
    } finally {
      if (saved === undefined) delete process.env.WEBAUTHN_RP_ID;else process.env.WEBAUTHN_RP_ID = saved;
      if (savedOrigin === undefined) delete process.env.WEBAUTHN_ORIGIN;else process.env.WEBAUTHN_ORIGIN = savedOrigin;
    }
  });

  // --- login happy path + RA1 step-up -------------------------------------

  it("passkey login: discoverable, no email, 200 + session; eligible passkey stamps last_credential_auth_at", async () => {
    const seller = await signup();
    const session = await passwordLogin(seller);
    const auth = makeAuthenticator();
    const reg = await registerPasskey(session, auth, { label: "Laptop" });
    expect(reg.status).toBe(200);
    const regBody = (await reg.json()) as { ok: boolean; passkey: { label: string }; step_up_wait_hours: number };
    expect(regBody).toMatchObject({ ok: true, passkey: { label: "Laptop" }, step_up_wait_hours: 0 });

    await db.query(`UPDATE sellers SET last_credential_auth_at = NULL WHERE id = $1`, [seller.id]);
    const login = await passkeyLogin(auth);
    expect(login.status).toBe(200);
    expect(await login.json()).toMatchObject({ seller: { email: seller.email } });
    expect(login.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(true);
    // RA1: no payout account → step_up_from was insert-time → the assertion
    // IS eligible → last_credential_auth_at stamped.
    const stamps = await db.query<{ last_credential_auth_at: Date | null }>(
      `SELECT last_credential_auth_at FROM sellers WHERE id = $1`,
      [seller.id],
    );
    expect(stamps.rows[0]!!.last_credential_auth_at).not.toBeNull();
    expect(login.headers.getSetCookie().join(" ")).toMatch(/HttpOnly/i);
  });

  it("RA1 step-up denial: a PENDING passkey (added with payout account connected) signs in but NEVER stamps", async () => {
    const seller = await signup();
    const session = await passwordLogin(seller);
    await db.query(`UPDATE sellers SET stripe_account_id = 'acct_test_stepup' WHERE id = $1`, [seller.id]);
    const auth = makeAuthenticator();
    const reg = await registerPasskey(session, auth);
    expect(reg.status).toBe(200);
    expect(((await reg.json()) as { step_up_wait_hours: number }).step_up_wait_hours).toBe(24);
    // The register path itself never stamps, even with a password stamp on file.
    await db.query(`UPDATE sellers SET last_credential_auth_at = NULL WHERE id = $1`, [seller.id]);
    const login = await passkeyLogin(auth);
    expect(login.status).toBe(200); // sign-in works
    const stamps = await db.query<{ last_credential_auth_at: Date | null }>(
      `SELECT last_credential_auth_at, (SELECT step_up_from FROM seller_passkeys WHERE seller_id = $1 LIMIT 1) AS step_up_from
         FROM sellers WHERE id = $1`,
      [seller.id],
    );
    expect(stamps.rows[0]!!.last_credential_auth_at).toBeNull(); // payout-eligible freshness NOT minted
    expect(stamps.rows[0]!!.step_up_from).toBeTruthy(); // fixed at insert, ~24h out
    // Crossing the window makes the SAME flow stamp (judged at stamp time).
    await db.query(`UPDATE seller_passkeys SET step_up_from = now() - interval '1 hour' WHERE seller_id = $1`, [seller.id]);
    const login2 = await passkeyLogin(auth); // new challenge, same credential
    expect(login2.status).toBe(200);
    const stamps2 = await db.query<{ last_credential_auth_at: Date | null }>(
      `SELECT last_credential_auth_at FROM sellers WHERE id = $1`,
      [seller.id],
    );
    expect(stamps2.rows[0]!!.last_credential_auth_at).not.toBeNull();
  });

  // --- failure shapes: ONE fixed 400, no oracle ----------------------------

  const INVALID_BODY = { error: "Sign-in failed. Try again or use another sign-in method." };

  async function expectFixed400(body: unknown): Promise<void> {
    const res = await fetch(`${base}/api/auth/passkey/verify`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID_BODY);
  }

  it("wrong origin, wrong RP ID, missing UV, reused challenge, unknown credential, malformed body: one fixed 400", async () => {
    const seller = await signup();
    const session = await passwordLogin(seller);
    const auth = makeAuthenticator();
    expect((await registerPasskey(session, auth)).status).toBe(200);

    async function badAssertion(o: AssertOverrides): Promise<void> {
      const optionsRes = await fetch(`${base}/api/auth/passkey/options`, { method: "POST", headers: hdrs() });
      const challenge = ((await optionsRes.json()) as { challenge: string }).challenge;
      await expectFixed400(assertionResponse(auth, challenge, o));
    }
    await badAssertion({ origin: "https://evil.test" }); // wrong origin
    await badAssertion({ rpId: "evil.test" }); // wrong RP ID (rpIdHash mismatch)
    await badAssertion({ uv: false }); // missing user verification
    // Unknown credential id: same fixed body as a bad signature (no oracle).
    const stranger = makeAuthenticator();
    {
      const optionsRes = await fetch(`${base}/api/auth/passkey/options`, { method: "POST", headers: hdrs() });
      const challenge = ((await optionsRes.json()) as { challenge: string }).challenge;
      const payload = assertionResponse(stranger, challenge);
      await expectFixed400(payload);
    }
    // Malformed bodies never touch the challenge table meaningfully.
    await expectFixed400({});
    await expectFixed400({ id: "abc", response: { clientDataJSON: "!!!" } });
    // Reused challenge: a valid assertion replayed is refused.
    const optionsRes = await fetch(`${base}/api/auth/passkey/options`, { method: "POST", headers: hdrs() });
    const challenge = ((await optionsRes.json()) as { challenge: string }).challenge;
    const payload = JSON.stringify(assertionResponse(auth, challenge));
    const first = await fetch(`${base}/api/auth/passkey/verify`, { method: "POST", headers: hdrs(), body: payload });
    expect(first.status).toBe(200);
    const replay = await fetch(`${base}/api/auth/passkey/verify`, { method: "POST", headers: hdrs(), body: payload });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual(INVALID_BODY);
  });

  it("counter regression: refused (library refuses newCounter <= stored)", async () => {
    const seller = await signup();
    const session = await passwordLogin(seller);
    const auth = makeAuthenticator();
    expect((await registerPasskey(session, auth)).status).toBe(200);
    // First assertions with rising counters succeed…
    expect((await passkeyLogin(auth, { counter: 5 })).status).toBe(200);
    expect((await passkeyLogin(auth, { counter: 6 })).status).toBe(200);
    // …a backwards counter is refused with the fixed body.
    await (async () => {
      const optionsRes = await fetch(`${base}/api/auth/passkey/options`, { method: "POST", headers: hdrs() });
      const challenge = ((await optionsRes.json()) as { challenge: string }).challenge;
      await expectFixed400(assertionResponse(auth, challenge, { counter: 3 }));
    })();
    // Stored counter never moved backwards.
    const row = await db.query<{ counter: string }>(`SELECT counter::text AS counter FROM seller_passkeys WHERE seller_id = $1`, [seller.id]);
    expect(Number(row.rows[0]!!.counter)).toBe(6);
  });

  // --- registration --------------------------------------------------------

  it("registration: challenge bound to the session's seller; another session cannot present it", async () => {
    const a = await signup();
    const b = await signup();
    const sessionA = await passwordLogin(a);
    const sessionB = await passwordLogin(b);
    // A starts a registration; B tries to present A's challenge.
    const optionsRes = await fetch(`${base}/api/me/passkeys/options`, { method: "POST", headers: hdrs({ cookie: sessionA }) });
    const challenge = ((await optionsRes.json()) as { challenge: string }).challenge;
    const auth = makeAuthenticator();
    const hijack = await fetch(`${base}/api/me/passkeys/verify`, {
      method: "POST",
      headers: hdrs({ cookie: sessionB }),
      body: JSON.stringify(registrationResponse(auth, challenge)),
    });
    expect(hijack.status).toBe(400);
    expect(await hijack.json()).toEqual({
      error: "Could not add this passkey. Start again and follow your browser's prompts.",
    });
    expect(await db.query(`SELECT 1 FROM seller_passkeys WHERE seller_id = ANY($1)`, [[a.id, b.id]]).then((r) => r.rowCount)).toBe(0);
    // A presents it properly → stored with the label, notice planned in the
    // SAME transaction (outbox row exists; no direct mailer send).
    const sendsBefore = sendSpy.mock.calls.length;
    const ok = await fetch(`${base}/api/me/passkeys/verify`, {
      method: "POST",
      headers: hdrs({ cookie: sessionA }),
      body: JSON.stringify({ ...registrationResponse(auth, challenge), label: "Yubikey" }),
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { passkey: { label: string } }).passkey.label).toBe("Yubikey");
    const stored = await db.query<{ label: string; seller_id: string }>(
      `SELECT label, seller_id::text AS seller_id FROM seller_passkeys WHERE seller_id = $1`,
      [a.id],
    );
    expect(stored.rows[0]!!.label).toBe("Yubikey");
    const notice = await notices(a.email);
    expect(notice.rows.map((r) => r.template)).toEqual(["security.passkey_added.v1"]);
    expect(notice.rows[0]!!.payload).toMatchObject({ label: "Yubikey" });
    expect(sendSpy.mock.calls.length).toBe(sendsBefore); // outbox, never direct
  });

  it("registration: reused challenge and wrong origin refused; duplicate credential on another account refused", async () => {
    const seller = await signup();
    const session = await passwordLogin(seller);
    const auth = makeAuthenticator();
    // Reused challenge.
    const optionsRes = await fetch(`${base}/api/me/passkeys/options`, { method: "POST", headers: hdrs({ cookie: session }) });
    const challenge = ((await optionsRes.json()) as { challenge: string }).challenge;
    const payload = JSON.stringify(registrationResponse(auth, challenge));
    const first = await fetch(`${base}/api/me/passkeys/verify`, { method: "POST", headers: hdrs({ cookie: session }), body: payload });
    expect(first.status).toBe(200);
    const replay = await fetch(`${base}/api/me/passkeys/verify`, { method: "POST", headers: hdrs({ cookie: session }), body: payload });
    expect(replay.status).toBe(400);
    // Wrong origin on a fresh registration.
    const auth2 = makeAuthenticator();
    const opts2 = await fetch(`${base}/api/me/passkeys/options`, { method: "POST", headers: hdrs({ cookie: session }) });
    const challenge2 = ((await opts2.json()) as { challenge: string }).challenge;
    const wrongOrigin = await fetch(`${base}/api/me/passkeys/verify`, {
      method: "POST",
      headers: hdrs({ cookie: session }),
      body: JSON.stringify(registrationResponse(auth2, challenge2, { origin: "https://evil.test" })),
    });
    expect(wrongOrigin.status).toBe(400);
    // Duplicate credential: the SAME authenticator registered on another
    // account — the UNIQUE credential_id refuses it (23505 → 409).
    const other = await signup();
    const otherSession = await passwordLogin(other);
    const opts3 = await fetch(`${base}/api/me/passkeys/options`, { method: "POST", headers: hdrs({ cookie: otherSession }) });
    const challenge3 = ((await opts3.json()) as { challenge: string }).challenge;
    const dup = await fetch(`${base}/api/me/passkeys/verify`, {
      method: "POST",
      headers: hdrs({ cookie: otherSession }),
      body: JSON.stringify(registrationResponse(auth, challenge3)),
    });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: string }).error).toMatch(/already registered/i);
    // The duplicate attempt must not have consumed A's credential state.
    const rows = await db.query<{ seller_id: string }>(`SELECT seller_id::text AS seller_id FROM seller_passkeys WHERE credential_id = $1`, [b64u(auth.credentialId)]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!!.seller_id).toBe(seller.id);
  });

  it("register options exclude existing credentials; adding a passkey never refreshes last_credential_auth_at", async () => {
    const seller = await signup();
    const session = await passwordLogin(seller);
    const auth1 = makeAuthenticator();
    expect((await registerPasskey(session, auth1)).status).toBe(200);
    const opts = await fetch(`${base}/api/me/passkeys/options`, { method: "POST", headers: hdrs({ cookie: session }) });
    const optionsJson = (await opts.json()) as {
      excludeCredentials: Array<{ id: string }>;
      authenticatorSelection: { residentKey: string; userVerification: string };
    };
    expect(optionsJson.excludeCredentials.map((c) => c.id)).toEqual([b64u(auth1.credentialId)]);
    expect(optionsJson.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    // RA1 invariant: adding a credential is NOT a credential re-proof.
    await db.query(`UPDATE sellers SET last_credential_auth_at = NULL WHERE id = $1`, [seller.id]);
    const auth2 = makeAuthenticator();
    expect((await registerPasskey(session, auth2)).status).toBe(200);
    const stamps = await db.query<{ last_credential_auth_at: Date | null }>(
      `SELECT last_credential_auth_at FROM sellers WHERE id = $1`,
      [seller.id],
    );
    expect(stamps.rows[0]!!.last_credential_auth_at).toBeNull();
  });

  // --- management ----------------------------------------------------------

  it("list + delete: fresh-auth gate, foreign 404, garbage 404, notice, removed credential cannot login", async () => {
    const seller = await signup();
    const auth = makeAuthenticator();
    {
      const session = await passwordLogin(seller);
      expect((await registerPasskey(session, auth, { label: "Phone" })).status).toBe(200);
    }
    // Listing works with a plain session.
    const plain = sessionOf(
      await (async () => {
        const r = await passkeyLogin(auth);
        expect(r.status).toBe(200);
        return r;
      })(),
    );
    const list = await fetch(`${base}/api/me/passkeys`, { headers: hdrs({ cookie: plain }) });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { passkeys: Array<{ id: string; label: string }> };
    expect(listBody.passkeys.map((p) => p.label)).toEqual(["Phone"]);
    const passkeyId = listBody.passkeys[0]!!.id;

    // Delete without fresh credential auth → 403 reauth_required.
    const stale = await signupAndStaleSession(seller);
    const denied = await fetch(`${base}/api/me/passkeys/${passkeyId}`, { method: "DELETE", headers: hdrs({ cookie: stale }) });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { code: string }).code).toBe("reauth_required");

    // Garbage + foreign ids → 404 (also under fresh auth).
    const fresh = await passwordLogin(seller);
    const garbage = await fetch(`${base}/api/me/passkeys/not-a-uuid`, { method: "DELETE", headers: hdrs({ cookie: fresh }) });
    expect(garbage.status).toBe(404);
    const foreign = await fetch(`${base}/api/me/passkeys/00000000-0000-4000-8000-000000000000`, {
      method: "DELETE",
      headers: hdrs({ cookie: fresh }),
    });
    expect(foreign.status).toBe(404);

    // Real delete: 200, notice in the same transaction, credential gone.
    const del = await fetch(`${base}/api/me/passkeys/${passkeyId}`, { method: "DELETE", headers: hdrs({ cookie: fresh }) });
    expect(del.status).toBe(200);
    const notice = await notices(seller.email);
    expect(notice.rows.map((r) => r.template)).toEqual(["security.passkey_added.v1", "security.passkey_removed.v1"]);
    const remaining = await db.query(`SELECT 1 FROM seller_passkeys WHERE id = $1`, [passkeyId]);
    expect(remaining.rowCount).toBe(0);
    // The removed credential can no longer sign in (fixed 400, same body).
    await expectFixed400(await (async () => {
      const optionsRes = await fetch(`${base}/api/auth/passkey/options`, { method: "POST", headers: hdrs() });
      const challenge = ((await optionsRes.json()) as { challenge: string }).challenge;
      return assertionResponse(auth, challenge);
    })());
  });

  /** A session that was fresh once but has gone stale (reauth window passed
   *  → backdate last_credential_auth_at). */
  it("list exposes step_up_from: now for a passkey added before a payout account, ~24 h out for one added after (THI-6217)", async () => {
    const seller = await signup();
    const session = await passwordLogin(seller);
    expect((await registerPasskey(session, makeAuthenticator(), { label: "Before payouts" })).status).toBe(200);
    await db.query(`UPDATE sellers SET stripe_account_id = 'acct_test_list_wait' WHERE id = $1`, [seller.id]);
    expect((await registerPasskey(session, makeAuthenticator(), { label: "After payouts" })).status).toBe(200);

    const list = await fetch(`${base}/api/me/passkeys`, { headers: hdrs({ cookie: session }) });
    expect(list.status).toBe(200);
    const { passkeys } = (await list.json()) as { passkeys: Array<{ label: string; step_up_from: string }> };
    const stepUpFrom = (label: string): number => {
      const value = passkeys.find((p) => p.label === label)!!.step_up_from;
      expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/); // ISO 8601, as created_at
      return new Date(value).getTime();
    };
    const hour = 3600_000;
    // No payout account at registration: usable for step-up at once (not in the future).
    expect(stepUpFrom("Before payouts")).toBeLessThanOrEqual(Date.now());
    expect(stepUpFrom("Before payouts")).toBeGreaterThan(Date.now() - hour);
    // Payout account connected at registration: the fixed 24 h wait.
    expect(stepUpFrom("After payouts")).toBeGreaterThan(Date.now() + 23 * hour);
    expect(stepUpFrom("After payouts")).toBeLessThanOrEqual(Date.now() + 24 * hour);
    // The value is the stored column, not a recompute.
    const stored = await db.query<{ label: string; step_up_from: Date }>(
      `SELECT label, step_up_from FROM seller_passkeys WHERE seller_id = $1`,
      [seller.id],
    );
    for (const row of stored.rows) expect(stepUpFrom(row.label)).toBe(row.step_up_from.getTime());
  });

  async function signupAndStaleSession(seller: { email: string; password: string }): Promise<string> {
    const session = await passwordLogin(seller);
    await db.query(`UPDATE sellers SET last_credential_auth_at = now() - interval '1 hour' WHERE email = $1`, [seller.email]);
    return session;
  }

  // --- password removal (passwordless end-state) ---------------------------

  it("password removal: needs a passkey + fresh auth; sessions survive; old password dies; idempotency 409", async () => {
    const seller = await signup();
    const session = await passwordLogin(seller);

    // No passkey yet → refused.
    const noPasskey = await fetch(`${base}/api/me/password`, { method: "DELETE", headers: hdrs({ cookie: session }) });
    expect(noPasskey.status).toBe(400);
    expect(((await noPasskey.json()) as { code: string }).code).toBe("passkey_required");

    // Passkey on file but stale auth → 403.
    const auth = makeAuthenticator();
    expect((await registerPasskey(session, auth)).status).toBe(200);
    const stale = await signupAndStaleSession(seller);
    const denied = await fetch(`${base}/api/me/password`, { method: "DELETE", headers: hdrs({ cookie: stale }) });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { code: string }).code).toBe("reauth_required");

    // Fresh auth → removed; notice planned; sessions survive.
    const fresh = await passwordLogin(seller);
    const ok = await fetch(`${base}/api/me/password`, { method: "DELETE", headers: hdrs({ cookie: fresh }) });
    expect(ok.status).toBe(200);
    const stored = await db.query<{ password_hash: string | null }>(`SELECT password_hash FROM sellers WHERE id = $1`, [seller.id]);
    expect(stored.rows[0]!!.password_hash).toBeNull();
    const notice = await notices(seller.email);
    expect(notice.rows.map((r) => r.template)).toEqual(["security.passkey_added.v1", "security.password_removed.v1"]);
    const me = await fetch(`${base}/api/me`, { headers: hdrs({ cookie: fresh }) });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { seller: { email: string } | null }).seller?.email).toBe(seller.email);

    // The old password no longer authenticates.
    const dead = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: hdrs(),
      body: JSON.stringify({ email: seller.email, password: seller.password }),
    });
    expect(dead.status).toBe(401);

    // Already passwordless → 409.
    const again = await fetch(`${base}/api/me/password`, { method: "DELETE", headers: hdrs({ cookie: fresh }) });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe("no_password");
  });

  it("anonymous and cross-account management requests are 401", async () => {
    for (const [path, method] of [
      ["/api/me/passkeys", "GET"],
      ["/api/me/passkeys/options", "POST"],
      ["/api/me/passkeys/verify", "POST"],
      ["/api/me/passkeys/00000000-0000-4000-8000-000000000000", "DELETE"],
      ["/api/me/password", "DELETE"],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method, headers: hdrs(), body: method === "POST" ? "{}" : undefined });
      expect(res.status).toBe(401);
    }
  });

  // --- retention sweep -----------------------------------------------------

  it("challenge sweep: expired-unconsumed rows reclaimed, live rows kept", async () => {
    await db.query(
      `INSERT INTO webauthn_challenges (challenge, purpose, seller_id, expires_at)
       VALUES ('old', 'login', NULL, now() - interval '25 hours'),
              ('fresh', 'login', NULL, now() + interval '1 minute')`,
    );
    await runWebauthnChallengeSweeps();
    const rows = await db.query<{ challenge: string }>(`SELECT challenge FROM webauthn_challenges WHERE challenge IN ('old','fresh')`);
    expect(rows.rows.map((r) => r.challenge).sort()).toEqual(["fresh"]);
    await db.query(`DELETE FROM webauthn_challenges WHERE challenge = 'fresh'`);
  });
});
