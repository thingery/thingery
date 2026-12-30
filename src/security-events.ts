// Structured security event logging (spec THI-112 / docs/security.md §6 H4.2).
// One JSON object per line on stdout — Docker/Caddy capture is the ship path
// (no log infrastructure yet, YAGNI per the security doc). Incident response
// and moderation correlate signups, logins, rate-limit rejections, listing
// writes and image uploads from these lines.
//
// HARD RULE (docs/security.md): never log secrets, API keys, cookies or
// request payloads — titles and descriptions included. The JSON line is
// built field-by-field from the fixed whitelist below, never by stringifying
// the event or context objects, so an extra runtime property on either
// cannot leak into the log. Values that come from callers are short slugs
// (route names, reason codes), never raw request data. Since THI-133 those
// slugs are compile-time literal unions (SecurityEventRoute /
// SecurityEventReason below): a dynamic, request-derived string (e.g.
// req.path) does not typecheck, and a new route/reason is a one-line type
// change reviewers see. Pinned by tests/security-events.test-d.ts.

/** Fixed route slugs for rate_limit events (THI-133; "/api/items/:id/images"
 *  added by THI-144 for the upload-route limiters' 429s; "/api/chat" added
 *  by THI-180 for the chat turn limiters + daily-budget pre-flight 429s;
 *  "/api/me/llm-credential" added by THI-189 for the BYO credential-route limiter;
 *  "/api/me/chatgpt/connect" added by THI-193 PR-2 for the OAuth connect limiter). */
export type SecurityEventRoute =
  | "/api/signup"
  | "/api/login"
  | "/mcp"
  | "/openapi" // THI-4233: OpenAPI-bridge limiter 429s share the /mcp buckets.
  | "/api/items/:id/images"
  | "/api/items/:id/images/:filename" // THI-308 PR 4: image-mutation limiter 429s (F6)
  | "/api/items/:id/images/order" // THI-308 PR 4: image-mutation limiter 429s (F6)
  | "/api/chat"
  | "/api/chat/history"
  | "/api/chat/threads"
  | "/api/chat/threads/:id"
  | "/api/me/llm-credential"
  | "/api/me/chatgpt/connect"
  // THI-859 PR 4/9 (external seller reputation §4.6/Δ8): route-1 verdict
  // writes + route-2/3 per-identity writes share the identity slugs; the
  // compliance relay 429s share the compliance slug.
  | "/api/me/external-identities"
  | "/api/me/external-identities/:id"
  | "/api/ebay-compliance"
  // THI-439 §6.3: wanted-write limiter 429s — one slug per write route.
  | "/api/wanted"
  | "/api/wanted/:id"
  | "/api/wanted/:id/expire"
  | "/api/wanted/:id/renew"
  // THI-762 (THI-760 Phase 0): email-verification link consumption + resend
  // limiter 429s.
  | "/api/verify-email"
  | "/api/me/resend-email-verification"
  // THI-763 (THI-760 Phase 1): notification read/mark limiter 429s — one
  // slug per route.
  | "/api/notifications"
  | "/api/notifications/:id/read"
  // THI-788 step 2 (spec docs/specs/item-reports.md): report limiter 429s.
  | "/api/items/:id/report"
  // Order-reviews spec PR 3: review-report limiter 429s (shared bucket).
  | "/api/reviews/:id/report"
  | "/api/notifications/read-all"
  | "/api/push/devices"
  // THI-780 (THI-760 Phase 2): preferences limiter 429s.
  | "/api/me/preferences"
  // THI-780 PR 2: digest one-click unsubscribe limiter 429s.
  | "/api/notifications/unsubscribe"
  // THI-914 (spec docs/specs/saved-addresses.md, rollout step 3): saved-address
  // limiter 429s — reads and writes share this slug pair with the routes.
  | "/api/me/addresses"
  | "/api/me/addresses/:id"
  // THI-3706 P2 spec §5.1 (P3-b): PayPal settings limiter 429s — GET/PUT/
  // DELETE /api/me/paypal share one owner-scoped bucket and one slug.
  | "/api/me/paypal" | "/api/me/selling-country"
  // Order reviews (spec docs/specs/order-reviews.md, PR 1): review-write
  // limiter 429s — one slug for the POST/PATCH pair (one bucket).
  | "/api/orders/:id/review"
  | "/api/notifications/read-all"
  // THI-814 (P1-2 draft_listing extraction): per-seller limiter 429s on the
  // session-authenticated web-UI draft route (the MCP surface logs "/mcp").
  | "/api/draft-listing"
  // THI-2294 SB-3 (seller-balance spec §S9): payout REST endpoints —
  // per-seller limiter 429s log these slugs (the account-session mint and
  // the whole-balance transfer are Stripe-call-bearing surfaces; the balance
  // read mirrors the get_seller_balance tool's limiter).
  | "/api/payouts/account-session"
  | "/api/payouts/whole-balance"
  | "/api/payouts/balance"
  // THI-4939 routes spec (price-offers web routes): per-account limiter 429s
  // on the boards-approved UI's surfaces — inbox reads, offer moves
  // (create/respond, one bucket), and the settings read/write pair.
  | "/api/offers"
  | "/api/offer-chats"
  | "/api/offers/:id/respond"
  | "/api/offers/fee-preview"
  | "/api/orders/:id/shipping-suggestion"
  | "/api/me/offer-settings"
  // THI-5278 (spec docs/specs/password-reset.md): forgot/reset limiter 429s —
  // one slug per route (request limiter on /api/forgot-password, consumption
  // limiter on /api/reset-password).
  | "/api/forgot-password"
  | "/api/reset-password"
  // THI-5295 email-code sign-in (start limiter on start, verify limiter on
  // verify) + the payout takeover unblock route.
  | "/api/auth/email/start"
  | "/api/auth/email/verify"
  | "/api/payouts/reconfirm"
  // THI-5295 passkey sign-in + management (options/verify limiters per
  // surface, one slug per management route). Bare 404 when the flag is off,
  // so these only ever 429 with AUTH_PASSKEYS_ENABLED on.
  | "/api/auth/passkey/options"
  | "/api/auth/passkey/verify"
  | "/api/me/passkeys"
  | "/api/me/passkeys/options"
  | "/api/me/passkeys/verify"
  | "/api/me/passkeys/:id"
  | "/api/me/password";
/** Fixed rejection reasons for image_upload events (THI-133; extended with
 *  the THI-110 upload-abuse reasons that landed via PR #69 — each is a
 *  reviewed one-line addition, which is the point of this union).
 *  THI-156 rev 2 re-encode pipeline rejections — fixed slugs, no payload. */
export type SecurityEventReason =
  | "unsupported_media_type"
  | "empty"
  | "too_large"
  | "not_owned"
  | "bad_magic"
  | "media_type_mismatch"
  | "item_image_limit"
  | "quota_exceeded"
  | "decode_failed"
  | "pixel_limit"
  | "reencode_failed"
  | "output_too_large";

/** GH #212 / THI-542 write ramp (THI-543 Q4, exact shape confirmed): which
 *  listing-write limit rejected a create — the new-seller ramp or the full
 *  per-seller caps. A field on the listing_write event family only,
 *  deliberately NOT a SecurityEventReason extension (separate unions per
 *  event family, same precedent as ChatgptOauthErrorReason and the optional
 *  wanted_response.count). */
export type ListingWriteLimit = "new_seller_ramp" | "seller_cap";

/** Fixed terminal refresh-error slugs for chatgpt_oauth_error events
 *  (THI-193 §2 error taxonomy / §3.3): any of these means the stored OAuth
 *  bundle is unusable and the row is deleted — resolution falls back to
 *  user-key → company and the UI shows "reconnect". Kept a separate union
 *  from SecurityEventReason so an image_upload event can never carry one of
 *  these slugs (and vice versa). */
export type ChatgptOauthErrorReason =
  | "invalid_grant"
  | "token_expired"
  | "refresh_token_invalidated"
  | "refresh_token_reused"
  | "invalid_client";

/** S3 external seller reputation (THI-859; spec §4.8, shapes FINAL per R6):
 *  compile-time literal unions — a request-derived platform string must not
 *  typecheck into an event (SecurityEventRoute mechanism, §4.8 R6). Extended
 *  per spec amendment only. */
export type ExternalPlatform = "vinted" | "ebay";
export type ExternalIdentitySignal = "velocity" | "geo_mismatch" | "repeated_confirm_failure";

export type SecurityEvent =
  | { type: "signup"; outcome: "success" }
  | { type: "login"; outcome: "success" | "failure" }
  | { type: "rate_limit"; route: SecurityEventRoute }
  | { type: "listing_write"; action: "create" | "update" | "delete"; outcome: "success" | "rejected"; limit?: ListingWriteLimit }
  /** THI-360 R5 (THI-380 rider): one line per buyer-intent write (save /
   *  mute-update / delete), success and every rejection class. Buyer id
   *  only — never q or filters (no-payload rule, §6). */
  | { type: "intent_write"; action: "save" | "update" | "delete"; outcome: "success" | "rejected" }
  /** THI-439 §3.3 (spec rev 1): one line per wanted-item write — action is
   *  the state-machine transition (create | update | renew | expire), success
   *  and every rejection class. Buyer id only — never title/notes (no-payload
   *  rule, §6). Moderation correlates these exactly like listing_write. */
  | { type: "wanted_write"; action: "create" | "update" | "renew" | "expire"; outcome: "success" | "rejected" }
  /** THI-439 §3.3/§3.5: one line per seller response on a wanted item —
   *  `respond` at response creation, `publish` when the response listing
   *  first becomes feed-visible (the idempotent photo-publish stamp).
   *  Seller id only; the publish line carries the stamped count as a number,
   *  never listing or wanted payload. */
  | { type: "wanted_response"; action: "respond" | "publish"; outcome: "success" | "rejected" | "degraded"; count?: number }
  | { type: "image_upload"; outcome: "success" | "rejected"; reason?: SecurityEventReason }
  /** THI-180 §3.3 (rev 2): one line per LLM-backed chat turn. Numbers and
   *  slugs only — `model` is the resolved config string (credential ?? env,
   *  never request data), `usage_source` says whether the numbers are
   *  provider-reported or estimate-charged, and `credential_source` labels
   *  whose key paid for the turn (THI-197). No message content ever
   *  reaches the log (H4.2). */
  | {
      type: "chat_usage";
      model: string;
      credential_source: "company" | "user";
      /** THI-193 §3.5 (additive): which credential paid — company env key,
       *  the user's pasted key, or the user's ChatGPT plan (OAuth). */
      provider: "company" | "user_key" | "chatgpt_oauth";
      rounds: number;
      tokens_in: number;
      tokens_out: number;
      daily_total: number;
      budget: number;
      usage_source: "provider" | "estimate_fallback";
    }
  /** THI-197: a stored BYO credential failed to decrypt (tamper/corruption)
   *  during /api/chat resolution. Slug only — never key material, ciphertext
   *  or base_url; the turn falls back to the company key. */
  | { type: "byo_credential_error"; route: SecurityEventRoute }
  /** THI-193 §3.3: a stored ChatGPT OAuth connection hit a TERMINAL refresh
   *  error and the row was deleted. `reason` is a fixed slug (never provider
   * text, never token material). */
  | { type: "chatgpt_oauth_error"; reason: ChatgptOauthErrorReason }
  /** Label purchase spend gate (docs/specs/label-purchase.md; THI-566 A2):
   *  one line per REFUSED attempt while the platform daily label budget is
   *  exhausted or kill-switched (LABEL_DAILY_BUDGET_CENTS=0) — the alert
   *  path. Numbers only — never the address, carrier payload or rate ids. */
  | {
      type: "label_budget_exceeded";
      cost_cents: number;
      daily_total_cents: number;
      budget_cents: number;
    }
  /** Label purchase cancel race (label-purchase spec §“Blast radius”): a label
   *  was bought at EasyPost but the order had already left `sold` before the
   *  persisting CAS — the label is real, unused platform spend pending the
   *  operator's reconcile runbook (spec A3). Ids only, never payloads. */
  | { type: "label_bought_orphan"; order_id: string; shipment_id: string }
  /** THI-569 (spec docs/specs/admin-dispute-ui.md, PR-A): admin UI session
   *  login attempts — one line per POST /admin/login, ok and denied alike.
   *  Outcome + ip only; never the submitted key or any request payload. */
  | { type: "admin_login"; outcome: "ok" | "denied" }
  /** THI-569 (PR-B): PII minimization audit — one line per shipping-address
   *  reveal in the admin dispute workspace. `orderId` is the server-generated
   *  order uuid (not request payload text); the address itself is never
   *  logged. */
  | { type: "admin_pii_reveal"; orderId: string }
  /** THI-762 (THI-760 Phase 0): a verification token was consumed (the
   *  unverified → verified transition) — seller id only, no token material
   *  (hash or plaintext) ever reaches the event log. */
  | { type: "email_verified"; outcome: "success" }
  /** THI-5278 (spec docs/specs/password-reset.md): a forgot-password request
   *  was processed — outcome distinguishes a sent token from an unknown
   *  address so enumeration attempts are visible in ops; the address itself
   *  never enters the event (ids/outcomes only, no-payload rule §6). */
  | { type: "password_reset_requested"; outcome: "sent" | "unknown_email" }
  /** THI-5278: a reset token was consumed — the password actually changed.
   *  Sessions were revoked and the RA1 credential-auth clock cleared in the
   *  same transaction; no token material ever reaches the event log. */
  | { type: "password_reset"; outcome: "success" }
  /** THI-5295 (spec docs/specs/passwordless-and-passkeys.md): an email-code
   *  sign-in request was processed — outcome distinguishes a sent code from
   *  a per-email-capped silent skip so mail-bombing attempts are visible in
   *  ops; the address and the code never enter the event (ids/outcomes
   *  only, no-payload rule §6). */
  | { type: "login_code_requested"; outcome: "sent" | "rate_limited" }
  /** THI-5295: an email code was verified successfully — `kind` separates
   *  an existing-account sign-in from a completed signup (the takeover
   *  closure only happens on the signin path against an unverified
   *  account). No code or challenge material in the event. */
  | { type: "email_code_login"; outcome: "success"; kind: "signin" | "signup" }
  /** THI-5295 PR 3: a passkey assertion was VERIFIED (discoverable login,
   *  no email involved). Credential/signature material never in the event. */
  | { type: "passkey_login"; outcome: "success" }
  /** THI-5295 PR 3: a passkey flow was refused — wrong origin/RP ID, bad
   *  or reused challenge, missing user verification, unknown/foreign
   *  credential, or a signature counter that went BACKWARDS (that one is
   *  its own reason: cloned-authenticator signal). `surface` says which
   *  flow. No payload — ids/outcomes only (no-payload rule §6). */
  | { type: "passkey_rejected"; surface: "login" | "register"; reason: "invalid" | "counter_regression" }
  /** THI-5295 PR 3: a passkey was registered on, or removed from, an
   *  account (the same transaction that made the change planned the
   *  security notice; this is the audit line). ctx.sellerId = owner. */
  | { type: "passkey_change"; action: "added" | "removed"; passkeyId: string }
  /** THI-5295 PR 3: the account's password was cleared (passwordless
   *  end-state; fresh credential auth + ≥1 passkey enforced on the route).
   *  ctx.sellerId = owner. */
  | { type: "password_removed"; outcome: "success" }
  /** THI-5295: the payout takeover block was cleared by the owner's
   *  reconfirm (fresh credential auth + explicit call). Seller id via ctx. */
  | { type: "payout_reconfirm"; outcome: "success" }
  /** Saved-address write (spec docs/specs/saved-addresses.md, review note
   *  N3): one line per account_addresses write — action + outcome, account
   *  id via the context, the address uuid when one is in play. Ids only:
   *  no label, name, street, city or postal code ever reaches the event
   *  log (no-payload rule, §6). */
  | { type: "address_write"; action: "save" | "update" | "delete"; outcome: "success" | "rejected"; addressId?: string }
  /** Order reviews (spec docs/specs/order-reviews.md, farming defense b):
   *  a buyer→seller pair reached ≥ N terminal review-eligible orders
   *  (completed/paid_out). Emitted exactly once when the count crosses
   *  REVIEW_PAIR_ANOMALY_THRESHOLD on the transition commit path — operator
   *  signal only, nothing user-facing. Ids and count only, no payload. */
  | { type: "review_pair_anomaly"; buyer_id: string; seller_id: string; terminal_orders: number }
  /** S3 external seller reputation (THI-859; spec §4.8, shapes FINAL per R6).
   *  Ids, slugs and counters only — never handle, external_user_id,
   *  profile_url, country codes, page content or the issued code (no-payload
   *  rule, §6; §4.8 never-log list). ctx.sellerId = the acting seller, set to
   *  to_seller_id on transfer; both explicit transfer ids kept (two-id
   *  label_bought_orphan precedent). No generic spread — one per-type field
   *  spread per type below. */
  | { type: "external_identity_verified"; platform: ExternalPlatform }
  | { type: "external_identity_transfer"; platform: ExternalPlatform; from_seller_id: string; to_seller_id: string }
  | { type: "external_identity_anomaly"; signal: ExternalIdentitySignal; platform: ExternalPlatform }
  /** T1 containment amendment (THI-858; spec rev 4 Part III §4 — shapes ruled
   *  final at PR review per the S1 §4.8 R6 contract). Same R6 constraints:
   *  compile-time literal unions, exactly one per-type field spread per type,
   *  ids/slugs only — never handle, external_user_id, profile_url or the
   *  code. `external_identity_ops_revoked`: ctx.sellerId = the affected
   *  (revoked) seller; `external_identity_suppressed_refusal`:
   *  ctx.sellerId = the refused claimant; `…_suppression_set/_cleared`: no
   *  seller or external ids at all — the ops case ref carries linkage. */
  | { type: "external_identity_ops_revoked"; platform: ExternalPlatform; reason_ref: string }
  | { type: "external_identity_suppression_set"; platform: ExternalPlatform; reason_ref: string; indefinite: boolean }
  | { type: "external_identity_suppression_cleared"; platform: ExternalPlatform; reason_ref: string }
  | { type: "external_identity_suppressed_refusal"; platform: ExternalPlatform; gate: "mint" | "confirm" | "transfer" }
  /** §4.6.5/§4.6.6 compliance relay invocations (RC4/RC6): counters only —
   *  resolution identifiers and seller ids never reach the event log.
   *  "rejected" covers fail-closed auth/validation; "purge_failed" +
   *  ambiguous=true is the RC4 ambiguity fail (deleted nothing, ops alerted). */
  | { type: "ebay_compliance_purge"; outcome: "purged" | "no_identity_linkage" | "purge_failed" | "rejected"; identities_deleted: number; snapshots_deleted: number; ambiguous: boolean }
  | { type: "ebay_compliance_probe"; outcome: "ok" | "rejected"; matched: number }
  /** THI-814 (P1-2, ADR 0009): one line per completed draft_listing extraction
   *  call. Numbers and slugs only — model slug, token counts, daily budget
   *  state, photo count (0 or 1); never input text, photo bytes or provider
   *  I/O (no-payload rule, §6). Mirrors the chat_usage shape so the weekly
   *  metrics digest can read both surfaces with one query. */
  | {
      type: "extraction_usage";
      model: string;
      photo_count: number;
      tokens_in: number;
      tokens_out: number;
      daily_calls: number;
      call_cap: number;
      daily_tokens: number;
      token_budget: number;
      usage_source: "provider" | "estimate_fallback";
    }
  /** THI-814 (P1-2, ADR 0009 §4/D7): budget-guard events — the 80%-consumed
   *  auto-throttle warning (once per UTC day), the two exhaustion rejections,
   *  and the provider insufficient-balance alert (the operator-actionable
   *  one). Numbers only; no seller content by construction. */
  | {
      type: "extraction_budget";
      action: "throttle_warning" | "call_cap_exhausted" | "token_budget_exhausted" | "provider_insufficient_balance";
      daily_calls?: number;
      call_cap?: number;
      daily_tokens?: number;
      token_budget?: number;
    }
  /** Report-moderation spec PR-5 (post-PR-4 security review follow-up): one
   *  line per seller-impacting moderation action run through the shared admin
   *  cores — suspend / takedown / dismiss (Bearer JSON + session UI surfaces
   *  emit identically because the cores own the state machine). Ids only: one
   *  line per resolved/dismissed report (report_id) plus the item uuid for
   *  the item-level actions; a suspend/takedown with zero open reports logs
   *  a single item-only line so a direct action is never invisible to
   *  incident response. The moderator reason, dismiss note and reporter
   *  motivation NEVER reach the log (no-payload rule, §6). */
  | { type: "moderation_action"; action: "suspend" | "takedown" | "dismiss"; report_id?: string; item_id?: string }
  /** THI-2662 (THI-2659 F2): a whole-balance payout attempt was refused at
   *  the choke-point gate with the RA5 ops fraud withhold active on the
   *  seller's connected account (metadata.payout_fraud_hold,
   *  docs/deploy-vps.md §5.7). One line per refused attempt so incident
   *  response can correlate a flagged seller's self-serve tries with the
   *  sweep's withhold alert. Route slug only; the seller id rides the
   *  context — never the flag value or any hold reason (no-payload rule,
   *  §6). */
  /** THI-3706 P2 spec §5.1 (P3-b): one line per seller PayPal-handle write —
   *  save or clear, success and every rejection class. Security verdict
   *  THI-3709 Q4: a changed handle silently redirects FUTURE buyer payments
   *  (same blast radius as the payout-redirect email, src/notify/
   *  seller-security.ts), so the write must be auditable. Seller id in the
   *  context only — never the handle or country values (no-payload rule, §6). */
  | { type: "paypal_handle_write"; action: "save" | "clear"; outcome: "success" | "rejected" }
  | { type: "payout_fraud_hold_block"; route: "/api/payouts/whole-balance" }
  /** THI-4126: a Stripe-side account-session mint failure (StripeAPIError /
   *  StripeConnectionError — another API graduation or a Stripe incident).
   *  One line per failed mint: the operator signal that a graduation
   *  happened again (THI-3966 class). Route slug only; the seller id rides
   *  the context — never the Stripe error body, message or request ids
   *  (no-payload rule, §6). */
  | { type: "stripe_mint_failed"; route: "/api/payouts/account-session" }
  /** THI-5447 C1/C5: Stripe rejected the seller-confirmed individual prefill
   *  (declaration or server-side DOB/ToS preludes) — the fail-closed signal
   *  (no undeclared fallback create). Machine field PATHS ride the context;
   *  never values, never the Stripe body (no-payload rule, §6 — Security
   *  THI-5356 F2). */
  | { type: "payout_prefill_rejected"; route: "/api/payouts/account-session" }
  /** THI-5447 C6: the pre-onboarding guard refused a prefill write (transfers
   *  capability already active, or a legacy v1 account). Route slug only;
   *  seller id in the context — never account bodies (no-payload rule, §6). */
  | { type: "payout_prefill_not_allowed"; route: "/api/payouts/account-session" };
export interface SecurityEventContext {
  sellerId?: string;
  ip?: string;
  /** THI-5447 C5 (Security F2): Stripe machine field paths for the prefill
   *  rejection line — names/paths ONLY, never values and never the Stripe
   *  error body (no-payload rule, §6). */
  fields?: string[];
}

/**
 * Emits one security event as a single JSON line on stdout:
 * `ts`, `type`, the event-specific fields (`outcome` / `action` / `route` /
 * `reason`), then `sellerId` and `ip` (null when absent).
 *
 * The event schema is owned by Security (docs/security.md §6); field names
 * and the set of events are final at PR review.
 */
export function logSecurityEvent(event: SecurityEvent, ctx: SecurityEventContext = {}): void {
  const line = {
    ts: new Date().toISOString(),
    type: event.type,
    ...("outcome" in event ? { outcome: event.outcome } : {}),
    ...("action" in event ? { action: event.action } : {}),
    ...("route" in event ? { route: event.route } : {}),
    ...(event.type === "image_upload" && event.reason !== undefined ? { reason: event.reason } : {}),
    ...(event.type === "chatgpt_oauth_error" ? { reason: event.reason } : {}),
    ...(event.type === "label_budget_exceeded"
      ? { cost_cents: event.cost_cents, daily_total_cents: event.daily_total_cents, budget_cents: event.budget_cents }
      : {}),
    ...(event.type === "label_bought_orphan"
      ? { order_id: event.order_id, shipment_id: event.shipment_id }
      : {}),
    ...(event.type === "wanted_response" && event.count !== undefined ? { count: event.count } : {}),
    ...(event.type === "listing_write" && event.limit !== undefined ? { limit: event.limit } : {}),
    ...(event.type === "admin_pii_reveal" ? { orderId: event.orderId } : {}),
    ...(event.type === "address_write" && event.addressId !== undefined ? { addressId: event.addressId } : {}),
    ...(event.type === "review_pair_anomaly"
      ? { buyer_id: event.buyer_id, seller_id: event.seller_id, terminal_orders: event.terminal_orders }
      : {}),
    // THI-859 PR 4/9: exactly one per-type spread per new type (§4.8 R6).
    ...(event.type === "external_identity_verified" ? { platform: event.platform } : {}),
    ...(event.type === "external_identity_transfer"
      ? { platform: event.platform, from_seller_id: event.from_seller_id, to_seller_id: event.to_seller_id }
      : {}),
    ...(event.type === "external_identity_anomaly" ? { platform: event.platform, signal: event.signal } : {}),
    // THI-858 Part III §4: exactly one per-type spread per new type (R6).
    ...(event.type === "external_identity_ops_revoked"
      ? { platform: event.platform, reason_ref: event.reason_ref }
      : {}),
    ...(event.type === "external_identity_suppression_set"
      ? { platform: event.platform, reason_ref: event.reason_ref, indefinite: event.indefinite }
      : {}),
    ...(event.type === "external_identity_suppression_cleared"
      ? { platform: event.platform, reason_ref: event.reason_ref }
      : {}),
    ...(event.type === "external_identity_suppressed_refusal"
      ? { platform: event.platform, gate: event.gate }
      : {}),
    ...(event.type === "ebay_compliance_purge"
      ? { identities_deleted: event.identities_deleted, snapshots_deleted: event.snapshots_deleted, ambiguous: event.ambiguous }
      : {}),
    ...(event.type === "ebay_compliance_probe" ? { matched: event.matched } : {}),
    ...(event.type === "chat_usage"
      ? {
          model: event.model,
          credential_source: event.credential_source,
          provider: event.provider,
          rounds: event.rounds,
          tokens_in: event.tokens_in,
          tokens_out: event.tokens_out,
          daily_total: event.daily_total,
          budget: event.budget,
          usage_source: event.usage_source,
        }
      : {}),
    ...(event.type === "extraction_usage"
      ? {
          model: event.model,
          photo_count: event.photo_count,
          tokens_in: event.tokens_in,
          tokens_out: event.tokens_out,
          daily_calls: event.daily_calls,
          call_cap: event.call_cap,
          daily_tokens: event.daily_tokens,
          token_budget: event.token_budget,
          usage_source: event.usage_source,
        }
      : {}),
    ...(event.type === "extraction_budget"
      ? {
          action: event.action,
          ...(event.daily_calls !== undefined ? { daily_calls: event.daily_calls } : {}),
          ...(event.call_cap !== undefined ? { call_cap: event.call_cap } : {}),
          ...(event.daily_tokens !== undefined ? { daily_tokens: event.daily_tokens } : {}),
          ...(event.token_budget !== undefined ? { token_budget: event.token_budget } : {}),
        }
      : {}),
    ...(event.type === "moderation_action"
      ? {
          ...(event.report_id !== undefined ? { report_id: event.report_id } : {}),
          ...(event.item_id !== undefined ? { item_id: event.item_id } : {}),
        }
      : {}),
    sellerId: ctx.sellerId ?? null,
    ip: ctx.ip ?? null,
  };
  console.log(JSON.stringify(line));
}
