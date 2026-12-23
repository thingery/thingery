# Spec: log in with an email code or a passkey

- **Status:** Proposed. Needs Security review and CEO sign-off before implementation (protected paths: `db/schema.sql`, `src/auth.ts`, `src/routes.ts`, `src/rate-limit.ts`).
- **Date:** 2026-12-23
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
| Ask | `POST /api/auth/email/start` `{email}` | Always the same 200 body, whether or not the account exists. Sets a short-lived httpOnly challenge cookie. |
| Check | `POST /api/auth/email/verify` `{code}` | Account exists: sets the session cookie. No account: returns `signup_required` and marks the challenge as verified. |
| Finish sign-up | `POST /api/auth/email/complete` `{name?, accept_terms}` | Creates the account with its email verified. Needs the verified challenge, within 15 minutes, once. |

Rules:

- The code comes from `crypto.randomInt`, lasts 10 minutes and works once. A new code replaces the previous one for that challenge.
- Store `HMAC-SHA256(server secret, challenge id + code)`. A plain hash of six digits can be reversed by trying every value.
- The code only works with the challenge cookie of the browser that asked for it, so a third party cannot use up the owner's attempts.
- Five wrong attempts end the challenge. The attempt counter is updated atomically in the database, before the comparison.
- Sending limits, persisted in the database: one per minute and five per hour for each email, plus the existing limit per IP. Limits answer the same way for known and unknown emails.
- Send directly through `sendMail`, not the outbox: the outbox stores its payload and waits for a sweep. Do the account lookup and the send after answering, so timing does not reveal whether an account exists.
- Never put the code in the email subject. `DryRunMailer` logs subjects.
- Suppressed addresses (`email_bounced_at`) get no email and the same answer.
- `screenDisplayName` applies to the final name, including one derived from the email.
- New accounts have no API key until the user creates one in Settings. `api_key_hash` is already nullable.

### Accounts whose email was never verified

Sign-up does not require a verified email today, so an unverified account may have been opened by someone who does not own the address. The first successful code on such an account proves ownership. In one transaction:

1. Set `email_verified_at`, clear the verification token and clear `password_hash`.
2. Bump `session_epoch`, clear the API key, and revoke OAuth grants and tokens.
3. Delete stored LLM credentials.
4. If a payout account is connected, block payouts until the owner confirms or replaces it.

The user is told that older access was closed and that connected assistants must be linked again. A legitimate owner pays this cost once. Accounts that are already verified are not affected.

`changeAccountEmail` keeps `email_verified_at` when the address changes. No route calls it today. Before one does, it must verify the new address first, because the email now opens the account.

## Passkeys

Use `@simplewebauthn/server` for the protocol (new dependency).

| Route | Auth |
|---|---|
| `POST /api/auth/passkey/options`, `/verify` | None. Discoverable credentials, no email needed. |
| `POST /api/me/passkeys/options`, `/verify` | Session. Adds a passkey. |
| `GET /api/me/passkeys`, `DELETE /api/me/passkeys/:id` | Session. Delete needs fresh credential auth. |
| `DELETE /api/me/password` | Session, fresh credential auth and at least one passkey. |

Rules:

- `WEBAUTHN_RP_ID` and `WEBAUTHN_ORIGIN` default to the host and origin of `PUBLIC_BASE_URL`. Never take them from request headers. The RP ID is permanent: changing it invalidates every passkey.
- User verification and a resident key are required.
- Challenges are random, stored server side, last five minutes and work once.
- A signature counter that goes backwards is rejected and logged. A counter that stays at zero is normal for synced passkeys.
- Adding or removing a passkey, or removing the password, sends a security notice by email.

## Confirming payout changes

Payout changes need fresh credential auth (`last_credential_auth_at`, 15 minutes by default).

- A password or a passkey refreshes it. **An email code never does.**
- Adding a passkey does not refresh it.
- Otherwise, someone with access to the mailbox could log in with a code, add a passkey and use it to change the bank account. So a passkey added without fresh credential auth can log in at once, but cannot confirm payout changes for 24 hours. The security notice says so.
- An account with no connected payout account skips that wait, so new sellers can set up payouts straight away.

## Data model

Additive only. `password_hash` is already nullable.

```sql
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
  step_up_from    TIMESTAMPTZ NOT NULL,  -- when it may confirm payout changes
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

A sweep deletes expired challenges after 24 hours, because they hold email addresses of people without an account.

## Rollout

`AUTH_EMAIL_CODE_ENABLED` and `AUTH_PASSKEYS_ENABLED` are off by default. In production, email codes also stay off while the mailer is in dry-run mode. `GET /api/auth/methods` tells the web which options to show.

1. Schema and email code routes, flag off.
2. Web screens for the code. Check real delivery to Gmail, Outlook and iCloud, then turn the flag on.
3. Passkey routes, flag off.
4. Web screens for passkeys and Settings, then turn the flag on.

Rollback is turning the flag off. A user who signed up without a password then has no way in, so once accounts like that exist, email codes must be fixed forward and not turned off for long.

## Tests

- Same answer for known, unknown and suppressed emails, and for limited requests.
- Expired, reused and wrong codes, the fifth attempt, two parallel attempts, and a code sent without its cookie.
- First code on an unverified account closes every earlier credential. A verified account keeps them.
- A code login does not unlock `/api/payouts/account-session`. A password and an eligible passkey do. A passkey inside the 24-hour wait does not.
- Passkey: wrong origin, wrong RP ID, reused challenge, missing user verification, and another account's credential.
- The code never appears in logs or in `email_outbox`.

## Open questions for Security

1. Is 24 hours the right wait before a newly added passkey can confirm payout changes?
2. Should the first code on an unverified account close all earlier access, as proposed, or ask the user first?
