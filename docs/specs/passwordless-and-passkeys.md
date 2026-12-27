# Spec: log in with an email code or a passkey

- **Status:** Proposed. The Security design review of this spec (2026-12-23) approved the design, decided both open questions (24-hour wait accepted; auto-close required, ask-first rejected), and required revisions R1–R7. This revision folds all of them in, so the spec below is the reviewed contract. CEO sign-off is still required before implementation (protected paths: `db/schema.sql`, `src/auth.ts`, `src/routes.ts`, `src/rate-limit.ts`).
- **Date:** 2026-12-23; revised after the Security review.
- **Touches:** `db/schema.sql`, `src/auth.ts`, `src/routes.ts`, new `src/login-codes.ts` and `src/passkeys.ts`, a new email template, `.env.example`, tests.

## Problem

An account can only be opened with an email and a password. There is no password reset, so a user who forgets the password cannot get back in on their own.

## Goals

1. Log in or sign up with a 6-digit code sent by email. This is also the recovery path.
2. Log in with a passkey, and use it to confirm payout changes.
3. Keep passwords working for accounts that have one, and for self-hosted servers without email.

Out of scope: Google or other social login, SMS, enterprise SSO. The session cookie, `thg_` keys, MCP OAuth and MCP tool signatures do not change.

## Email code

| Step | Route | Behaviour |
|---|---|---|
| Ask | `POST /api/auth/email/start` `{email}` | Always the same 200 body, whether or not the account exists. Sets a short-lived challenge cookie (flags below). |
| Check | `POST /api/auth/email/verify` `{code}` | Account exists: sets the session cookie. No account: returns `signup_required` and marks the challenge as verified. |
| Finish sign-up | `POST /api/auth/email/complete` `{name?, accept_terms}` | Creates the account with its email verified. Needs the verified challenge, within 15 minutes, once. |

Rules:

- The code comes from `crypto.randomInt`, lasts 10 minutes and works once. A new code replaces the previous one for that challenge.
- Store `HMAC-SHA256(server secret, challenge id + code)`. A plain hash of six digits can be reversed by trying every value. The challenge id is part of the MAC input, so a code cannot be replayed against another challenge. The comparison is constant-time (`crypto.timingSafeEqual`, same pattern as in `src/auth.ts`). The MAC key is the existing server secret; rotating it invalidates live challenges, which is acceptable at a 10-minute TTL.
- The code only works with the challenge cookie of the browser that asked for it, so a third party cannot use up the owner's attempts. Cookie flags, explicit: `httpOnly`, `Secure`, `SameSite=Lax` (same posture as the session cookie), short `Max-Age`, narrow `Path`.
- Five wrong attempts end the challenge. The attempt counter is updated atomically in the database, before the comparison.
- The wrong-code answer on `/verify` is byte-identical whether or not the email has an account. Enumeration is only reachable after a correct code — which proves mailbox ownership and is therefore no leak.
- Sending limits, persisted in the database: one per minute and five per hour for each email, plus the existing limit per IP. Limits answer the same way for known and unknown emails.
- Send directly through `sendMail`, not the outbox: the outbox stores its payload and waits for a sweep. Do the account lookup and the send after answering, so timing does not reveal whether an account exists. (Security notices go the other way — see Passkeys.)
- Never put the code in the email subject. `DryRunMailer` logs subjects.
- Suppressed addresses (`email_bounced_at`) get no email and the same answer.
- `screenDisplayName` applies to the final name, including one derived from the email.
- New accounts have no API key until the user creates one in Settings. `api_key_hash` is already nullable.

### Accounts whose email was never verified

Sign-up does not require a verified email today, so an unverified account may have been opened by someone who does not own the address. The first successful code on such an account proves ownership, and the earlier access closes **automatically** — decided in the Security review; asking first was rejected, because the question is only reachable after a correct code, so it could never protect a squatter and would only slow the legitimate owner. The closure is announced afterwards, by the notice below.

**One transaction.** All of the following run in a single database transaction; a failure of any step aborts the login and leaves the account fully untouched and unlogged-in:

1. Set `email_verified_at`.
2. Clear `password_hash` and the email-verification token.
3. Bump `session_epoch`.
4. Clear `api_key_hash`.
5. Revoke OAuth grants and tokens.
6. Delete stored LLM credentials.
7. Set the payout takeover block (below).
8. Plan the security notice into `email_outbox` in the same transaction (the `planSecurityEmailRows` pattern with a dedupe key, as `changeAccountEmail` does).

The new session cookie is minted **after commit**, against the bumped epoch — never inside the transaction. A half-closed account (new session live, old password still valid) is the worst possible state, and the ordering makes it impossible.

**Closure scope.** The general rule: the transaction closes **all long-lived account-bound credentials**. Enumerated at implementation time: sessions (`session_epoch`), `api_key_hash`, stored LLM credentials (`llm_credentials`), OAuth grants and tokens, and the email-verification token. Implementation must verify that no other stored-credential table exists at that time; a new one joins this list before merge, so silent misses cannot happen when new credential types land later.

**Payout block.** The takeover sets a dedicated flag, `payout_takeover_block`, on `sellers`. `POST /api/payouts/account-session` reads the flag alongside `hasFreshCredentialAuth` and refuses while it is set — the same style as the existing fraud-flag re-reads at decision time. Unblock: the owner reconfirms the payout account with fresh credential auth, or disconnects and reconnects it; either clears the flag. If the payout account has a pending balance at takeover, the block holds until reviewed: it is flagged to ops/fraud as a follow-up and never auto-cleared.

**The notice.** Delivered to the address just verified. It states concretely: what was closed (password, sessions, API key, linked assistants and their LLM credentials, OAuth connections), why (a first verified login), that payouts are blocked pending reconfirm, and what to re-link. It also announces that the password was cleared rather than kept-and-rotated: the old password may have been the squatter's, and the owner sets a new one only if they want one.

Accounts that are already verified are not affected.

`changeAccountEmail` keeps `email_verified_at` when the address changes. No route calls it today. Before one does, it must verify the new address first, because the email now opens the account.

## Passkeys

Use `@simplewebauthn/server` for the protocol (new dependency).

| Route | Auth |
|---|---|
| `POST /api/auth/passkey/options`, `/verify` | None. Discoverable credentials, no email needed. |
| `POST /api/me/passkeys/options`, `/verify` | Session. Adds a passkey. 409 when that passkey is already registered. |
| `GET /api/me/passkeys`, `DELETE /api/me/passkeys/:id` | Session. Delete needs fresh credential auth. |
| `DELETE /api/me/password` | Session, fresh credential auth and at least one passkey. |

Rules:

- `WEBAUTHN_RP_ID` and `WEBAUTHN_ORIGIN` default to the host and origin of `PUBLIC_BASE_URL`. Never take them from request headers. The RP ID is permanent: changing it invalidates every passkey. Validated **at boot**: the server checks that the RP ID is a registrable suffix of the origin and fails startup on misconfiguration, instead of failing requests one by one later.
- User verification and a resident key are required.
- Challenges are random, stored server side, last five minutes and work once. They are looked up by challenge value and **deleted on use**. A register challenge is validated against the session's `seller_id`.
- A signature counter that goes backwards is rejected and logged. A counter that stays at zero is normal for synced passkeys.
- Adding or removing a passkey, or removing the password, sends a security notice by email. Notices go through same-transaction outbox planning with a dedupe key — reliability over immediacy, and the notice commits or aborts with the change it describes. Codes keep going direct `sendMail`, never the outbox.
- All new state-changing routes sit behind the same CSRF posture as the existing POSTs (SameSite=Lax session cookie plus explicit body semantics).

## Confirming payout changes

Payout changes need fresh credential auth (`last_credential_auth_at`, 15 minutes by default).

- A password or an eligible passkey refreshes it. **An email code never does.**
- **Enforcement: a passkey authentication writes `last_credential_auth_at` only when the credential is eligible — `now() >= step_up_from` of the passkey used.** A login with a pending passkey creates no payout-eligible freshness at any point inside the 24-hour window. Eligibility is judged at stamp time, so a login that crosses the 24-hour boundary stamps only if it is eligible at that moment. The payout gate itself stays unchanged: `hasFreshCredentialAuth` keeps reading only `last_credential_auth_at`.
- `step_up_from` is **fixed at insert time and is never shortened by later events**, including a later password fresh-auth. Nothing retroactively clears it.
- The invariant comment in `src/auth.ts` ("authenticatePassword is the ONLY writer" of `last_credential_auth_at`) is amended in the same change: **password and eligible passkey may write it; email-code verification never does.**
- Adding a passkey does not refresh it. Otherwise, someone with access to the mailbox could log in with a code, add a passkey and use it to change the bank account. So a passkey added without fresh credential auth can log in at once, but cannot confirm payout changes for 24 hours. The security notice says so.
- An account with no connected payout account skips that wait, so new sellers can set up payouts straight away. Accepted in the Security review: a first connection needs the attacker's own KYC-verified payout account, and the fraud-flag machinery re-checks at decision time.

## Passwords: set and change

No password set/change route exists on the public API today (`hashPassword` is only called at signup). Recovery being the point of this spec, a "set password" route is the obvious follow-up, so its gate is fixed in advance:

- Any future password set/change route requires fresh credential auth.
- A password set **without** fresh credential auth inherits the same 24-hour step-up delay, through the same `step_up_from` mechanism: fixed at set time, never shortened. The invariant this preserves: credentials created without a fresh proof are payout-inert for 24 hours.
- A password change **with** the old password is fresh auth and needs no delay.

## Data model

Additive only. `password_hash` is already nullable.

```sql
ALTER TABLE sellers
  ADD COLUMN IF NOT EXISTS payout_takeover_block BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS login_challenges (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  secret_hash  TEXT NOT NULL,          -- sha256 of the challenge cookie value
  email        TEXT NOT NULL,          -- lower-cased
  code_hash    TEXT NOT NULL,          -- HMAC, see above
  attempts     INT NOT NULL DEFAULT 0,
  expires_at   TIMESTAMPTZ NOT NULL,
  verified_at  TIMESTAMPTZ,
  consumed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_challenges_email_idx ON login_challenges (email, created_at DESC);

CREATE TABLE IF NOT EXISTS seller_passkeys (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id       UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  credential_id   TEXT UNIQUE NOT NULL,
  public_key      BYTEA NOT NULL,
  counter         BIGINT NOT NULL DEFAULT 0,
  transports      TEXT[] NOT NULL DEFAULT '{}',
  label           TEXT NOT NULL,
  step_up_from    TIMESTAMPTZ NOT NULL,  -- when it may confirm payout changes; fixed at insert
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS seller_passkeys_seller_idx ON seller_passkeys (seller_id);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  challenge   TEXT NOT NULL,
  purpose     TEXT NOT NULL CHECK (purpose IN ('login','register')),
  seller_id   UUID REFERENCES sellers(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL
);
```

Challenge retention: consumed and verified challenge rows (both kinds) are **deleted immediately at use**; the 24-hour sweep applies only to rows that expired unconsumed, because those hold email addresses of people without an account.

## Rollout

`AUTH_EMAIL_CODE_ENABLED` and `AUTH_PASSKEYS_ENABLED` are off by default. In production, email codes also stay off while the mailer is in dry-run mode. `GET /api/auth/methods` tells the web which options to show.

1. Schema and email code routes, flag off.
2. Web screens for the code. Check real delivery to Gmail, Outlook and iCloud, then turn the flag on.
3. Passkey routes, flag off.
4. Web screens for passkeys and Settings, then turn the flag on.

Rollback is turning the flag off. A user who signed up without a password then has no way in, so once accounts like that exist, email codes must be fixed forward and not turned off for long.

## Tests

- Same answer for known, unknown and suppressed emails, and for limited requests.
- Wrong-code response byte-identical for known, unknown and suppressed emails; the HMAC comparison is constant-time.
- Expired, reused and wrong codes, the fifth attempt, two parallel attempts, and a code sent without its cookie.
- A challenge cookie without a matching secret is rejected; the cookie flags (`httpOnly`, `Secure`, `SameSite=Lax`, short `Max-Age`, narrow `Path`) are asserted.
- First code on an unverified account closes every earlier credential. A verified account keeps them.
- Concurrent first-code logins on an unverified account serialize and the closure runs exactly once, with the session minted post-commit.
- A forced failure mid-closure leaves the account fully untouched and unlogged-in.
- Payout session refused while the takeover block is set; allowed after reconfirm.
- A code login does not unlock `/api/payouts/account-session`. A password and an eligible passkey do. A login with a pending passkey does not create payout-eligible freshness at any point inside the 24-hour window; it does after the window.
- No password set/change route exists; the day one ships, its gate test (fresh credential auth, or the 24-hour delay without it) is predefined.
- Passkey: wrong origin, wrong RP ID, reused challenge, missing user verification, another account's credential, and a register challenge presented from another session.
- The code never appears in logs or in `email_outbox`; closure notices are planned into `email_outbox` in the same transaction as the closure, with the dedupe key present.

## Named follow-up

- Per-email cross-challenge failure ceiling: a temporary code-login lockout after N wrong attempts across all challenges for one email within an hour — defense in depth against distributed or IP-rotating guessing. Not in the first cut; the per-email send cap already bounds single-source abuse.
