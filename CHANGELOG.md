# Changelog

Notable consumer-facing changes to the `thingery` npm package and MCP server.
Entries land under **Unreleased** and move into the version header when a
release ships (tags and release notes live on
[GitHub Releases](https://github.com/thingery/thingery/releases)).

API-evolution rule: we do not promise exact validation-error strings — wording
may change without a major version bump.

## [Unreleased]

### Added

- **`report_content`** reports an item or a review to the moderators, with the same
  reasons and limit as on the web.

- **`mark_notifications_read`** marks the account's notifications as read, by id or
  all at once.

- **`update_address`** edits a saved address or makes it the default. Fields left
  out stay as they are, and only the summary comes back, as with `save_address`.

- **`get_offer_rules` and `set_offer_rules`** let a seller see and change the
  amount below which offers are declined and the amount from which they are
  accepted, the same settings as on the web.

- **`review_order`** lets a buyer review a finished order, or change that review
  for 30 days, under the same rules as the web. `get_order` gives the buyer of a
  finished order `your_review` (null while there is none).

- **`suggest_price`** (public) says what similar items are for sale for, here
  and on other marketplaces: a range, the median and examples. Asking prices,
  and no suggestion when there are fewer than 5.

- **`remove_item_image` and `reorder_item_images`** let a seller delete a photo
  of a listing or change their order. Both need authentication and share the
  web's limit of 60 photo changes per hour.

- **Better search of listings from other marketplaces.** `search_items` matches
  every word instead of the exact phrase, puts the item before parts and
  accessories for it, honors condition and price filters (same currency, never
  converted) and pages with `external_has_more`. If you relied on filtered
  searches never carrying `external`, ignore that key.

- **`get_external_listing`** (public) shows one of those listings: photos, the
  start of its description, condition, price and when it was last seen.

- **Tools for the chat before an order.** `my_chats`, `get_chat` and
  `send_chat_message` let a buyer ask a seller about an item and either party
  read and reply. `offer_to_buyer` lets a seller offer a price again after an
  offer was declined, withdrawn or expired. All four need authentication.

- **`get_payout_setup` describes the deployment it runs on.** With
  `CARD_ONLY_MODE` on, it no longer says that items can be ordered without
  payout setup.

- **Sixth condition grade `very_good` (six-level scale, Vinted-aligned).** The
  condition enum across the MCP tools, docs and schema is now `new, like_new,
  very_good, good, fair, poor`. Additive: existing values stay valid and
  write-side accepts the new value everywhere (`create_listing`,
  `update_listing`, `search_items` filters, wanted, intents — the `conditions`
  array cap moved 5 -> 6). If your client strictly validates response enums
  against the old five-value list, items can now carry `very_good` — refresh
  your validators.

- **Structured payout outcome log (THI-6155).** `POST /api/payouts/account-session`
  now emits one structured JSON line per non-200 outcome (route slug, machine
  `code`, HTTP status, seller id — never Stripe error bodies, messages or request
  ids), and every THI-5319 fail-safe stored-account clear is audited with a
  machine reason code. The same lines append to a JSONL file under a mounted
  volume (`/app/logs/payout-outcomes.jsonl`, `payout_logs` volume in the prod
  compose file, self-capped at 2 × 5 MiB) so a container recreate can no longer
  destroy the audit trail (THI-5588 evidence loss). No response bodies changed.

### Removed

- **The Discogs external source is retired (ADR 0015, THI-4885).** The adapter
  called `GET /marketplace/search`, which does not exist on the Discogs API —
  every scheduled run 404'd and ingested zero rows. EU-only offers were only
  reachable through a hand-curated list of per-seller inventory endpoints with
  free-text `ships_from` filtering, and the Discogs API Terms of Use prohibit
  third-party redistribution, commercial use, and displaying content more than
  six hours stale — incompatible with this project's ingest-and-republish
  model. `discogs` is removed from the source registry, the adapter/fixture
  and its tests are deleted, and the retirement is pinned by test so the
  source cannot silently return. Self-hosters who set `DISCOGS_TOKEN` can
  remove it; runs with `--source discogs` now fail closed at the provenance
  gate. Nothing user-facing changes: no Discogs row was ever ingestable.

### Security

- **CIMD clients advertising the "none" auth capability can now connect.** The Client ID
  Metadata Document check rejected any document whose singular `token_endpoint_auth_method`
  was anything but `none` — which wrongly rejected ChatGPT's production document (declares
  `private_key_jwt` while advertising `token_endpoint_auth_methods_supported`:
  `["none", "private_key_jwt"]`), breaking the OpenAI-portal connect. A document is now
  accepted as a public client when its declared method is `none` or absent (unchanged), or
  when the document itself advertises `none` among its supported methods (the SEP-3149
  transition); anything else still fails closed, and a `client_secret` is rejected
  regardless. Such clients run as public clients (PKCE, exact redirect-URI match) against
  this server's `none`-only token endpoint, which never reads a client assertion. See
  docs/specs/cimd-public-capable-clients.md (THI-4232, THI-4337).

- **The RA5 ops fraud withhold is now enforced on every whole-balance payout
  path (THI-2662, THI-2659 F2).** `metadata.payout_fraud_hold` on a seller's
  connected account (the ops withhold runbook, docs/deploy-vps.md §5.7) was
  read only by the holding-limit sweep — the self-serve endpoint
  `POST /api/payouts/whole-balance` never saw it, so an ops-flagged seller
  could still drain their entire available balance to their bank during the
  flag→sweep window (up to ~24 h, unbounded with no bank-change hold) or any
  period the sweep was down. The check now lives at the choke point inside
  `createWholeBalancePayout` on a fresh, uncached account read, before any
  balance read or payout create — both call sites are covered by
  construction and a failed read fails closed. Flagged sellers receive a
  deliberately neutral 409 `payout_hold_active` (no hold expiry, no cause),
  and each refused attempt logs a `payout_fraud_hold_block` security event
  for incident response. No schema, config or MCP surface change.
- **The sweep now treats a payout-gate fraud refusal as the RA5 withhold,
  not a generic error (THI-2662 PR-B).** If the flag lands between the
  sweep's decision-time re-check and the choke-point gate's own fresh read,
  the sweep previously parked the account as `sweep_error` until the next
  daily run. Both catch sites (regular trigger and the T−24h override path)
  now classify it `withheld_fraud` immediately — hold extended,
  `deadline_withhold` alert, no payout. The sweep also imports the one
  canonical `fraudFlagFromMetadata` parser from `src/stripe.ts` instead of
  keeping a local copy, so the sweep and the gate can never disagree on
  what "flag on" means.

### Added

- **Opt-in PostHog server-side product events (THI-4905, owner-approved
  spec 2026-12-21).** Four fire-and-forget product events — `user_signed_up`,
  `listing_created`, `order_created`, `order_paid` — are captured to PostHog EU
  via `posthog-node` **only when `POSTHOG_API_KEY` is set**; unset (the
  default) means the client is never constructed and the server makes zero
  third-party network calls, so self-hosted behavior is unchanged.
  `POSTHOG_HOST` defaults to `https://eu.i.posthog.com` and can point anywhere.
  `distinct_id` is the seller UUID; each event carries only its fixed property
  contract (`method`; `category`/`source`/`visible`;
  `payment_mode`/`price_cents`) — never email, IP, titles, query text, or free
  text (full contract in `docs/metrics.md`). The `/api` error middleware also
  captures server exceptions (500s only) under the same gate.

- **Imported listings carry city, parcel size and a what's-still-missing report**
  (spec `docs/specs/import-shipping-details.md`). `create_listing` gains an
  optional `location_source: "default_address"` input: when no explicit
  `location` is given, the listing's city is filled from the seller's default
  saved address (city + country only — street-level fields never reach the
  listing; no default address → location stays unset and the new report names
  `city`). `draft_listing` drafts gain an optional `parcel_size` estimate
  (xs|s|m|l — a suggestion to confirm, never a fact; callers may store the
  accepted value as the reserved `parcel_size_suggestion` attribute).
  `create_listing`, `update_listing` and each `my_listings` item now carry
  `missing_shipping_details` — a fixed machine token list (`city`,
  `parcel_size`, `shipping_tier`) of what an active listing still misses for
  buyer-paid shipping and a pickup place, so an import run can ask the seller
  once instead of publishing listings that quietly ship for free. All additive:
  existing callers are unaffected; `missing_details` (agent-facing prose) is
  unchanged. No schema change.

- **Provenance fields on referral listings.** For shops onboarded as referral
  sellers, `search_items` and `get_item` results now carry `seller_name`,
  `seller_url` (the shop's https origin), `seller_image_badge` (always present
  on referral listings; `false` when the shop opted out of image badges),
  `availability_status` and `availability_last_checked` (present only after the
  availability checker has actually looked — never fabricated). First-party
  listings carry none of these fields; payloads are otherwise unchanged.
  Shops are onboarded and can opt out of image badges via ops
  (`onboard-shop [--no-badge]`).

- **Referral deep links (`/go/{itemId}`).** Listings can carry an
  `external_url` attribute pointing at the seller's own product page; for
  onboarded shops, Thingery now serves `GET /go/{itemId}?query_id=…`, a
  302 to that page with attribution parameters appended
  (`utm_source=thingery.dev`, `utm_medium=referral`, `utm_campaign`,
  `item_id`, `query_id`). Redirects are fail-closed: the item must be live,
  the shop must be onboarded (ops-set in P1), and the link's parsed origin
  must exactly equal the shop's registered https origin. The import CLI
  auto-maps `url` / `product url` / `link` feed columns onto
  `attributes.external_url` and warns on non-https values. Attribution data
  is referral-quality only; every event respects the privacy contract
  (UUIDs, counts, fixed reasons — never IPs, user agents or query text).
  See the [referral guide](https://docs.thingery.dev/guides/referral).

- Availability verification engine (dark until a shop syncs): shops onboarded
  by ops get their listings checked against their own source (stock API, feed
  diff, or listing-page health); one failed check hides an item from search and
  `get_item` (fail-closed), a second check or a 72 h deadline removes it, and
  the next healthy check relists it. Every transition is audited. Shops on sync
  must run the import CLI **without** `--delist-missing` — the state machine
  owns delisting. See `docs/sync.md`.

- Order messages have a private read position: each party tracks its own read
  marker via the new `mark_read` tool; per-message unread state is viewer-scoped
  and never exposes a counterparty's read positions.

- Order parties see each other's display names: `get_order` and order messages
  carry masked display names next to the existing handles; email-derived
  identities stay structurally excluded from order payloads.

- **Buyer protection fee on card orders.** Stripe
  orders now charge buyers one extra "Buyer protection" line inside the same
  Checkout charge: 5% × item price + €0.70 (VAT included), shipping
  excluded, rounded to the cent. It
  funds the platform-borne Stripe costs (dispute fees, unreturned refund
  processing fees) so the marketplace can keep covering the seller's
  processing fees and full buyer refunds. Order payloads (`create_order`,
  `get_order`, `my_orders`, chat) gain an additive
  `buyer_protection_fee_cents` field, and `total_price_cents` now includes it
  (it remains exactly "what the buyer pays"). The seller's payout is
  unchanged — item + shipping, never touched by the fee. Off-platform orders
  carry no fee. The constants live in one module (`src/fees.ts`); self-hosted
  deployments without Stripe configured are unaffected.

### Changed

- **Registry content: finer leaves, narrowed facets, enum sizes (THI-612 PR-3).** The seed
  gains five leaves — `baby-gear` (kids), `appliances`, `furniture`, `garden-diy` (home) and
  `outdoor` (sports) — bringing the registry to 39 rows (8 departments, 31 leaves). Facets
  narrow to their shipped shape: `department` is declared on every fashion leaf and accepts
  only `women`/`men`/`unisex` (the `kids` value is gone — kids' fashion is the `kids`
  subtree, with `kids-clothing` taking age sizes `0-3m`–`16y`); `clothing` `size` becomes an
  enum (letter XXS–5XL, EU 34–60 in even steps, or "One Size" — free-text sizes are no
  longer accepted); `accessories`, `bikes` and `pets` retire their legacy `type` key in
  favor of `accessory_type`/`bike_type`/`pet_type`. Stored values keep searching (attributes
  are not deleted), and new undeclared keys still pass through unvalidated, so no existing
  listing becomes invalid — but agents should send the new keys on create/update.
  `describe_category` now exposes children slugs and child definitions on departments.
  Self-hosters: re-running `npm run db:migrate` converges the registry to these rows (the
  `categories` table is managed — unchanged contract, see the data-conventions reference).

- **Category search filters match the whole subtree (THI-612 PR-2).** A
  `category` filter on `search_items`/`search_wanted` now matches the slug
  plus every descendant, so `fashion` reaches `sneakers` again after PR-1's
  re-parenting (fashion → shoes → sneakers); leaf filters (`sneakers`) are
  unchanged, aliases resolve as before, and unknown slugs still return the
  same typed `unknown_category` error. `describe_category`'s category list
  (every `listCategories` consumer) now reports parents' rolled-up
  active-listing counts (own + subtree); leaves keep their own counts.

- **Category tree moves to the approved shallow shape (THI-612 PR-1, ADR
  0012).** `sneakers` is now a child of `shoes` (the one sanctioned depth-3
  edge, `fashion → shoes → sneakers`) and `games` moved from `electronics`
  to `media`; every slug you already use keeps working. `categories` gains
  an in-schema self-loop guard (`CHECK (parent IS DISTINCT FROM name)`), an
  `ON DELETE RESTRICT` parent FK, and a `parent` index. Until the next
  release wires subtree filtering (PR-2), searching `fashion` no longer
  matches `sneakers` listings by expansion (search `shoes`, `sneakers`, or
  `fashion` after PR-2); intent matching is unchanged — `fashion` intents
  still match `sneakers` listings. Re-applying `db/schema.sql` converges
  existing databases to the same tree (registry-as-code, unchanged
  contract).

### Fixed

- **Orders with recorded tracking no longer stall when carrier tracker
  registration fails.** A failed `record_tracking` tracker registration
  (e.g. a Shippo HTTP 400) left the order with tracking stored but no
  carrier tracker — no carrier events ever arrived, so the order sat in
  `label_issued`/`in_transit` forever. A new bounded sweep retry registers
  the tracker automatically: at most 3 attempts per tracking code (inline
  + sweep combined), one per sweep pass (10-min cadence), every failure
  still event-logged (`tracker_registration_failed`), success logged as
  `tracker_registered`; a tracking correction (#23) opens a fresh budget.
  `record_tracking` notes now join the failure and outcome sentences with
  a proper separator instead of concatenating them directly.

- **Provider-adapter error text is now normalized before it can be stored
  or surfaced.** Every shipping-provider call crosses a central error
  boundary (`withBoundedProviderErrors`, applied in the provider registry):
  typed provider faults (`ProviderError` — op name + HTTP status +
  enum-ish provider code; `TerminalProviderError` — outcome-unknown
  terminal faults) pass through unchanged, local deadline aborts keep
  their contract, and any other throw is replaced by a bounded
  `` `<provider id> <op> failed` `` message (original kept as `cause` for
  server-side logs only). Raw adapter/network error text (request URLs,
  Authorization fragments, response-body snippets) can therefore never
  land in `order_events.reason` (e.g. `tracker_registration_failed`) or
  seller-facing error messages, including from future provider adapters.
  §5.3 label re-quote semantics are preserved exactly: re-quote still
  engages only on typed, known-outcome provider refusals — outcome-unknown
  faults stay terminal (double-purchase guard). Provider-controlled
  transaction status text embedded in Shippo label-purchase errors is
  allowlisted to a short token. No observable message string changes for
  today's typed provider faults.

## [0.3.0] - 2026-12-04

### Upgrading from 0.2.0

- Run `npm run db:migrate`: this release adds tables and columns for
  notifications, saved addresses, order messages, reviews, reports and
  shipping.
- Compare your `.env` with `.env.example`. New settings cover notifications,
  item drafts, shipping providers and label spend limits, Stripe webhook
  secrets and card-only mode.
- With Stripe Connect, add the Connected accounts webhook endpoint
  (`STRIPE_CONNECT_WEBHOOK_SECRET`) and, for Accounts v2 sellers, the event
  destination (`STRIPE_EVENT_DESTINATION_SECRET`).
- The platform now covers the Stripe processing fee, so sellers receive the
  full payout.
- The legacy website is gone from this repository and the package. `public/`
  holds only the files a self-hosted server needs.

### Added

- **New MCP tools:** `draft_listing`, `format_listing`, `get_seller_summary`,
  `get_seller_reviews`, `save_address`, `list_addresses`, `delete_address`,
  `quote_shipping`, `buy_shipping_label`, `send_order_message`,
  `list_order_messages`, `list_notifications`, `get_api_key_info`,
  `list_connected_apps` and `revoke_connected_app`.
- **Shipping:** a Shippo provider next to EasyPost, shipping quoted and paid
  at checkout, label purchase with spend limits, and advisory address
  verification (Shippo only).
- **Notifications:** an in-app inbox, transactional email, opt-in digests,
  email verification and operator alerts.
- **Trust and moderation:** order reviews, item reports, suspended listings and
  an admin area for reports and disputes.
- **Catalog and search:** a department and category taxonomy with aliases and
  facets, several conditions per `search_items` call, and a `stored` item
  status.
- **Sign-in:** OAuth client ID metadata documents, and listing and revoking
  connected apps.
- **Limits:** new accounts start with a lower listing allowance for their
  first 7 days.
- **Card-only mode** (`CARD_ONLY_MODE`, off by default).

### Fixed

- **Carrier address verification actually calls the carrier (Shippo v2
  param/response names).** `validateShippoAddressRaw` sent the v1 query
  spellings (`street1`, `city`, `zip_code`, `country`) to the v2 endpoint
  `/v2/addresses/validate`, which requires `address_line_1`,
  `city_locality`, `postal_code`, `country_code` — every validation 422'd
  ("Field required") and the failure-open mapping degraded every address to
  `not_checked`, silently disabling verification (and the suggested-branch
  pause) on all deployments. The adapter's suggestion reader expected the
  same v1 spellings in `recommended_address`; the wire returns the v2 names
  (`address_line_1`, `city_locality`, `postal_code`, `country_code`), so a
  real suggestion would have been dropped even with the request fixed. Both
  sides now speak v2, recorded verbatim against the Shippo TEST API
  (2026-12-02) — with the fix, the suggested branch fires in TEST mode (US
  zip-typo evidence fixture), no live key required.
- **Non-EUR payouts work on EUR-settling platforms (THI-2467).** Previously
  every payout on a non-EUR order failed closed forever: the payout guard
  required the charge's balance transaction to equal the charge in both
  currency and amount, but Stripe settles a cross-currency card presentment
  in the platform's settlement currency (a GBP charge on an EUR-settling
  platform settles in EUR at the charge-time rate), so the check could never
  pass and such orders wedged in `payout_pending` with a `payout_attempt_failed`
  event on every sweep — never reaching `paid_out`, never earning reviews.
  The guard invariant moved to **presentment exactness** (the charge must be
  the order's currency for the order's full total) plus a structural
  settlement binding (the balance transaction must name the charge as its
  source); the transfer now moves the settled amount in the settlement
  currency (same-currency payouts are byte-identical to before — verified
  against a captured params snapshot). Additive nullable
  `orders.payout_amount_cents`/`payout_currency` columns record settlement
  actuals (NULL for existing rows; no backfill); zero MCP tool or
  API-signature change; same-currency `payout_charge_mismatch` failure
  messages keep their exact shape (parsers depend on it). Design:
  `docs/specs/non-eur-payout-settlement.md`, ADR 0003 Amendment 3.
- **IPv6 clients no longer share one rate-limit bucket (THI-1706).** The
  production/self-host compose network is now IPv6-enabled. Previously every
  inbound IPv6 connection was bridged through Docker's userland proxy, which
  erased the client IP — all IPv6 visitors appeared as one address
  (the bridge gateway), so the 10-attempts/hour auth limiter (and every other
  IP-keyed limiter) bucketed them together and 429'd the whole IPv6 internet
  after ten signups/logins per hour. With `enable_ipv6` + a ULA subnet on the
  compose network, Docker 27+ DNATs inbound v6 straight to the container and
  preserves the real client source IP. Ops-only: no app behavior change apart
  from correct per-IP limiting; first `up -d` after upgrading restarts all
  services once (network recreation — see `docs/deploy-vps.md` §5).

### Changed

- **The /apps page follows the site locale cookie (THI-1953).** The legacy
  connected-apps page — the documented revoke URL linked from privacy and
  security pages — now renders in Italian when the browser carries the
  `thingery_locale=it` cookie set by the thingery.dev web app, matching the
  web app's voice ("App collegate", "Scollega"). Every other cookie value
  (absent, `en`, unknown) renders English exactly as before, and the change is
  cookie-only: no Accept-Language sniffing, no routing change, so self-hosted
  behavior is unchanged for anyone not carrying the cookie.

- **Order email text fixes (THI-1585).** Order emails no longer show raw
  internal codes: cancel/refund reasons, dispute outcomes, and order
  statuses render in plain English (unknown values fall back to neutral
  copy, never the raw code), and the payment deadline renders as a
  readable date with an explicit UTC time zone instead of a raw ISO
  timestamp. The never-rendered "Pay here" link parameter was removed —
  buyers pay via their assistant's checkout link, as before.

- **`update_listing` attribute registry validation (THI-1369).** Update payloads
  that replace `attributes` are now validated against the item's stored
  category definitions — the same checks `create_listing` has always run
  (declared-required keys present, declared keys type/enum-valid, undeclared
  keys pass through). Previously the update path enforced shape caps only
  (64 entries / 128-char keys / 500-char values), so agents could drop a
  required attribute (e.g. a game's `platform`) or write wrong-case enum
  values that create would reject. Rejections use the same structured
  `invalid_attributes` error as create. Payloads valid under create rules
  keep working; updates that do not touch `attributes` are unaffected, and
  items whose category is missing from the registry keep shape-caps-only
  behavior.
- **zod v4 internals (THI-326).** Request validation now runs on zod 4.x. Tool
  behavior contracts are unchanged, but consumer-visible surfaces drifted:
  - **Error wording:** stock zod messages surfaced inside MCP `INVALID_PARAMS`
    (-32602) errors are now zod v4 style (e.g. `"Invalid URL"` with issue code
    `"invalid_format"`, instead of v3's `"Invalid url"` / `"invalid_string"`).
    Custom messages (e.g. `"image URLs must be http(s)"`) are unchanged.
  - **Advertised JSON Schemas** (`tools/list`, converted with zod's
    `io: "input"`) drifted cosmetically: top-level `additionalProperties: false`
    is no longer advertised on tool input objects; `record` fields gain a
    `propertyNames` schema; integer fields gain safe-int `minimum`/`maximum`
    bounds; `uuid` fields gain a `pattern`. Validation semantics are unchanged
    and pinned by the test suite.
  - **URL inputs:** `z.string().url()` now validates via the WHATWG parser and
    stores the whitespace-trimmed value — `" https://example.com/a.jpg"` is
    accepted and stored as `"https://example.com/a.jpg"` (scheme case and inner
    characters preserved). The http(s) scheme allowlist still rejects
    `javascript:`, `data:` and `file:` URLs, including padding-prefixed
    attempts; the class is pinned in `tests/image-url-allowlist.test.ts`
    (THI-333).
