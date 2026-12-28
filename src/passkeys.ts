// Passkey sign-in + management (THI-5295 PR 3, spec
// docs/specs/passwordless-and-passkeys.md). The reviewed Security contract
// this module implements, in one place:
//
// • Discoverable credentials only: login needs no email — the authenticator
//   holds the hint. User verification and a resident key are REQUIRED on
//   both registration and assertion (requireUserVerification: true, resident
//   key required in authenticatorSelection).
// • RP configuration never comes from request headers: WEBAUTHN_RP_ID and
//   WEBAUTHN_ORIGIN default to the host/origin of PUBLIC_BASE_URL. The RP ID
//   is permanent — changing it invalidates every passkey — and is validated
//   AT BOOT (registrable-suffix rule) when the flag is on, so a
//   misconfiguration fails startup instead of failing requests one by one.
// • Challenges are random, stored server side (webauthn_challenges), last
//   five minutes and work ONCE — looked up by challenge value and deleted on
//   use. A register challenge is bound to the session's seller_id; another
//   session cannot present it.
// • A signature counter that goes BACKWARDS is rejected and logged. A
//   counter that stays at zero is normal for synced passkeys.
// • Step-up (spec "Confirming payout changes"): an eligible passkey
//   assertion writes sellers.last_credential_auth_at ONLY when
//   now() >= step_up_from of the credential used — a login with a pending
//   passkey creates no payout-eligible freshness at any point inside the
//   24-hour window. Eligibility is judged at stamp time. The payout gate
//   itself (hasFreshCredentialAuth) is unchanged. step_up_from is fixed at
//   insert and never shortened by later events (not even a later password
//   fresh-auth): a passkey added without fresh payout-relevant authority
//   stays payout-inert for 24 h. An account with NO connected payout account
//   skips the wait (step_up_from = insert time) so new sellers can set up
//   payouts straight away — accepted in the Security review (a first
//   connection needs the attacker's own KYC-verified payout account, and the
//   fraud-flag machinery re-checks at decision time).
// • Adding/removing a passkey or removing the password plans a security
//   notice into email_outbox in the SAME transaction (commit or abort with
//   the change; dedupe key once per passkey/event).
// • AUTH_PASSKEYS_ENABLED ships OFF in this PR — bare 404 when off, and
//   /api/auth/methods reports the resulting state to the web.
//
// THI-2294 RA1 invariant (amended by this spec): password AND ELIGIBLE
// passkey assertions may write last_credential_auth_at (both go through
// markCredentialAuth below); email-code verification NEVER does.

import crypto from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { pool } from "./db.js";
import { markCredentialAuth } from "./auth.js";
import { planSecurityEmailRows } from "./notify/seller-security.js";

// ---------------------------------------------------------------------------
// Flag (emailCodeFlagOn posture: read per call so tests can toggle without
// restart tooling; production toggles restart via deploy).

/** Raw flag: AUTH_PASSKEYS_ENABLED=1|true. Off by default in every PR. */
export function passkeyFlagOn(): boolean {
  const flag = (process.env.AUTH_PASSKEYS_ENABLED ?? "").trim();
  return flag === "1" || flag === "true";
}

/** Effective enablement — the flag alone (passkeys need no mailer: notices
 *  ride the outbox and commit with their change, codes are not involved). */
export function passkeyEnabled(): boolean {
  return passkeyFlagOn();
}

// ---------------------------------------------------------------------------
// RP configuration (never from request headers) + boot validation.

/** How long a WebAuthn challenge may sit before its assertion/registration
 *  is refused (spec: five minutes). */
export const PASSKEY_CHALLENGE_TTL_S = 300;
/** The payout step-up wait for a credential added without fresh payout
 *  authority while a payout account is connected (Security verdict: 24 h). */
export const PASSKEY_STEP_UP_HOURS = 24;
/** Static rpName shown by authenticators (not the RP ID, which is enforced). */
const RP_NAME = "Thingery";

export interface WebauthnRpConfig {
  rpId: string;
  origin: string;
}

/** Resolves the RP configuration per call (env may be toggled by tests).
 *  WEBAUTHN_RP_ID / WEBAUTHN_ORIGIN default to the host and origin of
 *  PUBLIC_BASE_URL; explicit env wins. null when nothing usable is set —
 *  callers treat that as "feature not configured" (routes 404 via the flag;
 *  boot validation fails loudly when the flag is on). */
export function webauthnRpConfig(): WebauthnRpConfig | null {
  const rpId = (process.env.WEBAUTHN_RP_ID ?? "").trim();
  const origin = (process.env.WEBAUTHN_ORIGIN ?? "").trim();
  if (rpId && origin) return { rpId, origin };
  const base = (process.env.PUBLIC_BASE_URL ?? "").trim();
  if (!base) return null;
  try {
    const url = new URL(base);
    return { rpId: rpId || url.hostname.toLowerCase(), origin: origin || url.origin };
  } catch {
    return null;
  }
}

/** WebAuthn registrable-suffix rule: the RP ID must equal the origin's host
 *  or be a dot-delimited suffix of it. Called at boot (flag on) so a broken
 *  RP configuration fails startup instead of failing every request later
 *  (spec). Throws with a plain-language message; index.ts lets it propagate. */
export function assertPasskeysBootConfig(): void {
  if (!passkeyFlagOn()) return; // flag-off deployments keep byte-identical boot
  const cfg = webauthnRpConfig();
  if (!cfg) {
    throw new Error(
      "AUTH_PASSKEYS_ENABLED is on but no WebAuthn RP is configured — set WEBAUTHN_RP_ID and WEBAUTHN_ORIGIN (or PUBLIC_BASE_URL).",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(cfg.origin);
  } catch {
    throw new Error(`WEBAUTHN_ORIGIN is not a valid origin: "${cfg.origin}".`);
  }
  // Origin ONLY (scheme://host[:port]) — a path would make every assertion
  // fail the exact-origin comparison, so refuse it at boot.
  if (parsed.origin !== cfg.origin) {
    throw new Error(`WEBAUTHN_ORIGIN must be the origin only (scheme://host[:port], no path): "${cfg.origin}".`);
  }
  const hostname = parsed.hostname.toLowerCase();
  const rpId = cfg.rpId.toLowerCase();
  if (hostname !== rpId && !hostname.endsWith(`.${rpId}`)) {
    throw new Error(
      `WEBAUTHN_RP_ID "${cfg.rpId}" is not a registrable suffix of WEBAUTHN_ORIGIN host "${hostname}" — passkey assertions would all be refused. Fix the configuration and restart.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Challenge store (webauthn_challenges): random, server-held, five-minute
// TTL, single use — looked up by challenge value, DELETED ON USE. Register
// challenges bind to the session's seller; login challenges are anonymous
// (discoverable credentials — the authenticator carries the hint).

/** Creates a challenge row and returns the RAW challenge bytes to embed in
 *  the generated options. The row stores base64url(raw bytes) — exactly what
 *  the client will echo, because @simplewebauthn/server emits
 *  base64url-of-the-Uint8Array when given bytes (a string would be treated
 *  as UTF-8 data and transcoded, which would desync row and response).
 *  A new REGISTER challenge supersedes the seller's previous one (one live
 *  registration flow per session); LOGIN challenges never supersede — two
 *  browsers may start a sign-in at once and each presents only its own
 *  challenge. */
export async function createWebauthnChallenge(
  purpose: "login" | "register",
  sellerId: string | null,
): Promise<Uint8Array> {
  const challenge = crypto.randomBytes(32);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (purpose === "register" && sellerId) {
      await client.query(
        `DELETE FROM webauthn_challenges WHERE purpose = 'register' AND seller_id = $1`,
        [sellerId],
      );
    }
    await client.query(
      `INSERT INTO webauthn_challenges (challenge, purpose, seller_id, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [challenge.toString("base64url"), purpose, sellerId, new Date(Date.now() + PASSKEY_CHALLENGE_TTL_S * 1000)],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  return challenge;
}

/** Single-use consumption by challenge value (+ purpose, + binding seller
 *  when non-null). Deletes the row and returns the challenge when it was
 *  live; anything else (unknown, expired, wrong purpose, wrong seller) is
 *  indistinguishable — the caller answers one fixed failure. */
export async function consumeWebauthnChallenge(
  challenge: string,
  purpose: "login" | "register",
  sellerId: string | null,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `DELETE FROM webauthn_challenges
      WHERE challenge = $1 AND purpose = $2 AND expires_at > now()
        AND (($3::uuid IS NULL AND seller_id IS NULL) OR seller_id = $3)`,
    [challenge, purpose, sellerId],
  );
  return rowCount === 1;
}

// ---------------------------------------------------------------------------
// Client-payload extraction: the challenge a response carries is HOW we find
// its row (spec: looked up by challenge value). clientDataJSON is base64url.

/** Extracts the challenge from a response's clientDataJSON. Returns null on
 *  any structural surprise (missing/malformed fields are the caller's fixed
 *  400, never a 500 — the verify functions would also throw, but the
 *  challenge lookup happens BEFORE verification so a malformed body must not
 *  touch the database at all). */
export function challengeFromResponse(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const response = (body as { response?: { clientDataJSON?: unknown } }).response;
  const clientDataJSON = response?.clientDataJSON;
  if (typeof clientDataJSON !== "string" || clientDataJSON.length === 0 || clientDataJSON.length > 16_384) {
    return null;
  }
  try {
    const json = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as {
      challenge?: unknown;
    };
    return typeof json.challenge === "string" && json.challenge.length > 0 ? json.challenge : null;
  } catch {
    return null;
  }
}

/** The credential id a response claims (base64url). null when absent/oversized
 *  — structural gate before any database access. */
export function credentialIdFromResponse(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const id = (body as { id?: unknown }).id;
  if (typeof id !== "string" || id.length === 0 || id.length > 2048) return null;
  return id;
}

// ---------------------------------------------------------------------------
// Login (POST /api/auth/passkey/options + /verify — anonymous, discoverable).

/** Builds the discoverable-credential assertion options (no email, no
 *  allow-list — every passkey of every account can answer; the challenge is
 *  the only state). Returns the options JSON the browser passes to
 *  navigator.credentials.get(). null when the RP is not configured. */
export async function loginOptions(): Promise<PublicKeyCredentialRequestOptionsJSON | null> {
  const cfg = webauthnRpConfig();
  if (!cfg) return null;
  const challenge = await createWebauthnChallenge("login", null);
  return generateAuthenticationOptions({
    rpID: cfg.rpId,
    // Fresh Uint8Array (plain ArrayBuffer backing) so the library keeps the
    // bytes as-is and emits base64url(bytes) = the stored challenge value.
    challenge: new Uint8Array(challenge),
    userVerification: "required",
    timeout: PASSKEY_CHALLENGE_TTL_S * 1000,
  });
}

export type PasskeyLoginOutcome =
  | { status: "logged_in"; seller: { id: string; display_name: string; email: string; session_epoch: number } }
  | { status: "invalid" };

/** Verifies a discoverable assertion and (on success) returns the account to
 *  sign in. Challenge single-use by value; credential must exist; signature,
 *  origin, RP ID and user verification are checked by the library; a
 *  backwards counter is refused; an ELIGIBLE credential stamps
 *  last_credential_auth_at (a pending one never does — see module header).
 *  `invalid` covers every failure shape with one answer (route sends one
 *  fixed 400 — no oracle for whether a credential exists). */
export async function verifyPasskeyLogin(body: unknown): Promise<PasskeyLoginOutcome> {
  const cfg = webauthnRpConfig();
  if (!cfg) return { status: "invalid" };
  const challenge = challengeFromResponse(body);
  const credentialId = credentialIdFromResponse(body);
  if (!challenge || !credentialId) return { status: "invalid" };
  if (!(await consumeWebauthnChallenge(challenge, "login", null))) return { status: "invalid" };
  // The credential row IS the authorization index: unknown credential ids
  // get the same fixed answer as a bad signature (no account oracle).
  const stored = await pool.query<{
    id: string;
    seller_id: string;
    public_key: Buffer;
    counter: string;
    step_up_from: Date;
  }>(
    `SELECT id, seller_id, public_key, counter::text AS counter, step_up_from
       FROM seller_passkeys WHERE credential_id = $1`,
    [credentialId],
  );
  const passkey = stored.rows[0];
  if (!passkey) return { status: "invalid" };
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: body as AuthenticationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: cfg.origin,
      expectedRPID: cfg.rpId,
      credential: {
        id: credentialId,
        publicKey: new Uint8Array(passkey.public_key),
        counter: Number(passkey.counter),
      },
      requireUserVerification: true,
    });
  } catch {
    // Malformed payloads and failed signature checks land here — one answer.
    return { status: "invalid" };
  }
  if (!verification.verified) return { status: "invalid" };
  const newCounter = verification.authenticationInfo.newCounter;
  // Counter regression (cloned authenticator) never reaches here: the
  // library refuses newCounter <= stored counter (when either is non-zero)
  // by throwing, which lands in the catch above — rejected AND logged via
  // the route's passkey_rejected event (spec). A counter that stays at
  // zero is normal for synced passkeys and passes.
  // Counter/last-used update is best-effort AFTER the cryptographic verdict:
  // a failed metadata write must not fail a legitimate login (same posture
  // as the RA1 stamp in authenticatePassword).
  await pool
    .query(`UPDATE seller_passkeys SET counter = $2, last_used_at = now() WHERE id = $1`, [
      passkey.id,
      newCounter,
    ])
    .catch((err: unknown) => console.error("[passkeys] counter update failed:", err));
  // RA1 step-up stamp: ONLY when the credential is eligible NOW (spec: judged
  // at stamp time — a login that crosses the 24 h boundary stamps only if it
  // is eligible at that moment). Goes through markCredentialAuth, the shared
  // writer; a pending passkey creates no payout-eligible freshness.
  if (new Date() >= new Date(passkey.step_up_from)) {
    await markCredentialAuth(passkey.seller_id).catch((err: unknown) =>
      console.error("[passkeys] last_credential_auth_at stamp failed:", err),
    );
  }
  const seller = await pool.query<{
    id: string;
    display_name: string;
    email: string;
    session_epoch: number;
  }>(`SELECT id, display_name, email, session_epoch FROM sellers WHERE id = $1`, [passkey.seller_id]);
  const account = seller.rows[0];
  if (!account) return { status: "invalid" }; // credential row outlived its seller (cannot happen: ON DELETE CASCADE)
  return {
    status: "logged_in",
    seller: {
      id: account.id,
      display_name: account.display_name,
      email: account.email,
      session_epoch: account.session_epoch,
    },
  };
}

// ---------------------------------------------------------------------------
// Registration (POST /api/me/passkeys/options + /verify — session-bound).

/** Builds credential-creation options for the session owner: resident key +
 *  user verification required, existing passkeys excluded (an authenticator
 *  already registered cannot be re-registered over itself). The challenge is
 *  bound to this seller; another session cannot present it. Returns null
 *  when the RP is not configured. */
export async function registerOptionsForSeller(
  seller: { id: string; email: string | null; display_name: string },
): Promise<PublicKeyCredentialCreationOptionsJSON | null> {
  const cfg = webauthnRpConfig();
  if (!cfg) return null;
  const existing = await pool.query<{ credential_id: string; transports: string[] | null }>(
    `SELECT credential_id, transports FROM seller_passkeys WHERE seller_id = $1`,
    [seller.id],
  );
  const challenge = await createWebauthnChallenge("register", seller.id);
  return generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: cfg.rpId,
    // API-key-seeded sellers have no email (THI-760 lineage) — the
    // authenticator still needs a stable account label.
    userName: seller.email ?? `seller-${seller.id}`,
    userDisplayName: seller.display_name,
    userID: new TextEncoder().encode(seller.id),
    excludeCredentials: existing.rows.map((row) => ({
      id: row.credential_id,
      // Stored transports are free-form TEXT[] (authenticators report new
      // values over time); the library's union is the known set.
      transports: (row.transports ?? []) as Array<"ble" | "cable" | "hybrid" | "internal" | "nfc" | "smart-card" | "usb">,
    })),
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
    // Raw bytes (see loginOptions) — emitted challenge equals the stored row.
    challenge: new Uint8Array(challenge),
    attestationType: "none",
    timeout: PASSKEY_CHALLENGE_TTL_S * 1000,
  });
}

export type PasskeyRegisterOutcome =
  | { status: "registered"; passkeyId: string; label: string; stepUpWaitHours: number }
  | { status: "invalid" }
  | { status: "duplicate_credential" };

/** Verifies a registration response and stores the credential. The register
 *  challenge must belong to THE SESSION'S seller (cross-session presentation
 *  is refused by the consumption binding). The INSERT and the security
 *  notice share one transaction (the notice commits or aborts with the
 *  passkey it announces — spec). step_up_from: 24 h ahead when the seller
 *  HAS a connected payout account (mailbox access must not mint payout
 *  authority), insert-time when they do not (new sellers set payouts up
 *  straight away). Adding a passkey NEVER refreshes last_credential_auth_at.
 *  label is trimmed and length-capped (private Settings text; the notice
 *  body quotes it, the subject never carries it). */
export async function registerPasskeyForSeller(
  seller: { id: string; email: string | null; display_name: string },
  body: unknown,
): Promise<PasskeyRegisterOutcome> {
  const cfg = webauthnRpConfig();
  if (!cfg) return { status: "invalid" };
  const challenge = challengeFromResponse(body);
  if (!challenge) return { status: "invalid" };
  // Challenge consumption binds purpose AND the session seller — a register
  // challenge presented from another session finds no row (and even the
  // seller's OWN stale challenge is gone: create superseded it).
  if (!(await consumeWebauthnChallenge(challenge, "register", seller.id))) {
    return { status: "invalid" };
  }
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body as RegistrationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: cfg.origin,
      expectedRPID: cfg.rpId,
      requireUserVerification: true,
    });
  } catch {
    return { status: "invalid" };
  }
  if (!verification.verified || !verification.registrationInfo) return { status: "invalid" };
  const credential = verification.registrationInfo.credential;
  const labelRaw = (body as { label?: unknown }).label;
  const label =
    typeof labelRaw === "string" && labelRaw.trim().length > 0
      ? labelRaw.trim().slice(0, 100)
      : "Passkey";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // step_up_from is fixed at INSERT and never shortened by later events.
    const payout = await client.query<{ stripe_account_id: string | null }>(
      `SELECT stripe_account_id FROM sellers WHERE id = $1`,
      [seller.id],
    );
    const hasPayoutAccount = payout.rows[0]?.stripe_account_id != null;
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO seller_passkeys
         (seller_id, credential_id, public_key, counter, transports, label, step_up_from)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        seller.id,
        credential.id,
        Buffer.from(credential.publicKey),
        credential.counter,
        credential.transports ?? [],
        label,
        hasPayoutAccount
          ? new Date(Date.now() + PASSKEY_STEP_UP_HOURS * 60 * 60 * 1000)
          : new Date(),
      ],
    );
    const passkeyId = inserted.rows[0]!!.id;
    // Security notice in the SAME transaction (reliability over immediacy;
    // dedupe key is per-passkey so a provider-level retry never double-sends).
    await planSecurityEmailRows(client, {
      tos: [seller.email],
      template: "security.passkey_added",
      payload: {
        display_name: seller.display_name,
        label,
        payout_wait_hours: hasPayoutAccount ? PASSKEY_STEP_UP_HOURS : 0,
      },
      identity: `passkey_added:${seller.id}:${passkeyId}`,
      client,
    });
    await client.query("COMMIT");
    return {
      status: "registered",
      passkeyId,
      label,
      stepUpWaitHours: hasPayoutAccount ? PASSKEY_STEP_UP_HOURS : 0,
    };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "23505") {
      // credential_id UNIQUE: the authenticator is already registered (to
      // this or another account). Fixed answer, no oracle.
      await client.query("ROLLBACK").catch(() => undefined);
      return { status: "duplicate_credential" };
    }
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Management: list / delete passkey / remove password (session routes; the
// deletion gates demand fresh credential auth — the routes enforce).

export interface PasskeyListing {
  id: string;
  label: string;
  created_at: Date;
  last_used_at: Date | null;
  /** When this passkey starts counting as fresh credential auth (RA1). Fixed
   *  at insert; a past value means it is already usable for step-up. */
  step_up_from: Date;
}

export async function listPasskeys(sellerId: string): Promise<PasskeyListing[]> {
  const { rows } = await pool.query<PasskeyListing>(
    `SELECT id, label, created_at, last_used_at, step_up_from
       FROM seller_passkeys WHERE seller_id = $1 ORDER BY created_at DESC`,
    [sellerId],
  );
  return rows;
}

export type PasskeyDeleteOutcome =
  | { status: "deleted"; label: string }
  | { status: "not_found" };

/** Deletes one of the seller's passkeys and plans the security notice in the
 *  same transaction. Returns not_found for a foreign/nonexistent id (one
 *  answer, no oracle). */
export async function deletePasskey(
  seller: { id: string; email: string | null; display_name: string },
  passkeyId: string,
): Promise<PasskeyDeleteOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const deleted = await client.query<{ label: string }>(
      `DELETE FROM seller_passkeys WHERE id = $1 AND seller_id = $2 RETURNING label`,
      [passkeyId, seller.id],
    );
    if (!deleted.rows[0]) {
      await client.query("ROLLBACK");
      return { status: "not_found" };
    }
    await planSecurityEmailRows(client, {
      tos: [seller.email],
      template: "security.passkey_removed",
      payload: { display_name: seller.display_name, label: deleted.rows[0].label },
      identity: `passkey_removed:${seller.id}:${passkeyId}`,
      client,
    });
    await client.query("COMMIT");
    return { status: "deleted", label: deleted.rows[0].label };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export type PasswordRemoveOutcome =
  | { status: "removed" }
  | { status: "no_password" }
  | { status: "passkey_required" };

/** Clears the account's password (the passwordless end-state of the spec).
 *  Preconditions ENFORCED BY THE ROUTE: live session + fresh credential auth
 *  + at least one passkey (here: the ≥1 passkey guard and the notice
 *  transaction — a passwordless account must keep a working sign-in).
 *  Sessions are not invalidated: they already belong to this account, and
 *  the passkey + email code remain the sign-in methods. */
export async function removePassword(seller: {
  id: string;
  email: string | null;
  display_name: string;
}): Promise<PasswordRemoveOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const guard = await client.query<{ has_passkey: boolean; has_password: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM seller_passkeys WHERE seller_id = $1) AS has_passkey,
              (password_hash IS NOT NULL) AS has_password
         FROM sellers WHERE id = $1 FOR UPDATE`,
      [seller.id],
    );
    const state = guard.rows[0];
    if (!state) {
      await client.query("ROLLBACK");
      return { status: "no_password" };
    }
    if (!state.has_passkey) {
      await client.query("ROLLBACK");
      return { status: "passkey_required" };
    }
    if (!state.has_password) {
      await client.query("ROLLBACK");
      return { status: "no_password" };
    }
    await client.query(`UPDATE sellers SET password_hash = NULL WHERE id = $1`, [seller.id]);
    await planSecurityEmailRows(client, {
      tos: [seller.email],
      template: "security.password_removed",
      payload: { display_name: seller.display_name },
      identity: `password_removed:${seller.id}`,
      client,
    });
    await client.query("COMMIT");
    return { status: "removed" };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Retention sweep (spec: consumed rows die at use; the 24-hour sweep
// reclaims only rows that expired unconsumed). Bounded, idempotent; boot +
// hourly like the OAuth/login-challenge sweeps. Inert table until
// AUTH_PASSKEYS_ENABLED turns on.

export async function runWebauthnChallengeSweeps(): Promise<void> {
  try {
    await pool.query(
      `DELETE FROM webauthn_challenges WHERE expires_at < now() - interval '24 hours'`,
    );
  } catch (err) {
    console.error("webauthn-challenge sweep failed (ignored):", err);
  }
}

/** Boot + hourly, unref'd (same shape as startLoginChallengeSweepTimer). */
export function startWebauthnChallengeSweepTimer(): void {
  void runWebauthnChallengeSweeps();
  const timer = setInterval(() => {
    void runWebauthnChallengeSweeps();
  }, 60 * 60 * 1000);
  timer.unref();
}
