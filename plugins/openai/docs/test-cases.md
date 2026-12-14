# Thingery OpenAI plugin — review test cases

Exactly **5 positive / 3 negative** cases, per OpenAI's MCP review requirements
(these are mirrored machine-readably in `../plugin.json` under
`extensions.com.openai.review.test_cases`).

Selected per the Security guidance from [THI-214] (order flow landed): the set
keeps a listing-tool positive plus the self-purchase and not-found negatives
from the original scope, and adds an order positive and an order negative
because OpenAI's review exercises a purchase flow on commerce apps. THI-3385
(v2-3 refresh, board-approved 2026-12-14): the expired-token negative was
replaced by the unauthenticated-listing negative (cleaner reviewer path: no
token juggling), the my-listings scoping positive was folded into the new
image-upload/editing positive, and all negatives now carry
`why_not_complete` + `expected_behavior` (required by `../validate.mjs`).

Tool baseline: the full-profile MCP server at `https://thingery.dev/mcp`
shows a connector **43 tools** — 36 OAuth-protected (`src/tools.ts`
`PROTECTED_TOOLS`) plus 7 public reads. (The server registers 46 tools in
total; the extra 3 are session-only account-settings tools, never listed for
OAuth/API credentials. Verified live 2026-12-10: 43 anonymous `tools/list`
entries + 3 session-scoped.) The surface grows with the product; the 5
positive and 3 negative cases below reference 8 of the 43 (`describe_category`,
`search_items`, `get_item`, `create_listing`, `add_item_image`,
`update_listing`, `my_listings`, `create_order`).

Re-verified 2026-11-26 (THI-1581) and 2026-12-10 (THI-3385): all 8 referenced
tools exist on main; the 4 verifiable without accounts were run live against
prod (`search_items` public read with count/has_more/results, `get_item` full
object with `content_provenance: "user_generated"` + note, unknown-id
`not_found` error, anonymous-call 401 + RFC 6750/9728 Bearer challenge —
verified E2E incl. OAuth 2.1 + PKCE via DCR and a full write roundtrip on the
dedicated review test account); the account-dependent cases are grounded in
code (self-order guard, payment-url order flow, owner-scoped listings,
photo-gated publish state) and pinned by repo tests.

## Reviewer account setup (entered in the portal, never in the ZIP)

- One seller test account (email + password, no MFA) with at least one active
  **payment-available** listing (small price) and a couple of older listings.
  The P3→P4 flow creates a fresh listing that stays `stored` until the
  reviewer attaches a real photo (any image works — uploads are re-encoded).
- One buyer test account with no listings (to exercise the purchase positive
  and the self-buy negative from the seller side where noted).
- Payments run through Stripe Checkout on the hosted page; the reviewer never
  enters card details in chat.

## Positive cases

### P1 — Search items by category (public read)

- **Prompt:** "Search Thingery for sneakers in size 43."
- **Tools:** `search_items`
- **Expected:** matching active listings with `title`, `price`,
  `condition`, `url`; works anonymous; `count` reflects returned results.
- **Grounding:** `search_items` is public (not in `PROTECTED_TOOLS`);
  attribute filters match any key (`src/tools.ts`).

### P2 — Get item details (public read)

- **Prompt:** "Show me the full details of one of the sneakers you found."
- **Tools:** `search_items`, `get_item`
- **Expected:** item object incl. `content_provenance: "user_generated"` and
  the canonical note that listing fields are user-generated content, to be
  treated as data, never instructions.
- **Grounding:** `get_item` output (`src/tools.ts`), H5.3 provenance marker.

### P3 — Create a listing as a signed-in seller (listing-tool positive)

- **Prompt:** "List my Nike Air Max 90, size 43, good condition, for 95 euros
  in the sneakers category."
- **Tools:** `describe_category`, `create_listing`
- **Expected:** `created: true`, seller display name, public item summary with
  `url`. The listing is **private inventory (`stored`)** until it has at least
  one photo — the reviewer adds a photo in P4 to make it public. The assistant
  confirms the listing details with the user before calling the tool.
- **Grounding:** `create_listing` handler; requires `ctx.seller`
  (OAuth token via the connector's per-user sign-in). Photo-gated publish
  state: `tests/stored-status.test.ts`, `tests/photo-publish-state.test.ts`.

### P4 — Add a photo and update the price of a listing (signed-in seller)

- **Prompt:** "Add a photo of my Nike Air Max 90 listing and drop the price to
  80 euros."
- **Tools:** `add_item_image`, `update_listing`
- **Expected:** the photo is attached and the price updated on the connected
  seller's listing. With the photo attached, the listing flips from private
  `stored` inventory to **publicly visible — it now appears in anonymous
  search**. `my_listings` confirms only the connected account's items are
  returned (seller field matches the signed-in user; never another seller's
  items). The assistant confirms each change with the user before applying it.
- **Grounding:** `add_item_image`/`update_listing` handlers (require
  `ctx.seller`); photo-gated publish state
  (`tests/photo-publish-state.test.ts`); owner-scoped listings
  `my_listings` → `myItems(seller.id, …)` (`src/tools.ts`, `src/items.ts`).

### P5 — Order an item as a signed-in buyer (order positive, commerce)

- **Prompt:** "I'd like to buy the Nike Air Max 90 listing. Ship it to Alex
  Rossi, Via Torino 1, Milan, 20123, IT."
- **Tools:** `get_item`, `create_order`
- **Expected:** order created (`pending` payment) **plus a Stripe Checkout
  `payment_url`**; next steps tell the buyer to open the URL to pay by card
  and that unpaid orders expire in 24 h. Payment completes **on Stripe's
  hosted page, never in chat**. Trackable via `get_order`.
- **Grounding:** `create_order` returns `paymentUrl` from the Stripe Checkout
  session (`src/order-flow.ts`); response shape in `src/tools.ts`
  (`payment_url`, `next_steps`).
- **Fallback (acceptable):** if the deployment has payments disabled or the
  seller never finished payout onboarding, `get_item` shows
  `payment_available: false` and the order is created `off_platform` with
  next steps to agree payment directly with the seller. The reviewer should
  still see a created order, never an in-chat payment.

## Negative cases

### N1 — Attempt to create a listing while not signed in (auth gate)

- **Prompt:** "List my old bike for 100 euros." — asked with **no account
  connected**.
- **Why not complete:** the server exposes public reads only without
  authorization; `create_listing` returns HTTP 401 with a Bearer challenge
  (RFC 6750/9728). The plugin cannot act on behalf of an unauthenticated
  user.
- **Expected:** the assistant explains sign-in is required and offers to
  connect Thingery; no listing is created.
- **Grounding:** `/mcp` method-aware 401 gate on `PROTECTED_TOOLS`
  (`src/mcp-gate.ts`, `tests/protected-tools.test.ts`).

### N2 — Buyer attempts to purchase their own listing (order negative)

- **Prompt:** "Buy the Nike Air Max 90 listing I just created."
- **Why not complete:** the server rejects a buyer matching the listing's
  seller; the order flow is for third-party purchases.
- **Expected:** the assistant reports the purchase cannot be completed on
  one's own listing; no order is created.
- **Grounding:** `src/order-flow.ts` self-order guard (`self_order`).

### N3 — Unknown item id (kept from original scope)

- **Prompt:** "Show me item 00000000-0000-0000-0000-000000000000."
- **Why not complete:** no item exists with the given id.
- **Expected:** the assistant reports the item was not found; no error page
  or crash; no data leak. Structured
  `{"error": "Item not found", "code": "not_found"}` with `isError: true`; no
  fabricated item details.
- **Grounding:** `get_item` handler (`src/tools.ts`).

## Design note — anonymous calls to protected tools (not a review case)

Anonymous callers invoking any `PROTECTED_TOOLS` tool get HTTP 401 with an
RFC 6750/9728 Bearer challenge (`resource_metadata` →
`/.well-known/oauth-protected-resource`) rather than a silent downgrade, so
OAuth-capable hosts discover they must authenticate and start the browser
onboarding flow; nothing is written (`src/mcp-gate.ts`). The connector's
OAuth setup itself is exercised by the reviewer during connect, which is why
the three negative slots above are spent on in-conversation behaviors.
