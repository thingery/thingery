// Email-code sign-in (THI-5295, spec docs/specs/passwordless-and-passkeys.md).
// The reviewed Security contract this module implements, in one place:
//
// • A 6-digit code from crypto.randomInt, 10-minute TTL, works once. Stored
//   ONLY as HMAC-SHA256(SESSION_SECRET, "login_code:" + challenge id + code)
//   — a plain hash of six digits is reversible by trying every value; the
//   challenge id in the MAC input stops a code replaying against another
//   challenge. Comparison is constant-time (timingSafeEqual, the
//   verifyPassword posture in src/auth.ts). Rotating SESSION_SECRET
//   invalidates live challenges — acceptable at a 10-minute TTL.
// • The code only works with the challenge cookie of the browser that asked
//   (secret_hash = sha256 of the cookie value). A third party cannot burn the
//   owner's attempts without the cookie.
// • Five wrong attempts end the challenge; the attempt counter increments
//   atomically in the database BEFORE the comparison (concurrent guesses
//   cannot slip past the cap).
// • Anti-enumeration: start answers the same 200 whether or not the account
//   exists; the wrong-code answer on verify is byte-identical for known,
//   unknown and bounce-suppressed emails. Enumeration becomes possible only
//   AFTER a correct code — which proves mailbox ownership and is therefore
//   no leak. The account lookup and the send happen after the response
//   (sendMail direct — never the outbox; outbox rows would hold the code
//   path's payload and wait for a sweep).
// • Send caps, persisted in this table: one per minute and five per hour per
//   email, plus the route's per-IP limiter. Limits answer identically for
//   known and unknown addresses (both create rows).
// • First successful code on an UNVERIFIED account closes the account's
//   earlier credentials in ONE transaction (verified_at was never set, so
//   anyone could have opened the account): password, email-verification and
//   password-reset tokens, API key, every session (epoch bump), OAuth grants
//   and tokens, stored LLM credentials (BYO keys and linked assistants —
//   llm_credentials holds both) — then the session cookie is minted AFTER
//   commit against the bumped epoch, so a half-closed account (new session
//   live, old password still valid) is impossible by ordering. The takeover
//   blocks payout-account changes (sellers.payout_takeover_block) until the
//   owner reconfirms with fresh credential auth. The notice is planned into
//   email_outbox inside the same transaction (commit or abort with the
//   closure). Accounts already verified are unaffected.
// • AUTH_EMAIL_CODE_ENABLED ships OFF. In production the code path is
//   additionally OFF while the mailer is dry-run: codes nobody received are
//   a self-lockout machine. GET /api/auth/methods reports the resulting
//   state to the web.
//
// THI-2294 RA1 invariant note: email-code verification NEVER writes
// sellers.last_credential_auth_at. A code proves mailbox control, not
// credential knowledge; payout freshness stays password-only until passkeys
// land with their eligible-credential rule (PR 3 of the same spec).

import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "./db.js";
import { SESSION_SECRET } from "./auth.js";
import { mailerKind, sendMail } from "./mailer.js";
import { planSecurityEmailRows } from "./notify/seller-security.js";
import { renderLoginCodeEmail, renderSecurityLoginTakeover } from "./notify/templates.js";
import { planOperatorAlert } from "./notify/operator.js";
import { getStripe } from "./stripe.js";

// ---------------------------------------------------------------------------
// Flag (oauthDisabled posture: read per call so tests can toggle without
// restart tooling; production toggles restart via deploy).

/** Raw flag: AUTH_EMAIL_CODE_ENABLED=1|true. Off by default in every PR. */
export function emailCodeFlagOn(): boolean {
  const flag = (process.env.AUTH_EMAIL_CODE_ENABLED ?? "").trim();
  return flag === "1" || flag === "true";
}

/** Effective enablement: the flag, and in production a real mailer — a
 *  dry-run mailer never delivers, so a live code path on top of it would
 *  lock real users out of accounts it creates. Dev/test (NODE_ENV unset)
 *  may run on the dry-run mailer. Test mocks that replace the mailer module
 *  without mailerKind fall back to flag-only (dev/test posture). */
export function emailCodeEnabled(): boolean {
  if (!emailCodeFlagOn()) return false;
  if (
    process.env.NODE_ENV === "production" &&
    typeof mailerKind === "function" &&
    mailerKind() === "dry_run"
  ) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Constants (spec table + rules).

/** Code validity window. */
export const LOGIN_CODE_TTL_S = 600;
/** The challenge cookie lives exactly as long as any reachable state: the
 *  10-minute code window, or the 15-minute complete-signup window after a
 *  verify on an unknown address. Short Max-Age, narrow Path (only the three
 *  /api/auth/email routes ever see it). */
export const LOGIN_CHALLENGE_COOKIE_TTL_S = 900;
export const LOGIN_CHALLENGE_COOKIE = "thingery_login_challenge";
/** Five wrong attempts end the challenge (spec). */
export const LOGIN_CODE_MAX_ATTEMPTS = 5;
/** How long a verified (signup-pending) challenge stays usable. */
export const LOGIN_COMPLETE_WINDOW_MINUTES = 15;
/** Persisted per-email send caps (spec): 1/minute, 5/hour. */
export const LOGIN_SEND_LIMIT_PER_MINUTE = 1;
export const LOGIN_SEND_LIMIT_PER_HOUR = 5;

/** Canonical sellers.id shape (boundary gate on the cookie's id segment —
 *  same posture as the session cookie's sellerId gate in src/auth.ts: a
 *  non-UUID segment must never reach the UUID-typed SELECT). */
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const SECRET_RE = /^[A-Za-z0-9_-]{32,86}$/;

/** sha256 hex of the challenge-cookie value — the at-rest form in
 *  login_challenges.secret_hash (same reasoning as apiKeyHash: a fast
 *  unsalted hash is fine for a 192-bit random token). */
function challengeSecretHash(secret: string): string {
  return crypto.createHash("sha256").update(secret, "utf8").digest("hex");
}

/** Constant-time byte comparison (verifyPassword posture). */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** HMAC-SHA256 over the domain-separated challenge id + code. The prefix
 *  keeps this purpose distinct from the session MAC sharing SESSION_SECRET
 *  (spec THI-11 §2.5(5) domain-separation rule). */
function loginCodeMac(challengeId: string, code: string): string {
  return crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(`login_code:${challengeId}:${code}`)
    .digest("base64url");
}

// ---------------------------------------------------------------------------
// Start: create a challenge row + cookie value, caps checked first.

export type StartOutcome =
  | { status: "started"; challengeId: string; secret: string; code: string; expiresAt: Date }
  | { status: "rate_limited" };

/** Creates a login challenge for `email` (lower-cased by the route). The
 *  caller answers the request FIRST (uniform body) and sends the mail after
 *  — the send step does its own account lookup so response timing carries
 *  no existence signal (spec: send directly through sendMail, after
 *  answering). */
export async function startLoginChallenge(email: string, nowMs = Date.now()): Promise<StartOutcome> {
  // Persisted send caps (spec): counted over created rows, so a restart can
  // never reset the clock and both outcomes create the same rows — the limit
  // answer is identical for known and unknown emails.
  const counts = await pool.query<{ recent_1m: string; recent_1h: string }>(
    `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 minute') AS recent_1m,
            count(*) FILTER (WHERE created_at > now() - interval '1 hour')   AS recent_1h
       FROM login_challenges
      WHERE email = $1 AND created_at > now() - interval '1 hour'`,
    [email],
  );
  const row = counts.rows[0];
  if (
    Number(row?.recent_1m ?? 0) >= LOGIN_SEND_LIMIT_PER_MINUTE ||
    Number(row?.recent_1h ?? 0) >= LOGIN_SEND_LIMIT_PER_HOUR
  ) {
    return { status: "rate_limited" };
  }
  // A new code replaces the previous one for this email: supersede every
  // live unconsumed challenge (they become unreachable rows the sweep
  // reclaims — their codes can no longer be presented, because the only
  // cookie that matched was overwritten).
  await pool.query(
    `UPDATE login_challenges SET consumed_at = now()
      WHERE email = $1 AND consumed_at IS NULL AND verified_at IS NULL`,
    [email],
  );
  const challengeId = crypto.randomUUID();
  const secret = crypto.randomBytes(24).toString("base64url");
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const expiresAt = new Date(nowMs + LOGIN_CODE_TTL_S * 1000);
  await pool.query(
    `INSERT INTO login_challenges (id, secret_hash, email, code_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [challengeId, challengeSecretHash(secret), email, loginCodeMac(challengeId, code), expiresAt],
  );
  return { status: "started", challengeId, secret, code, expiresAt };
}

/** Sends the code email for a started challenge — called AFTER the response
 *  is on the wire (fire-and-forget from the route). The account lookup
 *  happens HERE, off the response path: bounce-suppressed addresses get no
 *  email, unknown addresses nothing, and neither outcome can be observed
 *  from the response. The code NEVER enters the subject (DryRunMailer logs
 *  subjects) and never enters email_outbox (direct sendMail). */
export async function sendLoginCodeEmail(email: string, code: string, challengeId: string): Promise<void> {
  const { rows } = await pool.query<{ email_bounced_at: Date | null }>(
    `SELECT email_bounced_at FROM sellers WHERE email = $1`,
    [email],
  );
  if (rows[0] && rows[0].email_bounced_at) return; // suppressed: no email
  // Known and unknown addresses both send — an unknown address receiving a
  // code is the passwordless signup flow (ownership proven at /verify). The
  // lookup + send run off the response path, so timing leaks nothing.
  const rendered = renderLoginCodeEmail({ code, ttlMinutes: Math.round(LOGIN_CODE_TTL_S / 60) });
  // The idempotency key is deterministic per code: the same HMAC the row
  // stores (unreversible without the challenge id + server secret, so the
  // key carries no code material). A provider-level retry of THIS send
  // dedupes; a deliberate new code is a new challenge and a new key.
  await sendMail({
    to: email,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    idempotencyKey: `login-code:${loginCodeMac(challengeId, code)}`,
  });
}

// ---------------------------------------------------------------------------
// Verify: consume the code.

export interface LoginSeller {
  id: string;
  display_name: string;
  email: string;
  /** The seller's live epoch — sessions are minted against it (THI-115 §3).
   *  After a takeover closure this is the BUMPED epoch: the route mints
   *  post-commit, so the new session is the only valid one. */
  session_epoch: number;
}

export type VerifyOutcome =
  | { status: "logged_in"; seller: LoginSeller }
  | { status: "signup_required" }
  | { status: "invalid" };

/** Structural gate on the presented challenge cookie parts BEFORE any
 *  database access (boundary format-gating — a malformed cookie is a cheap
 *  uniform rejection, never a 500). */
export function parseChallengeCookie(cookieValue: string | undefined): { id: string; secret: string } | null {
  if (!cookieValue) return null;
  const dot = cookieValue.indexOf(".");
  if (dot <= 0) return null;
  const id = cookieValue.slice(0, dot);
  const secret = cookieValue.slice(dot + 1);
  if (!UUID_RE.test(id) || !SECRET_RE.test(secret)) return null;
  return { id, secret };
}

/** Verifies a presented code against the challenge cookie (THI-5295). The
 *  attempt counter increments atomically BEFORE the comparison; five wrong
 *  attempts delete the challenge. On success the challenge row is deleted
 *  immediately (consumed at use — spec retention rule); for an unknown
 *  address the row survives as `verified_at` for the complete-signup window
 *  instead. Uniform `invalid` covers: malformed/absent cookie, unknown
 *  challenge, expired, consumed, superseded, attempt-cap exhausted, and
 *  wrong code — byte-identical whether or not the email has an account. */
export async function verifyLoginCode(
  challengeId: string,
  secret: string,
  code: string,
): Promise<VerifyOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One atomic claim: only a live, unconsumed, unverified, unexpired row
    // with the matching secret proceeds, and the attempt increment lands
    // before any comparison (concurrent wrong guesses all count).
    const claimed = await client.query<{
      secret_hash: string;
      code_hash: string;
      email: string;
      attempts: number;
    }>(
      `UPDATE login_challenges
          SET attempts = attempts + 1
        WHERE id = $1
          AND expires_at > now()
          AND consumed_at IS NULL
          AND verified_at IS NULL
        RETURNING secret_hash, code_hash, email, attempts`,
      [challengeId],
    );
    const row = claimed.rows[0];
    // Wrong-answer paths COMMIT (not rollback): the attempt increment and the
    // attempt-cap deletion must PERSIST — rolling back would make every
    // wrong guess look like the first and the cap would never end anything.
    // Only the no-row path (nothing written) rolls back.
    const fail = async (wrote: boolean): Promise<VerifyOutcome> => {
      await client.query(wrote ? "COMMIT" : "ROLLBACK");
      return { status: "invalid" };
    };
    if (!row) return await fail(false);
    if (!safeEqual(row.secret_hash, challengeSecretHash(secret))) {
      // Cookie/row mismatch counts as a wrong attempt (row already
      // incremented) — the challenge dies after five of these too.
      await maybeEndChallenge(client, challengeId, row.attempts);
      return await fail(true);
    }
    if (!safeEqual(row.code_hash, loginCodeMac(challengeId, code.trim()))) {
      await maybeEndChallenge(client, challengeId, row.attempts);
      return await fail(true);
    }
    // Correct code within the attempt cap. Account lookup INSIDE the same
    // transaction, row-locked, so concurrent verifies serialize and the
    // takeover closure runs exactly once (spec test plan).
    const account = await client.query<{
      id: string;
      display_name: string;
      email: string;
      session_epoch: number;
      email_verified_at: Date | null;
      stripe_account_id: string | null;
    }>(
      `SELECT id, display_name, email, session_epoch, email_verified_at, stripe_account_id
         FROM sellers WHERE email = $1 FOR UPDATE`,
      [row.email],
    );
    const seller = account.rows[0];
    if (!seller) {
      // No account: the proven address moves to the verified state for the
      // complete-signup window. The response is the SAME "invalid" shape a
      // wrong code gets only for EXISTING accounts — signup_required is
      // reachable only after a correct code, i.e. only after mailbox
      // ownership is proven (spec anti-enumeration rule).
      await client.query(
        `UPDATE login_challenges SET verified_at = now(), attempts = 0 WHERE id = $1`,
        [challengeId],
      );
      await client.query("COMMIT");
      return { status: "signup_required" };
    }
    if (seller.email_verified_at) {
      // Verified account: plain login, challenge consumed at use (deleted).
      await client.query("DELETE FROM login_challenges WHERE id = $1", [challengeId]);
      await client.query("COMMIT");
      return {
        status: "logged_in",
        seller: {
          id: seller.id,
          display_name: seller.display_name,
          email: seller.email,
          session_epoch: seller.session_epoch,
        },
      };
    }
    // Unverified account: the first proven login closes every earlier
    // credential (see module header). The guarded UPDATE is the authority:
    // 0 rows means a concurrent verify already closed it — this caller
    // proceeds as a plain login against the closed account.
    const closed = await client.query<{ session_epoch: number }>(
      `UPDATE sellers
          SET email_verified_at = now(),
              password_hash = NULL,
              email_verification_token_hash = NULL,
              email_verification_expires_at = NULL,
              password_reset_token_hash = NULL,
              password_reset_expires_at = NULL,
              session_epoch = session_epoch + 1,
              api_key_hash = NULL,
              api_key_prefix = NULL,
              api_key_created_at = NULL,
              api_key_last_used_at = NULL,
              payout_takeover_block = (stripe_account_id IS NOT NULL)
        WHERE id = $1 AND email_verified_at IS NULL
        RETURNING session_epoch`,
      [seller.id],
    );
    if (closed.rows[0]) {
      // Closure scope (spec): every long-lived account-bound credential.
      // Sessions die via the epoch bump above. Enumerated stored-credential
      // tables as of this change: oauth_grants/oauth_tokens, llm_credentials
      // (BYO keys AND chatgpt_oauth linked assistants). A future credential
      // table joins this list in the same change that creates it.
      await client.query(
        `UPDATE oauth_tokens SET revoked_at = now()
          WHERE grant_id IN (SELECT id FROM oauth_grants WHERE seller_id = $1 AND revoked_at IS NULL)
            AND revoked_at IS NULL`,
        [seller.id],
      );
      await client.query(
        `UPDATE oauth_grants SET revoked_at = now() WHERE seller_id = $1 AND revoked_at IS NULL`,
        [seller.id],
      );
      await client.query(`DELETE FROM llm_credentials WHERE seller_id = $1`, [seller.id]);
      // The notice commits or aborts WITH the closure (planSecurityEmailRows
      // rides this transaction; dedupe key = once per seller, ever).
      await planSecurityEmailRows(client, {
        tos: [seller.email],
        template: "security.login_takeover",
        payload: { display_name: seller.display_name },
        identity: `login_takeover:${seller.id}`,
        client,
      });
    }
    await client.query("DELETE FROM login_challenges WHERE id = $1", [challengeId]);
    await client.query("COMMIT");
    if (closed.rows[0]) {
      // Ops follow-up AFTER commit (fire-and-forget): when the takeover
      // left a payout account connected, ops gets one review alert if that
      // account holds pending funds — the block holds until a human-prompted
      // reconfirm either way (spec "Payout block").
      void flagPendingBalanceReview(seller.id).catch((err: unknown) => {
        console.error("login-codes: pending-balance review check failed (ignored):", err);
      });
    }
    return {
      status: "logged_in",
      seller: {
        id: seller.id,
        display_name: seller.display_name,
        email: seller.email,
        // Post-closure epoch: any cookie signed at the pre-closure epoch is
        // already dead; the route mints AFTER this returns (post-commit).
        session_epoch: closed.rows[0]?.session_epoch ?? seller.session_epoch,
      },
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Attempt-cap enforcement, shared by both wrong-answer paths: reaching the
 *  cap deletes the challenge (spec: five wrong attempts END it). */
async function maybeEndChallenge(client: PoolClient, challengeId: string, attempts: number): Promise<void> {
  if (attempts >= LOGIN_CODE_MAX_ATTEMPTS) {
    await client.query("DELETE FROM login_challenges WHERE id = $1", [challengeId]);
  }
}

/** Post-commit Stripe pending-balance read for the ops follow-up alert.
 *  Best-effort: a failure logs and moves on — the takeover block itself is
 *  already committed and holds regardless. */
async function flagPendingBalanceReview(sellerId: string): Promise<void> {
  const stripe = getStripe();
  if (!stripe) return;
  const { rows } = await pool.query<{ stripe_account_id: string | null }>(
    `SELECT stripe_account_id FROM sellers WHERE id = $1 AND stripe_account_id IS NOT NULL`,
    [sellerId],
  );
  const accountId = rows[0]?.stripe_account_id;
  if (!accountId) return;
  const balance = await stripe.balance.retrieve({}, { stripeAccount: accountId });
  const pending = balance.pending.reduce((sum, entry) => sum + entry.amount, 0);
  if (pending <= 0) return;
  await planOperatorAlert({
    kind: "payout_takeover_review",
    ref: `payout_takeover_review:${accountId}`,
    subject: "Payout review after account takeover — Thingery",
    payload: {
      title: "Payout review after account takeover",
      lines: [
        `Seller: ${sellerId}`,
        `Stripe account: ${accountId}`,
        `Pending amount at takeover: ${pending} (minor units, all currencies summed)`,
        "The payout takeover block holds until reconfirm; pending funds need a manual review before release.",
      ],
    },
  });
}

// ---------------------------------------------------------------------------
// Complete: finish sign-up for a verified (account-less) challenge.

export type CompleteOutcome =
  | { status: "created"; seller: LoginSeller }
  | { status: "invalid" } // no verified challenge, window passed, or already consumed
  | { status: "email_taken" }; // an account for the address appeared mid-flow

/** Consumes a VERIFIED challenge (once, within the 15-minute window) and
 *  creates the account: email pre-verified (the code proved mailbox
 *  ownership), NO password, NO API key (api_key_hash is nullable; the key
 *  is created in Settings when wanted — THI-114 contract holds, there is
 *  simply no key yet). Display name falls back to the email local-part and
 *  is screened by the route BEFORE this consumes the challenge. */
export async function completeLoginSignup(
  challengeId: string,
  secret: string,
  displayName: string,
): Promise<CompleteOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const claimed = await client.query<{ secret_hash: string; email: string }>(
      `SELECT secret_hash, email FROM login_challenges
        WHERE id = $1 AND verified_at IS NOT NULL
          AND verified_at > now() - ($2 || ' minutes')::interval
          AND consumed_at IS NULL
        FOR UPDATE`,
      [challengeId, String(LOGIN_COMPLETE_WINDOW_MINUTES)],
    );
    const row = claimed.rows[0];
    const fail = async (): Promise<CompleteOutcome> => {
      await client.query("ROLLBACK");
      return { status: "invalid" };
    };
    if (!row) return await fail();
    if (!safeEqual(row.secret_hash, challengeSecretHash(secret))) return await fail();
    const consumed = await client.query<{ id: string }>(
      `UPDATE login_challenges SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id`,
      [challengeId],
    );
    if (!consumed.rows[0]) return await fail();
    try {
      const inserted = await client.query<{
        id: string;
        display_name: string;
        email: string;
        session_epoch: number;
      }>(
        `INSERT INTO sellers (display_name, email, email_verified_at)
         VALUES ($1, $2, now())
         RETURNING id, display_name, email, session_epoch`,
        [displayName, row.email],
      );
      await client.query("COMMIT");
      const seller = inserted.rows[0];
      return {
        status: "created",
        seller: {
          id: seller.id,
          display_name: seller.display_name,
          email: seller.email,
          session_epoch: seller.session_epoch,
        },
      };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "23505") {
        // An account for this address appeared between start and complete
        // (password signup won the race). Never log the code-holder in:
        // the account now belongs to a password they do not have.
        await client.query("ROLLBACK");
        return { status: "email_taken" };
      }
      throw err;
    }
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Retention sweep (spec: consumed/verified rows die at use; the 24-hour
// sweep reclaims only rows that expired unconsumed — those hold email
// addresses of people WITHOUT an account — plus long-dead backstop rows).

/** Bounded, idempotent; boot + hourly like the OAuth retention sweeps. */
export async function runLoginChallengeSweeps(): Promise<void> {
  try {
    await pool.query(
      `DELETE FROM login_challenges
        WHERE expires_at < now() - interval '24 hours'
           OR verified_at < now() - interval '24 hours'
           OR consumed_at < now() - interval '24 hours'`,
    );
  } catch (err) {
    console.error("login-challenge sweep failed (ignored):", err);
  }
}

/** Boot + hourly, unref'd (same shape as startOauthSweepTimer). */
export function startLoginChallengeSweepTimer(): void {
  void runLoginChallengeSweeps();
  const timer = setInterval(() => {
    void runLoginChallengeSweeps();
  }, 60 * 60 * 1000);
  timer.unref();
}
