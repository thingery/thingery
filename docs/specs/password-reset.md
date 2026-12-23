# Spec: forgot/reset password flow

- **Status:** Proposed — awaiting Security review (protected paths: `src/auth.ts`, `src/routes.ts`, `db/schema.sql`) + CEO sign-off. Verdicts to be stated in the implementation PR description per the repo's protected-path policy.
- **Date:** 2026-12-23
- **Origin:** Owner-reported finding 2026-12-23 (owner report): no password recovery anywhere — no "Forgot password?" on /login, `/forgot-password`, `/reset-password`, `/password-reset` all 404; live payments are on, so a locked-out seller cannot reach balance or orders).
- **Touches:** `db/schema.sql` (additive columns), `src/auth.ts` (token + reset primitives — **protected path**), `src/routes.ts` (two endpoints — **protected path**), `src/security-events.ts` (event/route slugs), `src/notify/templates.ts` (email), `public/` (two pages + JS + i18n), `docs/security.md`, tests.

## Problem

Accounts authenticate by email + password (HMAC stateless session cookies), and there is no recovery path: a seller who forgets the password is permanently locked out of their account — including the payout/balance surface now that live payments are on. Signup, login, and re-auth exist; forgot/reset does not.

## Context

- The codebase already has the exact machinery this needs, proven by the email-verification flow (docs/specs/email-verification-confirmation.md): high-entropy `thge_` tokens, sha256-at-rest, single-use via one atomic conditional UPDATE, expiry in the WHERE clause, uniform-failure responses, per-IP rate limits, DryRun/Resend mailer seam, bilingual static pages via `public/i18n.js`.
- Session revocation is per-seller `session_epoch` (bumped ⇒ every outstanding cookie for that seller dies instantly) — the key-regeneration endpoint already uses it.
- Seller-balance spec §S2 (RA1, Security-approved — implemented in `src/routes.ts` + `src/auth.ts`): `sellers.last_credential_auth_at` is written ONLY by the actual password-verification path (`authenticatePassword`) and gates bank-detail editing (the "activation" Connect component set) behind a fresh password proof. A password reset must clear this clock — otherwise an attacker who resets the password inherits a fresh-looking credential-auth window; conversely the legitimate seller must re-prove the password before touching bank details.
- Seller-balance §S2 names exactly two bank-detail protections: the RA1 step-up gate (front door) and the 72-hour payout hold on bank changes (back door, `src/webhooks-stripe.ts`, already implemented). **No additional reset-triggered payout hold is specified** — this spec implements the RA1 clear and leaves the existing hold untouched.
- MCP tools are untouched: no tool signature changes (API evolution — extend, don't mutate). Programmatic JSON contracts of existing routes are unchanged.

## Decision

### 1. Request endpoint — `POST /api/forgot-password`

Body `{"email": string}`. Behavior:

- **Uniform response**: `200 {"ok":true}` for every syntactically valid request, whether or not the account exists — identical status, body, and content-type. No enumeration oracle.
- **Comparable timing**: both branches await exactly one indexed SELECT (`email`) before the handler proceeds. Only the issued branch then awaits the single-row token UPDATE on the response path (inside `requestPasswordReset`, before the response is written); the no_account branch returns right after the SELECT — accepted residual (N1, Security verdict): one extra indexed UPDATE, no provider round-trip, comparable timing maintained. The email send is the only work that happens **fire-and-forget off the response path** (send awaited in background, errors logged), so a mail-provider round-trip can never widen the timing gap — the test asserts the response returns while a deliberately slow mailer is still in flight.
- **Rate limits** (existing `RateLimiter` class): per-IP 10/hour (`passwordResetReqIpLimiter`, same class as the auth-attempt limiter) and per-email 3/hour (`passwordResetReqEmailLimiter`). Both log `rate_limit` security events on breach, 429 JSON.
- Invalid body → 400 with a generic message (no hint about account existence).

### 2. Token (src/auth.ts)

Mirrors the email-verification token contract exactly:

- Prefix `thgp_` + 32 random bytes base64url (**256 bits ≥ 128**), TTL **1 hour** (`PASSWORD_RESET_TTL_S = 3600`).
- At rest: **sha256 hex only** (`sellers.password_reset_token_hash`), partial unique index, same at-rest reasoning as `apiKeyHash`/`emailVerificationTokenHash` — unsalted fast hash is appropriate for a high-entropy random token and keeps lookup one indexed equality.
- One live token per account (single column): **requesting a new token invalidates any outstanding one**; single-use enforced by the consuming UPDATE clearing the columns (replay finds NULL — same uniform failure as unknown/expired).
- Structural format gate `PASSWORD_RESET_TOKEN_RE` (`^thgp_[A-Za-z0-9_-]{43}$`) before any DB touch.
- The plaintext token appears ONLY inside the reset link (email body; dev-only response field mirrors the signup show-once rule). It is never logged: the DryRunMailer logs metadata only, the route logs nothing token-bearing, and the email idempotency key pins the token's **hash**.

### 3. Reset endpoint — `POST /api/reset-password`

Body `{"token": string, "password": string}`. Behavior:

- **Atomic consume** (one conditional UPDATE, the `verifyEmailToken` pattern): `WHERE password_reset_token_hash = $hash AND password_reset_expires_at > now()` → `SET password_hash = <scrypt hash of new password>, password_reset_token_hash = NULL, password_reset_expires_at = NULL, session_epoch = session_epoch + 1, last_credential_auth_at = NULL RETURNING id`.
- On success: new password stored, token marked used, **ALL existing sessions invalidated** (epoch bump — stolen-session containment), and the **RA1 clock cleared** (`last_credential_auth_at = NULL` ⇒ any bank-detail change requires a fresh password proof per seller-balance §S2). Response `200 {"ok":true}`. **No session cookie is minted** — the requester logs in with the new password (also avoids session-fixation via reset links).
- Password strength: same rule as signup — `min 8 / max 200` (one zod schema shape, no new policy).
- **Uniform failure**: unknown / expired / reused / malformed token → one fixed 400 body, no oracle. Weak password → 400 before the token is consumed (a rejected weak-password attempt does NOT burn the token).
- Rate limit: per-IP 60/hour (`passwordResetUseLimiter`, same class as the verify-email link-consumption cap — tokens are unguessable, the cap protects the DB). Logs `rate_limit` events on breach.

### 4. Pages + copy (EN + IT)

- `public/login.html`: "Forgot password?" link under the login form (login mode only, toggled by `account.js`), linking `/forgot-password.html`.
- `public/forgot-password.html`: email form → `POST /api/forgot-password`; after submit shows one fixed confirmation ("If an account exists for this address, a reset link is on its way") regardless of outcome; link back to `/login.html`.
- `public/reset-password.html`: reads `?token=`, new-password form → `POST /api/reset-password`; success view with "log in" link; uniform failure view for invalid/expired links; missing token shows the failure state.
- Form logic in `public/password-reset.js` (external file — CSP `script-src 'self'`, no inline scripts; `textContent` only per the website-security invariants). Both pages carry the `data-i18n` attributes; `public/i18n.js` gains the `pw.*` Italian dictionary keys (client-side IT over canonical server-rendered EN — the existing bilingual-UI mechanism).

### 5. Email (product-transactional class)

`renderPasswordReset({ resetUrl, ttlMinutes })` in `src/notify/templates.ts`, sent through the existing `sendMail` seam (same class as signup/verification mail — no board email-approval involved; DryRun by default, Resend in production). The email is **bilingual EN + IT** in one message (EN section first, IT below; text + HTML) — every recipient gets their language without introducing per-recipient locale plumbing (`locale` stays reserved as in the rest of the notification plan). Link = `${emailLinkBase()}/reset-password.html?token=…`; token nowhere else; idempotency key `password-reset:<sha256>`.

### 6. Seller-balance §S2 compliance (bank-detail cooling after reset)

Implemented as specified: `last_credential_auth_at = NULL` on reset. Effect: the `/api/payouts/account-session` RA1 gate (`hasFreshCredentialAuth`) fails closed → `reauth_required` → bank-detail editing requires a fresh sign-in; the account email-change RA1 gate behaves identically. The existing 72-hour bank-change hold (webhook path) remains the backstop, unchanged. Test asserts the cleared clock.

## Data model changes (db/schema.sql — additive, expand-only, idempotent)

```sql
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS password_reset_token_hash TEXT;
ALTER TABLE sellers ADD COLUMN IF NOT EXISTS password_reset_expires_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS sellers_password_reset_token_hash_idx
  ON sellers (password_reset_token_hash) WHERE password_reset_token_hash IS NOT NULL;
```

No backfill (NULL = no outstanding token), no contract step, no destructive change. `session_epoch` and `last_credential_auth_at` already exist.

## API / MCP tool changes

- Two NEW HTTP routes: `POST /api/forgot-password`, `POST /api/reset-password`. No existing route's request/response contract changes; no MCP tool changes; the `/openapi` bridge covers MCP tools only, so nothing there changes either.

## Explicit state machine

Account-level, one outstanding token max:

- `no token` --request(valid email, account exists)--> `live token (expires_at = now+1h)`; --request--> `live token (replaced; old dead)`
- `live token` --consume(valid token, unexpired, new password ≥8)--> `no token` + `password_hash = new` + `session_epoch += 1` + `last_credential_auth_at = NULL` (terminal; one reset per token, ever)
- `live token` --any failure (unknown/expired/replayed/malformed/weak password)--> `live token` **unchanged** (weak-password rejection must not burn the token)
- `live token` --expiry--> effectively `no token` (WHERE-clause check; columns cleared lazily by a later request/consume)
- Illegal transitions (consume with no/foreign/expired token) are rejected with the uniform 400 — never undefined behavior.

## Migration plan

Single additive schema step (the ALTERs above), applied by `scripts/migrate.ts` before/with the code deploy — expand-contract: the new columns are inert until the new code reads/writes them; deploy order code-with-schema is safe because old code ignores the columns. No data migration, no backfill.

## Rollout + rollback

- Rollout: dark by construction — the endpoints are new, the pages are new, the login link is the only visible change. Schema ALTERs are idempotent and additive.
- Rollback: revert code; the columns remain (harmless NULLs); outstanding tokens die at their 1h expiry. No destructive step to undo.
- Blast radius: registry-listed installs and npm users get the same core (this is core, not deployment config); live sessions of a resetting seller are intentionally killed (the point of the feature).

## Test plan (`tests/password-reset.test.ts`, Postgres-gated like the verification-route tests; mailer mocked)

1. E2E on a fresh account: forgot → email carries link+token → reset with new password → old password 401, new password 200.
2. Single-use: second consume with the same token → uniform 400; expiry: expired token → same 400; malformed → same 400.
3. Uniform response + timing: existing vs non-existing email → identical status/body; with a 300ms-delayed mock mailer, both responses complete while the send is still in flight (no send on the response path).
4. Rate limits: 11th forgot-request per IP → 429 (+security event); 4th per email → 429; 61st reset attempt per IP → 429.
5. Sessions dead after reset: pre-reset login cookie → `/api/me` returns `seller: null` afterwards.
6. RA1 cleared: `last_credential_auth_at IS NULL` and `hasFreshCredentialAuth(...) === false` after reset.
7. New request invalidates the outstanding token: first token no longer consumed after a second request.
8. Weak password does not burn the token: 400 on short password, then the same token still resets.
9. Token hygiene: token appears only in the link (text/html body), idempotency key carries the hash, dev-only response surfacing only outside production.
10. Email render: EN + IT sections both present in text and HTML; canonical sentence in the signature.
11. Pages: forgot link present on login.html; both pages carry the `pw.*` i18n keys; IT dictionary covers every new key.

## Open questions

1. Security review of the two endpoints + token contract (the chained Security review issue for this task — this PR must not merge before its verdict + CEO sign-off).
2. Whether the per-IP forgot-request cap (10/h) needs an IPv6-subnet carve-out — deferred until abuse data exists (rate-limit posture is in-memory per-instance today; same as every other limiter).

## PR-sized implementation steps

1. This PR: schema columns + auth primitives + two endpoints + email + pages/i18n + tests + this spec (~one purpose: the reset flow; split below if review demands).
2. (If needed) `docs/security.md` auth-section update — can ride this PR as docs-only.
