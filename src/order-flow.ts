// Buyer-facing order flow (spec THI-3 rev 2 §2/§4.1/§4.2 + rev 3 §11.2) —
// PR-4: create_order, get_order, cancel_order. State changes go through the
// PR-2 transition core (src/orders.ts): the only direct write here is the
// order's own creation (#1), which reserves the item with the same
// conditional-UPDATE protocol (WHERE status='active' — 0 rows means a racing
// buyer won, never a double reservation; the partial unique index
// one_live_order_per_item backs it up).
//
// Money never moves here except refunds on stripe-mode cancellation (#8/#11),
// which use the PR-3 Stripe module's refund:{order_id} idempotency key and
// RECONCILE-don't-recreate on replay (THI-8 F3). The F2 paid-check refuses
// to cancel a paid-but-webhook-pending order instead of stranding money.

import { partyDisplayName } from "./display-names.js";
import { pool } from "./db.js";
import type { OrderRow, OrderStatus } from "./orders.js";
import { randomUUID } from "node:crypto";
import { applyTransition, IllegalTransitionError, settleNothingDueRefund } from "./orders.js";
import { orderFlowConfig, type OrderFlowConfig } from "./config.js";
import { cardReadySql, firstSalesEnabled, lockFirstSales, sellerCountrySql } from "./first-sales.js";
import { fireLabelRefundHook } from "./label-void.js";
import { buyerProtectionBaseCents as buyerProtectionBase, buyerProtectionFeeCents as buyerProtectionFee } from "./fees.js";
import { RateLimiter } from "./rate-limit.js";
import { logSecurityEvent } from "./security-events.js";
import { trackOrderCreated } from "./posthog-events.js";
import { AddressSuggestedError, verifyOrderAddress, type ShippingVerificationRecord } from "./address-verification.js";
import {
  getSellerDefaultOrigin,
  resolveShippingQuote,
  type ShippingQuoteOutcome, listingParcel } from "./shipping-quotes.js";
import {
  createCheckoutSession,
  createRefundForOrder,
  chargeTotalCents,
  expireCheckoutSession,
  expireCheckoutSessionStrict,
  getCheckoutPaymentStatus,
  getCheckoutSessionState,
  getStripe,
} from "./stripe.js";
// THI-3706 P3-d (spec §5.2): the PayPal-direct pay arm — the ONE predicate
// (§5.4 single source of truth) and the deep-link minter. Pure module, no I/O.
import { paypalDirectOrderability, paypalMeLink, type PaypalDirectConfig } from "./paypal-direct.js";

export class OrderFlowError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "OrderFlowError";
  }
}

/** Validated by the tool layer's zod schema (F16); unknown keys rejected there. */
export interface ShippingAddress {
  name: string;
  line1: string;
  line2?: string;
  city: string;
  postal_code: string;
  country: string;
}

export type {
  ShippingVerificationRecord,
  OrderVerificationOutcome,
} from "./address-verification.js";

export type OrderView = OrderRow & {
  item_title: string;
  payment_url: string | null;
  /** THI-3706 P3-d: names the payment arm behind payment_url — present only
   *  for an offered PayPal-direct pay step, absent otherwise (payload stays
   *  byte-identical when the flag is off; JSON.stringify drops undefined). */
  payment_channel?: "paypal_direct";
  /** Party names as the counterparty may see them; only single-order reads carry them. */
  buyer_display_name?: string;
  seller_display_name?: string;
};

export interface CreateOrderInput {
  buyerId: string;
  itemId: string;
  shippingAddress?: ShippingAddress;
  paymentMode?: "stripe" | "off_platform";
  /** Buyer's choice after a correction was offered (PR3 wires it into
   *  create_order's input). Only "keep_original" exists today. */
  verificationChoice?: "keep_original";
  /** THI-6255: the keep_original choice above was made FOR the buyer (offer
   *  acceptance has no one to ask), not by them. A kept suggestion is then
   *  stored with awaiting_buyer: true, in the order INSERT itself, so the
   *  buyer can still resolve it while the order is unpaid. No effect on any
   *  other verification outcome; direct orders never pass it. */
  verificationUnprompted?: boolean;
  /** Offer handoff (price-offers spec §Order handoff): the agreed offer
   *  price snapshotted into orders.price_cents instead of the listed price.
   *  Shipping resolution, fees and every other order-machine read consume
   *  the stored orders.price_cents and are unchanged. Direct orders never
   *  pass it — absent ⇒ byte-identical legacy behavior. */
  priceOverrideCents?: number;
}

/** payments configured deployment-wide AND seller payout-ready (§11.2). */
export async function sellerPayoutReady(
  sellerId: string,
  db: Pick<typeof pool, "query"> = pool,
): Promise<boolean> {
  const { rows } = await db.query<{ ready: boolean }>(
    "SELECT (stripe_account_id IS NOT NULL AND stripe_onboarded_at IS NOT NULL) AS ready FROM sellers WHERE id = $1",
    [sellerId],
  );
  return rows[0]?.ready === true;
}

/** THI-1625 B-1: payout-gate details for create_order — readiness plus the
 *  connected account's payout country (D4 allowlist input; NULL for legacy
 *  accounts until Stripe delivers their next account event). Kept separate
 *  from sellerPayoutReady (chat/sellers call that one) so its contract is
 *  untouched. */
interface SellerPayoutGate {
  ready: boolean;
  country: string | null;
}

/** `sale` asks about one sale: a seller still within their first sales
 *  (src/first-sales.ts) is then ready for it. Without it the answer is about
 *  the payout account alone. */
export async function sellerPayoutGate(
  sellerId: string,
  db: Pick<typeof pool, "query"> = pool,
  sale?: { priceCents: number; currency: string },
): Promise<SellerPayoutGate> {
  if (sale && firstSalesEnabled()) {
    const { rows } = await db.query<{ ready: boolean; country: string | null }>(
      `SELECT ${cardReadySql("s", { priceCents: "$2::int", currency: "$3::text" })} AS ready,
              ${sellerCountrySql("s")} AS country
         FROM sellers s WHERE s.id = $1`,
      [sellerId, sale.priceCents, sale.currency],
    );
    return { ready: rows[0]?.ready === true, country: rows[0]?.country ?? null };
  }
  const { rows } = await db.query<{ ready: boolean; country: string | null }>(
    "SELECT (stripe_account_id IS NOT NULL AND stripe_onboarded_at IS NOT NULL) AS ready, stripe_account_country AS country FROM sellers WHERE id = $1",
    [sellerId],
  );
  return { ready: rows[0]?.ready === true, country: rows[0]?.country ?? null };
}

/** THI-4087 (spec §3.1): the seller settings slice the PayPal-direct arm
 *  reads — the same three columns createOrder's offer block and getOrderView's
 *  pay-step read. Mask input only: never a payload member. */
export interface SellerPayPalDirectSettings {
  paypal_me_username: string | null;
  paypal_me_country: string | null;
  paypal_commercial_attested_at: Date | null;
}

export async function sellerPayPalDirectSettings(
  sellerId: string,
  db: Pick<typeof pool, "query"> = pool,
): Promise<SellerPayPalDirectSettings | null> {
  const { rows } = await db.query<SellerPayPalDirectSettings>(
    "SELECT paypal_me_username, paypal_me_country, paypal_commercial_attested_at FROM sellers WHERE id = $1",
    [sellerId],
  );
  return rows[0] ?? null;
}

/** THI-4087 (spec §3.1): the arm input for the shared card-only gate — the
 *  ONE pure predicate (paypal-direct.ts §5.4) evaluated against the seller's
 *  LIVE settings and the listing currency. Fields stay optional: rows that
 *  didn't select the PayPal columns carry undefined and fail the predicate,
 *  exactly like the non-card-only branch. False for every falsy input; the
 *  caller decides whether to spend the SELECT (flag-gated). */
export function paypalEligibleFor(
  cfg: PaypalDirectConfig,
  settings:
    | {
        paypal_me_username?: string | null;
        paypal_me_country?: string | null;
        paypal_commercial_attested_at?: Date | null;
      }
    | null
    | undefined,
  currency: string | null | undefined,
): boolean {
  return (
    !!settings &&
    paypalDirectOrderability(cfg, {
      username: settings.paypal_me_username,
      paypalCountry: settings.paypal_me_country,
      attestedAt: settings.paypal_commercial_attested_at,
      currency,
    })
  );
}

/** THI-1625 B-2 (thi1611 spec §B2): why card payment cannot happen for a
 *  listing under CARD_ONLY_MODE. One source of truth for every surface —
 *  create_order refusals, get_item flags, publish warnings,
 *  get_payout_setup, and the chat order preview — so a preview can never
 *  contradict an execute (THI-1788 advisory). Fixed precedence:
 *  payments_not_configured → seller_not_payout_ready →
 *  seller_country_not_allowed (D4) → free_item_not_orderable (D5). */
export type CardOnlyBlockReason =
  | "payments_not_configured"
  | "seller_not_payout_ready"
  | "seller_country_not_allowed";

/** Every card-only blocker incl. the item-price one (D5). */
export type CardOnlyOrderabilityReason = CardOnlyBlockReason | "free_item_not_orderable";

/** Payments-side blocker only (price-independent): lets get_payout_setup
 *  explain the seller's own payout gap without knowing any item price. */
export function cardOnlyPaymentsBlocker(
  cfg: Pick<OrderFlowConfig, "stripePaymentsEnabled" | "sellerCountryAllowlist">,
  input: { payoutReady: boolean; country: string | null },
): CardOnlyBlockReason | null {
  if (!cfg.stripePaymentsEnabled) return "payments_not_configured";
  if (!input.payoutReady) return "seller_not_payout_ready";
  if (
    cfg.sellerCountryAllowlist !== null &&
    (input.country === null || !cfg.sellerCountryAllowlist.has(input.country.trim().toUpperCase()))
  ) {
    return "seller_country_not_allowed";
  }
  return null;
}

export interface CardOnlyOrderability {
  orderable: boolean;
  /** First blocker in fixed precedence; null iff orderable. */
  reason: CardOnlyOrderabilityReason | null;
  /** THI-4087 (spec §3.1): the payable channel when orderable — "stripe"
   *  (protected platform card charge) or "paypal_direct" (buyer pays the
   *  seller's PayPal.me directly). null iff refused. Consumers derive payment
   *  availability as channel === "stripe", so orderable can never imply
   *  stripe-payable (I1) and the channel is server-derived, never buyer input
   *  (I2). */
  channel: "stripe" | "paypal_direct" | null;
}

/** THI-4087 (spec §3.1): total precedence. 1) Stripe blocker, absent ⇒ D5
 *  price-0 then the stripe channel. 2) Blocker present AND the PayPal-direct
 *  arm passes ⇒ D5 fires BEFORE the arm (I4 — the arm never revives a free
 *  item), then the paypal_direct channel. 3) Blocker present, arm not
 *  eligible ⇒ refused with the blocker reason, unchanged. Flag off ⇒
 *  paypalEligible=false everywhere ⇒ output byte-identical to the pre-arm
 *  gate. One shared predicate for every surface (I3, THI-1788). */
export function cardOnlyOrderability(
  cfg: Pick<OrderFlowConfig, "stripePaymentsEnabled" | "sellerCountryAllowlist">,
  input: { priceCents: number; payoutReady: boolean; country: string | null; paypalEligible?: boolean },
): CardOnlyOrderability {
  const paymentsBlocker = cardOnlyPaymentsBlocker(cfg, input);
  if (!paymentsBlocker) {
    if (input.priceCents === 0) {
      return { orderable: false, reason: "free_item_not_orderable", channel: null };
    }
    return { orderable: true, reason: null, channel: "stripe" };
  }
  if (input.paypalEligible === true) {
    if (input.priceCents === 0) {
      return { orderable: false, reason: "free_item_not_orderable", channel: null };
    }
    return { orderable: true, reason: null, channel: "paypal_direct" };
  }
  return { orderable: false, reason: paymentsBlocker, channel: null };
}

/** The buyer-paid shipping quote for a Stripe shipping order (spec §1–§2) —
 *  ONE call shape for order creation and for a pre-payment address change
 *  (THI-6255), so both price the same parcel the same way. Never throws:
 *  every unmet condition, and even a code bug, is flat mode with a reason. */
async function quoteStripeShipping(
  cfg: OrderFlowConfig,
  orderId: string,
  listing: { seller_id: string; currency: string } & Parameters<typeof listingParcel>[0],
  buyerAddress: ShippingAddress | undefined,
): Promise<ShippingQuoteOutcome> {
  const sellerOrigin = await getSellerDefaultOrigin(listing.seller_id);
  try {
    return await resolveShippingQuote({
      paymentMode: "stripe",
      fulfillment: "shipping",
      orderCurrency: listing.currency,
      ...listingParcel(listing),
      buyerAddress: (buyerAddress ?? {}) as Record<string, unknown>,
      sellerOrigin,
      easypostEnabled: cfg.shippingEnabled,
      labelMaxCostCents: cfg.labelMaxCostCents,
      quoteTimeoutMs: cfg.shippingQuoteTimeoutMs,
    });
  } catch (e) {
    // resolveShippingQuote contains every provider outcome; this catch is
    // defense in depth — an exceptional bug still cannot fail the order.
    console.error(`[order ${orderId}] shipping quote threw unexpectedly — flat fallback: ${(e as Error).message}`);
    return { mode: "flat", reason: "quote_failed" };
  }
}

// Quote-path rate limit (spec docs/specs/order-create-rate-limit.md): every
// create_order call costs a live carrier shipment creation (the buyer-paid
// quote probe) plus a Stripe Checkout session, and the quote outcome is a
// validity oracle for carrier-side address/point validation — so the entry
// point gets a per-account brake, same token-bucket as the sibling limiters
// (ordermsg 20/h, quote_shipping 20/h; this path is strictly more expensive).
// In-memory and per process (single-instance v1 posture, src/rate-limit.ts);
// the cap is a constant, not env — the review names no knob.
export const ORDER_CREATE_PER_BUYER_PER_HOUR = 10;
export const orderCreateLimiter = new RateLimiter(ORDER_CREATE_PER_BUYER_PER_HOUR, 60 * 60_000);

export async function createOrder(
  input: CreateOrderInput,
  // Test seam: same injectable-default pattern as sendOrderMessage; callers
  // in production pass nothing and share the module-global bucket.
  limiter: RateLimiter = orderCreateLimiter,
): Promise<{ order: OrderView; paymentUrl: string | null }> {
  // First thing, before any I/O: a rejected call spends no DB read, no
  // reservation, no provider shipment, no checkout session. Fail-closed
  // over-count (the fulfillment quota precedent): a call that later fails
  // validation (not_found / self_order / item_unavailable) has still spent
  // its slot — never under-counting. Key is the resolved account id, so the
  // MCP buyer token and the chat tool-loop share one bucket per identity;
  // unauthenticated callers are refused at the tool/auth layer and never
  // reach this function.
  if (!limiter.allow(`createorder:acct:${input.buyerId}`)) {
    logSecurityEvent({ type: "rate_limit", route: "/mcp" }, { sellerId: input.buyerId });
    throw new OrderFlowError(
      "rate_limited",
      `Order creation limit reached (${ORDER_CREATE_PER_BUYER_PER_HOUR} per hour per account). Try again later.`,
    );
  }
  const cfg = orderFlowConfig();
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const item = await db.query(
      "SELECT id, seller_id, title, price_cents, shipping_price_cents, currency, shipping_tier, weight_grams, dimensions_mm FROM items WHERE id = $1",
      [input.itemId],
    );
    const row = item.rows[0];
    // THI-3122 PR 4 (spec §3.1, fail-closed): a listing our availability
    // engine has hidden (verify/delisted — sold at the source shop, or under
    // first-signal verification) is not orderable, exactly like a deleted
    // one: "Item not found.", before any reservation or payment step, with no
    // reason leak. items.status stays untouched (availability is a side
    // table), so this check is what keeps a stale cached id from buying an
    // already-sold item; it re-rows inside the same transaction as the
    // reservation, so a relist landing mid-order races the fence, not the
    // sale.
    const availability = await db.query<{ hidden: string | null }>(
      `SELECT a.status AS hidden FROM item_availability a
        WHERE a.item_id = $1 AND a.status IN ('verify','delisted')`,
      [input.itemId],
    );
    if (
      !row ||
      availability.rows[0]?.hidden != null ||
      (await db.query("SELECT status FROM items WHERE id = $1", [input.itemId])).rows[0].status === "deleted"
    ) {
      throw new OrderFlowError("not_found", "Item not found.");
    }
    if (row.seller_id === input.buyerId) {
      throw new OrderFlowError("self_order", "Sellers cannot order their own item.");
    }
    // Offer handoff: the agreed price replaces the listed price for this
    // order only — the listing itself is untouched (a rejected/failed offer
    // order frees the item at its original listed price).
    const salePriceCents = input.priceOverrideCents ?? row.price_cents;

    // F8 — abuse caps before reserving anything.
    const pending = await db.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM orders WHERE buyer_id = $1 AND status = 'pending'",
      [input.buyerId],
    );
    if (pending.rows[0].n >= cfg.maxPendingOrdersPerBuyer) {
      throw new OrderFlowError(
        "too_many_pending_orders",
        `You already have ${pending.rows[0].n} pending orders (cap ${cfg.maxPendingOrdersPerBuyer}). Pay or cancel one first.`,
      );
    }
    const cooldown = await db.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM orders
       WHERE item_id = $1 AND buyer_id = $2 AND status = 'cancelled'
         AND updated_at > now() - ($3 || ' minutes')::interval`,
      [input.itemId, input.buyerId, String(cfg.reorderCooldownMinutes)],
    );
    if (cooldown.rows[0].n > 0) {
      throw new OrderFlowError(
        "reorder_cooldown",
        `You cancelled an order on this item less than ${cfg.reorderCooldownMinutes} minutes ago; please wait before reordering.`,
      );
    }

    // Payment mode resolution (§11.2): default stripe when available, else
    // off_platform; an explicit 'stripe' where unavailable is an error.
    //
    // THI-1625 B-1 (card-only mode, thi1611 spec §B2): with CARD_ONLY_MODE
    // on, this deployment never creates a NEW off_platform order — an
    // explicit request is refused (off_platform_disabled), the fallback is
    // stripe-only, and every refusal names a machine-readable reason
    // (payments_not_configured / seller_not_payout_ready /
    // seller_country_not_allowed / free_item_not_orderable). Price-0 items
    // are refused outright (D5: a card cannot apply). Existing off_platform
    // orders are untouched — the gate is at creation only. Flag off ⇒
    // byte-for-byte today's behavior (self-hosters keep off-platform mode).
    await lockFirstSales(row.seller_id, db);
    const payout = await sellerPayoutGate(row.seller_id, db, {
      priceCents: salePriceCents,
      currency: row.currency,
    });
    // THI-4087 (spec §3.1): the PayPal-direct arm's eligibility is precomputed
    // from the seller's LIVE settings via the ONE pure predicate — fetched
    // only when both flags are on. Flag off ⇒ paypalEligible=false ⇒ the gate
    // is byte-identical to the pre-arm behavior (OQ1: one SELECT, zero
    // external calls added to order creation).
    const paypalSettings =
      cfg.cardOnlyMode && cfg.paypalDirectEnabled
        ? await sellerPayPalDirectSettings(row.seller_id, db)
        : null;
    // B-2: the same predicate that powers every orderability surface drives
    // the refusals here — preview and execute can never disagree.
    const cardOnly = cfg.cardOnlyMode
      ? cardOnlyOrderability(cfg, {
          priceCents: salePriceCents,
          payoutReady: payout.ready,
          country: payout.country,
          paypalEligible: paypalEligibleFor(cfg, paypalSettings, row.currency),
        })
      : null;
    // THI-4087 (Security F1): under card-only the mode consumes the gate's
    // channel ONLY — an orderable item is stripe-payable iff the channel says
    // "stripe"; the arm channel derives off_platform (I1: orderable never
    // implies stripe-payable, I2: the channel is server-derived). The old
    // `paymentsAvailable ? "stripe" : "off_platform"` derivation is retired
    // here. Non-card-only derivation unchanged.
    const derivedStripe = cardOnly
      ? cardOnly.channel === "stripe"
      : cfg.stripePaymentsEnabled && payout.ready;
    const mode = input.paymentMode ?? (derivedStripe ? "stripe" : "off_platform");
    if (cardOnly) {
      if (salePriceCents === 0) {
        throw new OrderFlowError(
          "free_item_not_orderable",
          "Free items cannot be ordered with card payment on this deployment.",
        );
      }
      if (input.paymentMode === "off_platform") {
        throw new OrderFlowError(
          "off_platform_disabled",
          "This deployment accepts card payment only for new orders; payment_mode 'off_platform' is disabled.",
        );
      }
      if (!cardOnly.orderable) {
        throw new OrderFlowError(
          cardOnly.reason!,
          cardOnly.reason === "payments_not_configured"
            ? "Stripe payments are not configured on this deployment; nothing is orderable."
            : cardOnly.reason === "seller_not_payout_ready"
              ? "The seller has not completed payout onboarding; this item is not orderable yet."
              : "The seller's payout country is not enabled for card orders on this deployment.",
        );
      }
      // THI-4087 (Security F2, spec §3.1): explicit "stripe" must match the
      // derived channel (I2). On an arm-channel item there is no card route —
      // refused machine-readably BEFORE any order row is written (§8.3a).
      // Every refused-gate branch above fires first, so unchanged refusal
      // behavior is preserved exactly.
      if (input.paymentMode === "stripe" && cardOnly.channel === "paypal_direct") {
        throw new OrderFlowError(
          "stripe_unavailable_for_item",
          "This seller cannot take card payment on this deployment; the order is only possible via the seller's PayPal-direct payment link.",
        );
      }
    } else if (mode === "stripe" && !derivedStripe) {
      throw new OrderFlowError(
        cfg.stripePaymentsEnabled ? "seller_not_payout_ready" : "payments_not_configured",
        cfg.stripePaymentsEnabled
          ? "The seller has not completed payout onboarding; order with payment_mode 'off_platform'."
          : "Stripe payments are not configured on this deployment; order with payment_mode 'off_platform'.",
      );
    }

    // Fulfillment: local-tier items are pickup-only; everything else ships
    // and requires an address (validated at the tool boundary, F16).
    const fulfillment = row.shipping_tier === "local" ? "pickup" : "shipping";
    if (fulfillment === "shipping" && !input.shippingAddress) {
      throw new OrderFlowError("shipping_address_required", "This item ships — provide shipping_address (name, line1, city, postal_code, country).");
    }

    // Order-time address verification (docs/specs/order-address-verification.md):
    // one advisory Sendcloud address validation BEFORE the reservation, inside this
    // transaction. An offered correction throws AddressSuggestedError — the
    // catch below rolls back having touched NOTHING (no reservation, no order
    // row, no payment clock), so the item stays buyable. Any provider problem
    // resolves to not_checked and the order proceeds exactly as before the
    // rollout. address_id orders (saved addresses, THI-910) never hit this
    // gate: the input does not exist yet, and that rollout will copy the
    // saved address's stored verification instead of re-checking.
    let shippingVerification: ShippingVerificationRecord | null = null;
    if (fulfillment === "shipping" && input.shippingAddress) {
      const outcome = await verifyOrderAddress({
        accountId: input.buyerId,
        address: input.shippingAddress,
        ...(input.verificationChoice !== undefined ? { choice: input.verificationChoice } : {}),
      });
      if (outcome.kind === "suggested") {
        throw new AddressSuggestedError({
          status: "suggested",
          suggestion: outcome.suggestion,
          checked_at: outcome.checkedAt,
        });
      }
      shippingVerification = outcome.kind === "record" ? outcome.record : null;
      if (
        input.verificationUnprompted &&
        shippingVerification?.status === "suggested" &&
        "kept" in shippingVerification
      ) {
        shippingVerification = { ...shippingVerification, awaiting_buyer: true };
      }
    }

    // #1 create_order: conditional reservation — 0 rows = racing buyer won.
    const reserved = await db.query(
      "UPDATE items SET status = 'reserved', updated_at = now() WHERE id = $1 AND status = 'active'",
      [input.itemId],
    );
    if (reserved.rowCount !== 1) {
      throw new OrderFlowError("item_unavailable", "Item is no longer available (just reserved, sold, or removed).");
    }

    const deadline = new Date(Date.now() + cfg.paymentDeadlineHours * 3600_000);
    let paymentUrl: string | null = null;
    // THI-3706 P3-d: set only when the PayPal-direct arm is offered (§5.2).
    let paymentChannel: "paypal_direct" | undefined = undefined;
    let order: OrderRow | undefined;
    try {
      const inserted = await db.query<OrderRow>(
        `INSERT INTO orders (item_id, seller_id, buyer_id, status, payment_mode, price_cents,
           shipping_price_cents, currency, fulfillment, shipping_address, payment_deadline,
           shipping_verification)
         VALUES ($1, $2, $3, 'pending', $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb) RETURNING *`,
        [
          input.itemId, row.seller_id, input.buyerId, mode, salePriceCents,
          fulfillment === "pickup" ? 0 : row.shipping_price_cents, row.currency,
          fulfillment, JSON.stringify(input.shippingAddress ?? {}), deadline,
          shippingVerification === null ? null : JSON.stringify(shippingVerification),
        ],
      );
      order = inserted.rows[0];
    } catch (err) {
      // one_live_order_per_item partial unique index: a racing writer got
      // here first despite the reservation (belt and braces).
      if ((err as { code?: string }).code === "23505") {
        throw new OrderFlowError("item_unavailable", "Item is no longer available.");
      }
      throw err;
    }
    await db.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_type, actor_id, reason)
       VALUES ($1, 'transition', NULL, 'pending', 'buyer', $2, 'create_order')`,
      [order.id, input.buyerId],
    );

    // PayPal-direct pay arm (THI-3706 P3-d, spec §5.2 + §3 answer 2): the
    // channel is server-derived at creation and durably recorded — never a
    // buyer decision, the input schema gains nothing. After the mode resolved
    // to off_platform and before commit: if the ONE predicate passes for the
    // seller, insert one offer row in THIS transaction (dedupe_key UNIQUE,
    // ON CONFLICT DO NOTHING — per-order idempotent, Security verdict Q5) and
    // mint the deep link render-time-only from the stored row (no link is
    // ever persisted). No refusal path: an ineligible seller's off_platform
    // order behaves byte-for-byte as today, and with the flag off this whole
    // block is skipped before any query is spent (O5).
    if (mode === "off_platform" && cfg.paypalDirectEnabled) {
      const paypal = await db.query<{
        paypal_me_username: string | null;
        paypal_me_country: string | null;
        paypal_commercial_attested_at: Date | null;
      }>(
        "SELECT paypal_me_username, paypal_me_country, paypal_commercial_attested_at FROM sellers WHERE id = $1",
        [row.seller_id],
      );
      const settings = paypal.rows[0];
      if (
        settings &&
        paypalDirectOrderability(cfg, {
          username: settings.paypal_me_username,
          paypalCountry: settings.paypal_me_country,
          attestedAt: settings.paypal_commercial_attested_at,
          currency: row.currency,
        })
      ) {
        await db.query(
          `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, payload, dedupe_key)
           VALUES ($1, 'payment_channel_offered', 'system', 'paypal_direct', $2::jsonb, $3)
           ON CONFLICT (dedupe_key) DO NOTHING`,
          [
            order.id,
            JSON.stringify({ channel: "paypal_direct", currency: "EUR" }),
            `paypal_offer:${order.id}`,
          ],
        );
        // The buyer's exact total, always derived from the stored order row
        // (pickup orders store shipping 0 at insert) — never client input.
        paymentUrl = paypalMeLink(settings.paypal_me_username!, order.price_cents + order.shipping_price_cents);
        paymentChannel = "paypal_direct";
      }
    }

    // Buyer-paid shipping quote (spec §1–§2): decided once, here, inside the
    // same transaction that created the order — the same
    // external-call-in-transaction precedent as the Stripe call below.
    // Quoting can never fail an order: every unmet condition (and, by the
    // caller's own catch, even a code bug) lands the order in flat mode with
    // a named reason. Events carry amounts and reasons only — never address
    // data (§1, PII minimization).
    let labelQuoteAmountCents = 0;
    if (mode === "stripe" && fulfillment === "shipping") {
      const outcome = await quoteStripeShipping(cfg, order.id, row, input.shippingAddress);
      if (outcome.mode === "label_quote") {
        // §3: quote mode supersedes the flat amount — it is not charged, not
        // in the payout base, and the charge/refund helpers read the split
        // straight off the row afterwards.
        await db.query(
          "UPDATE orders SET label_quote = $2::jsonb, shipping_price_cents = 0 WHERE id = $1",
          [order.id, JSON.stringify(outcome.quote)],
        );
        order = { ...order, label_quote: outcome.quote, shipping_price_cents: 0 };
        labelQuoteAmountCents = outcome.quote.amount_cents;
        await db.query(
          `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
           VALUES ($1, 'label_quote_created', 'system', NULL, 'buyer_paid_quote', $2::jsonb)`,
          [order.id, JSON.stringify({ carrier: outcome.quote.carrier, amount_cents: outcome.quote.amount_cents })],
        );
      } else {
        await db.query(
          `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
           VALUES ($1, 'label_quote_fallback', 'system', NULL, $2, $3::jsonb)`,
          [order.id, outcome.reason, JSON.stringify({ reason: outcome.reason })],
        );
      }
    }

    if (mode === "stripe") {
      const stripe = getStripe();
      if (!stripe) throw new OrderFlowError("payments_not_configured", "Stripe payments are not configured on this deployment.");
      // D3 buyer-protection fee (spec docs/specs/buyer-protection-fee.md): computed ONCE here via the
      // single-source constants module, persisted on the row in the same
      // statement that records the checkout session, and rendered by the
      // session as ONE extra line inside THIS charge. The base is the item
      // price alone — shipping (flat or quote-mode label line) is excluded
      // from the fee (owner decision 2026-12-21 THI-4918). Off_platform never
      // reaches this branch and
      // keeps the column default 0. R1: the payout base below is untouched —
      // the fee never reaches seller net.
      const buyerProtectionFeeCents = buyerProtectionFee(buyerProtectionBase(order));
      const session = await createCheckoutSession(
        {
          orderId: order.id,
          // The order's STORED price, never the listing's: an offer order
          // snapshots the agreed price (priceOverrideCents), and the webhook
          // accepts the session only when it totals chargeTotalCents(order).
          item: { title: row.title, currency: row.currency, price_cents: order.price_cents },
          shippingPriceCents: order.shipping_price_cents,
          labelQuoteAmountCents: labelQuoteAmountCents,
          buyerProtectionFeeCents,
          expiresAt: deadline,
          baseUrl: (process.env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/$/, ""),
        },
        stripe,
      );
      await db.query(
        "UPDATE orders SET checkout_session_id = $2, buyer_protection_fee_cents = $3 WHERE id = $1",
        [order.id, session.id, buyerProtectionFeeCents],
      );
      order = { ...order, checkout_session_id: session.id, buyer_protection_fee_cents: buyerProtectionFeeCents };
      paymentUrl = session.url;
    }

    await db.query("COMMIT");
    // THI-4905: opt-in PostHog order_created — fire-and-forget, gated on
    // POSTHOG_API_KEY; fixed shape { payment_mode, price_cents } (the order
    // row's item price), distinct_id = seller UUID (docs/metrics.md). Emitted
    // only after COMMIT succeeded, so a failed order is never counted.
    trackOrderCreated(order.seller_id, mode, order.price_cents);
    return {
      order: {
        ...order,
        item_title: row.title,
        payment_url: paymentUrl,
        ...(paymentChannel ? { payment_channel: paymentChannel } : {}),
      },
      paymentUrl,
    };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
}

/** Buyer or seller only — outsiders get not_found (no existence leak). */
export async function getOrderView(orderId: string, viewerId: string): Promise<OrderView | null> {
  // The emails are mask input only and are dropped before the view is built.
  // THI-3706 P3-d: the same single read also fetches the PayPal-direct offer
  // row (LEFT JOIN on the unique dedupe_key'd event — at most one) and the
  // seller's PayPal settings, so the pay arm resolves in ONE round trip.
  // The seller columns are mask input too: destructured out below, they never
  // ride the returned view (exposure invariant, spec §5.1).
  const { rows } = await pool.query<
    OrderRow & {
      item_title: string;
      buyer_name: string;
      buyer_email: string | null;
      seller_name: string;
      seller_email: string | null;
      paypal_offer: string | null;
      paypal_me_username: string | null;
      paypal_me_country: string | null;
      paypal_commercial_attested_at: Date | null;
    }
  >(
    `SELECT o.*, i.title AS item_title,
            b.display_name AS buyer_name, b.email AS buyer_email,
            s.display_name AS seller_name, s.email AS seller_email,
            oe.id AS paypal_offer,
            s.paypal_me_username, s.paypal_me_country, s.paypal_commercial_attested_at
     FROM orders o
     JOIN items i ON i.id = o.item_id
     JOIN sellers b ON b.id = o.buyer_id
     JOIN sellers s ON s.id = o.seller_id
     LEFT JOIN order_events oe ON oe.order_id = o.id AND oe.event_type = 'payment_channel_offered'
     WHERE o.id = $1 AND (o.buyer_id = $2 OR o.seller_id = $2)`,
    [orderId, viewerId],
  );
  if (!rows[0]) return null;
  const {
    buyer_name, buyer_email, seller_name, seller_email,
    // PayPal mask inputs (THI-3706 P3-d): read for the pay-arm predicate only,
    // dropped here — the username/link never ride any order view (spec §5.1).
    paypal_offer, paypal_me_username, paypal_me_country, paypal_commercial_attested_at,
    ...order
  } = rows[0];

  let paymentUrl: string | null = null;
  let paymentChannel: "paypal_direct" | undefined = undefined;
  if (order.status === "pending" && order.payment_mode === "stripe" && order.checkout_session_id) {
    const stripe = getStripe();
    if (stripe) {
      const session = await stripe.checkout.sessions.retrieve(order.checkout_session_id).catch(() => null);
      paymentUrl = session?.url ?? null;
    }
  } else if (
    order.status === "pending" &&
    order.payment_mode === "off_platform" &&
    paypal_offer != null
  ) {
    // PayPal-direct pay arm (THI-3706 P3-d, spec §5.2 item 2): an offered
    // pending off_platform order carries the minted deep link when the ONE
    // predicate passes against the seller's LIVE settings — a seller clearing
    // their handle (or a flag/country flip) degrades the field back to null
    // silently, never errors. Viewer audience is the existing buyer-or-seller
    // WHERE above — Security verdict THI-3709 Q1 (binding): parity with
    // today's Stripe payment_url exposure, payment_channel rides the same
    // audience. Flag off ⇒ the predicate is false for every input ⇒ fields
    // stay null/absent, payload byte-identical (O5).
    const cfg = orderFlowConfig();
    if (
      paypalDirectOrderability(cfg, {
        username: paypal_me_username,
        paypalCountry: paypal_me_country,
        attestedAt: paypal_commercial_attested_at,
        currency: order.currency,
      })
    ) {
      paymentUrl = paypalMeLink(paypal_me_username!, order.price_cents + order.shipping_price_cents);
      paymentChannel = "paypal_direct";
    }
  }
  return {
    ...order,
    payment_url: paymentUrl,
    ...(paymentChannel ? { payment_channel: paymentChannel } : {}),
    buyer_display_name: partyDisplayName(buyer_name, buyer_email),
    seller_display_name: partyDisplayName(seller_name, seller_email),
  };
}

/** Checkout-session URL lookup for the order capability page (spec
 *  docs/specs/order-page-pay-step.md, THI-1605). READ-ONLY reuse of the exact
 *  retrieval getOrderView performs for get_order's payment_url — no minting,
 *  no transitions, no rails change: the session pays the order once and
 *  Stripe itself enforces that. The caller (orderReturnPage) has already
 *  resolved the order by its UUID capability, the same trust that grants
 *  status visibility, so no viewer check happens here. Null for anything not
 *  a retrievable live session: null/empty id, Stripe kill switch, retrieve
 *  error, or an expired session (url is null past expiry) — the page renders
 *  today's status-only body in every one of those cases. */
export async function getPayableCheckoutUrl(sessionId: string | null): Promise<string | null> {
  if (!sessionId) return null;
  const stripe = getStripe();
  if (!stripe) return null;
  const session = await stripe.checkout.sessions.retrieve(sessionId).catch(() => null);
  return session?.url ?? null;
}

export const ORDER_ROLES = ["buyer", "seller", "both"] as const;
export type OrderRole = (typeof ORDER_ROLES)[number];

export const MAX_ORDER_LIST_LIMIT = 100;

const ROLE_PREDICATES: Record<OrderRole, string> = {
  buyer: "o.buyer_id = $1",
  seller: "o.seller_id = $1",
  both: "(o.buyer_id = $1 OR o.seller_id = $1)",
};

export type OrderListEntry = Pick<
  OrderRow,
  | "id" | "item_id" | "buyer_id" | "status" | "payment_mode" | "price_cents" | "shipping_price_cents" | "currency"
  | "fulfillment" | "carrier" | "tracking_code" | "label_url" | "label_quote" | "payment_deadline" | "dispute_deadline"
  | "status_changed_at" | "created_at" | "updated_at" | "shipping_verification"
  | "buyer_protection_fee_cents"
> & {
  item_title: string;
  buyer_display_name: string;
  seller_display_name: string;
  /** The newest message of the order's thread, whoever sent it; null on an empty thread. */
  last_message: { preview: string; sender_role: "buyer" | "seller"; created_at: Date } | null;
  /** Counterparty messages newer than the viewer's own read position. */
  unread_messages: number;
};

/** Enough for one line of a conversation list; the thread has the full text. */
export const MESSAGE_PREVIEW_CHARS = 140;

/** A list row as queried; the emails are mask input only and never leave this module. */
type OrderListRow = Omit<OrderListEntry, "buyer_display_name" | "seller_display_name" | "last_message"> & {
  buyer_name: string; buyer_email: string | null; seller_name: string; seller_email: string | null;
  last_preview: string | null; last_sender_role: "buyer" | "seller" | null; last_message_at: Date | null;
};

function toOrderListEntry(row: OrderListRow): OrderListEntry {
  const {
    buyer_name, buyer_email, seller_name, seller_email,
    last_preview, last_sender_role, last_message_at, ...order
  } = row;
  return {
    ...order,
    buyer_display_name: partyDisplayName(buyer_name, buyer_email),
    seller_display_name: partyDisplayName(seller_name, seller_email),
    last_message:
      last_preview !== null && last_sender_role && last_message_at
        ? { preview: last_preview, sender_role: last_sender_role, created_at: last_message_at }
        : null,
  };
}

/**
 * The account's orders, newest first. Columns are listed explicitly so the
 * shipping address and payment-processor references never leave the database
 * on a bulk read. The cursor is the last order id of the previous page: its
 * (created_at, id) is immutable, so a page boundary survives new orders and
 * status changes, and looking it up party-scoped means another account's order
 * id cannot be used to probe that order's position. buyer_id rides for the
 * shipping_verification visibility rule (buyer-owned list entries may carry
 * the kept suggestion; seller-owned ones never do).
 *
 * The page is cut first, so thread lookups run once per returned order and
 * never over the account's whole history. The unread count reads only the
 * viewer's own marker: the other party's position is never selected (no read
 * receipts, spec docs/specs/order-reads-and-party-names.md).
 */
export async function listOrdersForAccount(params: {
  accountId: string;
  role: OrderRole;
  status?: OrderStatus;
  limit: number;
  cursor?: string;
}): Promise<{ orders: OrderListEntry[]; nextCursor: string | null }> {
  const { accountId, role, status = null, cursor = null } = params;
  const limit = Math.min(Math.max(params.limit, 1), MAX_ORDER_LIST_LIMIT);
  const { rows } = await pool.query<OrderListRow>(
    `WITH page AS (
     SELECT o.id, o.item_id, o.buyer_id, o.seller_id, o.status, o.payment_mode, o.price_cents, o.shipping_price_cents, o.currency,
            o.fulfillment, o.carrier, o.tracking_code, o.label_url, o.label_quote, o.payment_deadline, o.dispute_deadline,
            o.status_changed_at, o.created_at, o.updated_at, o.shipping_verification, o.buyer_protection_fee_cents, i.title AS item_title
     FROM orders o JOIN items i ON i.id = o.item_id
     WHERE ${ROLE_PREDICATES[role]}
       AND ($2::text IS NULL OR o.status = $2)
       AND ($3::uuid IS NULL OR (o.created_at, o.id) < (
         SELECT c.created_at, c.id FROM orders c
         WHERE c.id = $3 AND (c.buyer_id = $1 OR c.seller_id = $1)
       ))
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT $4
     )
     SELECT page.id, page.item_id, page.buyer_id, page.status, page.payment_mode, page.price_cents,
            page.shipping_price_cents, page.currency, page.fulfillment, page.carrier, page.tracking_code,
            page.label_url, page.label_quote, page.payment_deadline, page.dispute_deadline,
            page.status_changed_at, page.created_at, page.updated_at, page.shipping_verification,
            page.buyer_protection_fee_cents, page.item_title,
            b.display_name AS buyer_name, b.email AS buyer_email,
            s.display_name AS seller_name, s.email AS seller_email,
            newest.preview AS last_preview, newest.sender_role AS last_sender_role,
            newest.created_at AS last_message_at,
            (SELECT COUNT(*)::int FROM order_messages m
             WHERE m.order_id = page.id AND m.sender_id <> $1
               AND m.created_at > COALESCE((
                 SELECT seen.created_at FROM order_reads r
                 JOIN order_messages seen ON seen.id = r.last_read_message_id
                 WHERE r.order_id = page.id AND r.reader_account_id = $1
               ), '-infinity'::timestamptz)) AS unread_messages
     FROM page
     JOIN sellers b ON b.id = page.buyer_id
     JOIN sellers s ON s.id = page.seller_id
     LEFT JOIN LATERAL (
       SELECT left(m.body, ${MESSAGE_PREVIEW_CHARS}) AS preview, m.sender_role, m.created_at
       FROM order_messages m WHERE m.order_id = page.id
       ORDER BY m.created_at DESC, m.id DESC LIMIT 1
     ) newest ON true
     ORDER BY page.created_at DESC, page.id DESC`,
    // One extra row reveals whether another page exists.
    [accountId, status, cursor, limit + 1],
  );
  if (rows.length === 0 && cursor && !(await isOrderParty(cursor, accountId))) {
    throw new OrderFlowError("invalid_cursor", "Unknown cursor — pass next_cursor from a previous my_orders result.");
  }
  const orders = rows.slice(0, limit).map(toOrderListEntry);
  return { orders, nextCursor: rows.length > limit ? orders[orders.length - 1].id : null };
}

async function isOrderParty(orderId: string, accountId: string): Promise<boolean> {
  const { rows } = await pool.query(
    "SELECT 1 FROM orders WHERE id = $1 AND (buyer_id = $2 OR seller_id = $2)",
    [orderId, accountId],
  );
  return rows.length > 0;
}

// sold: paid (#2) or payment confirmed (#24), so the seller must ship now.
// label_issued: tracking is recorded but no carrier has scanned the parcel
// (#10 is carrier-only), so a relabel or a #23 tracking correction can still
// need the address. Every other state is either before payment, in carrier
// custody, frozen by a dispute or finished. A won chargeback (#22r) restores
// sold/label_issued, which re-enables disclosure through this same check.
const SELLER_SHIPPING_ADDRESS_STATUSES: readonly OrderStatus[] = ["sold", "label_issued"];

/**
 * The one place shipping_address may be released to a counterparty: the
 * order's own seller, on a shipped order, only while there is something to
 * ship and, off-platform, only after the buyer agreed for this order.
 * Returns null otherwise.
 */
export function shippingAddressForSeller(
  order: Pick<OrderRow, "seller_id" | "status" | "fulfillment" | "shipping_address" | "payment_mode" | "shipping_address_shared_at">,
  viewerId: string,
): OrderRow["shipping_address"] | null {
  if (order.seller_id !== viewerId) return null;
  if (order.fulfillment !== "shipping") return null;
  if (!SELLER_SHIPPING_ADDRESS_STATUSES.includes(order.status)) return null;
  if (needsBuyerAddressConsent(order) && !order.shipping_address_shared_at) return null;
  return order.shipping_address;
}

/** What a buyer-paid label will be bought with: the parcel and the seller's own address, both as
 *  stored on the quote. Seller only, while the label can still be bought. The quote's sender email
 *  and the buyer's destination are never part of it. */
export function labelBasisForSeller(
  order: Pick<OrderRow, "seller_id" | "status" | "label_quote">,
  viewerId: string,
) {
  if (order.seller_id !== viewerId || order.status !== "sold" || !order.label_quote) return null;
  const { origin, weight_grams, dimensions_mm } = order.label_quote;
  return {
    from_address: {
      name: origin.name,
      line1: origin.line1,
      ...(origin.line2 ? { line2: origin.line2 } : {}),
      city: origin.city,
      postal_code: origin.postal_code,
      country: origin.country,
    },
    weight_grams,
    dimensions_mm,
  };
}

// Stripe verifies payment before an order reaches sold. Off-platform, sold only
// records the seller's own claim (#24), so it cannot be what releases the address.
function needsBuyerAddressConsent(order: Pick<OrderRow, "payment_mode">): boolean {
  return order.payment_mode !== "stripe";
}

/** shipping_verification serialized for one viewer (spec §5a property-level
 *  authorization). status + checked_at are verification metadata — both
 *  parties, every result. The kept suggestion is the buyer's own data:
 *  buyer-side always; seller-side only under the exact address-release rule
 *  (shippingAddressForSeller), and never on list surfaces (my_orders carries
 *  metadata only — no order state, no consent state, no new disclosure
 *  channel). null = not_checked, omit the field. */
type VerificationMeta = {
  status: ShippingVerificationRecord["status"];
  checked_at: string;
  /** Provider-prefixed reason code (unverified only) — additive, value-free;
   *  the tools.ts description stays true: status and checked_at, plus the
   *  reason code when there is one. */
  reason?: string;
};
/** The buyer's prompt view of a kept suggestion nobody asked them about
 *  (THI-6255): the stored record plus the address the order ships to now. */
type AwaitingBuyerVerification = Extract<ShippingVerificationRecord, { kept: true }> & { current: ShippingAddress };
export function shippingVerificationFor(
  order: Pick<OrderRow, "buyer_id" | "shipping_verification">,
  viewerId: string,
  surface: "list",
): ShippingVerificationRecord | AwaitingBuyerVerification | VerificationMeta | null;
export function shippingVerificationFor(
  order: Pick<
    OrderRow,
    | "buyer_id" | "shipping_verification" | "seller_id" | "status" | "fulfillment"
    | "shipping_address" | "payment_mode" | "shipping_address_shared_at"
  >,
  viewerId: string,
  surface: "order",
): ShippingVerificationRecord | AwaitingBuyerVerification | VerificationMeta | null;
export function shippingVerificationFor(
  order:
    | Pick<OrderRow, "buyer_id" | "shipping_verification">
    | Pick<
        OrderRow,
        | "buyer_id" | "shipping_verification" | "seller_id" | "status" | "fulfillment"
        | "shipping_address" | "payment_mode" | "shipping_address_shared_at"
      >,
  viewerId: string,
  surface: "list" | "order",
): ShippingVerificationRecord | AwaitingBuyerVerification | VerificationMeta | null {
  const record = order.shipping_verification;
  if (!record) return null;
  const meta: VerificationMeta = {
    status: record.status,
    checked_at: record.checked_at,
    ...(record.status === "unverified" && record.reason !== undefined ? { reason: record.reason } : {}),
  };
  // THI-6255: awaiting_buyer is a prompt for the buyer, not address data. It
  // leaves storage only for the buyer, on the single-order surface, while the
  // order is still pending (the only state the choice can be acted on) — the
  // seller never sees it, even where the address-release rule hands over the
  // kept suggestion, and list surfaces carry nothing new.
  const { awaiting_buyer: awaitingBuyer, ...settled } = record as ShippingVerificationRecord & { awaiting_buyer?: true };
  if (order.buyer_id === viewerId) {
    const promptable = surface === "order" && (order as Pick<OrderRow, "status">).status === "pending";
    if (!awaitingBuyer || !promptable) return settled as ShippingVerificationRecord;
    // The prompt shows both addresses side by side. `current` is the buyer's
    // own stored address, derived here (never stored in the record) and bound
    // to the marker: same viewer, same surface, same state — gone with it.
    const current = (order as Pick<OrderRow, "shipping_address">).shipping_address as unknown as ShippingAddress;
    return { ...(record as Extract<ShippingVerificationRecord, { kept: true }>), current };
  }
  if (surface === "list") return meta;
  return shippingAddressForSeller(order as Parameters<typeof shippingAddressForSeller>[0], viewerId)
    ? (settled as ShippingVerificationRecord)
    : meta;
}

export type ShippingAddressConsent =
  | { status: "granted"; granted_at: Date }
  | { status: "awaiting_buyer"; next_step: string };

const AWAITING_CONSENT_NEXT_STEP = {
  buyer:
    "The seller has marked this order paid but cannot see your address. Ask the buyer whether to share it; " +
    "call share_shipping_address only if they agree.",
  seller:
    "The buyer has not agreed to share their address yet. It appears in shipping_address once they do; " +
    "you cannot grant this yourself.",
};

/**
 * What an order party is told about address consent. Null when consent does
 * not apply: Stripe-mode and pickup orders, and states where it cannot lead to
 * a release. Never carries the address itself.
 */
export function shippingAddressConsent(
  order: Pick<OrderRow, "seller_id" | "buyer_id" | "status" | "fulfillment" | "payment_mode" | "shipping_address_shared_at">,
  viewerId: string,
): ShippingAddressConsent | null {
  if (viewerId !== order.seller_id && viewerId !== order.buyer_id) return null;
  if (order.fulfillment !== "shipping" || !needsBuyerAddressConsent(order)) return null;
  if (order.shipping_address_shared_at) return { status: "granted", granted_at: order.shipping_address_shared_at };
  if (!SELLER_SHIPPING_ADDRESS_STATUSES.includes(order.status)) return null;
  return {
    status: "awaiting_buyer",
    next_step: AWAITING_CONSENT_NEXT_STEP[viewerId === order.buyer_id ? "buyer" : "seller"],
  };
}

function consentClosedError(status: OrderStatus): OrderFlowError {
  return new OrderFlowError(
    "invalid_state",
    `This order is ${status}. The address can be shared only once the seller has confirmed payment and ` +
      "before the parcel is with the carrier (sold or label_issued).",
  );
}

/**
 * Records the buyer's agreement to show the seller this order's address.
 * Not offered in `pending`: agreeing after the seller's payment claim is what
 * lets the buyer check that claim first. Replaying it is a no-op.
 */
export async function shareShippingAddress(orderId: string, buyerId: string): Promise<OrderRow> {
  const buyerOrder = async () =>
    (await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1 AND buyer_id = $2", [orderId, buyerId])).rows[0];

  const order = await buyerOrder();
  if (!order) throw new OrderFlowError("not_found", "Order not found.");
  if (!needsBuyerAddressConsent(order)) {
    throw new OrderFlowError("not_applicable", "Stripe-mode orders need no address consent: payment is verified.");
  }
  if (order.fulfillment !== "shipping") {
    throw new OrderFlowError("not_applicable", "Pickup orders have no shipping address to share.");
  }
  if (order.shipping_address_shared_at) return order;
  if (!SELLER_SHIPPING_ADDRESS_STATUSES.includes(order.status)) throw consentClosedError(order.status);

  // One statement, so consent and its audit row cannot diverge. The WHERE
  // repeats the status check because a racing transition can land after the
  // read above; IS NULL keeps a concurrent replay to a single event.
  await pool.query(
    `WITH shared AS (
       UPDATE orders SET shipping_address_shared_at = now()
       WHERE id = $1 AND buyer_id = $2 AND status = ANY($3::text[]) AND shipping_address_shared_at IS NULL
       RETURNING id, buyer_id
     )
     INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason)
     SELECT id, 'shipping_address_shared', 'buyer', buyer_id::text, 'share_shipping_address' FROM shared`,
    [orderId, buyerId, SELLER_SHIPPING_ADDRESS_STATUSES],
  );

  const current = await buyerOrder();
  if (!current) throw new OrderFlowError("not_found", "Order not found.");
  if (!current.shipping_address_shared_at) throw consentClosedError(current.status);
  return current;
}

/** Stripe refuses a Checkout session that expires in under 30 minutes; a
 *  replacement session ends at the order's unchanged payment deadline, so
 *  minting one needs this much of the window left (margin for the call). */
const SESSION_REPLACE_MIN_WINDOW_MS = 35 * 60_000;

const PAYMENT_UNDER_WAY = "Payment for this order is already under way; the address can no longer be changed here.";

/** A fresh Checkout session for a pending card order whose stored session is
 *  being superseded. Per-attempt idempotency key (a shared key would replay a
 *  session an earlier attempt already expired), and the session is read back
 *  and must be open before anyone relies on it. */
async function mintReplacementSession(
  stripe: NonNullable<ReturnType<typeof getStripe>>,
  order: Pick<OrderRow, "id" | "currency" | "price_cents" | "buyer_protection_fee_cents" | "payment_deadline"> & { item_title: string },
  amounts: { shippingPriceCents: number; labelQuoteAmountCents: number },
  supersededSessionId: string,
): Promise<string> {
  if (!order.payment_deadline || order.payment_deadline.getTime() - Date.now() < SESSION_REPLACE_MIN_WINDOW_MS) {
    throw new OrderFlowError(
      "payment_window_closing",
      "Too little of the payment window is left to prepare a new payment for this order; place a new offer.",
    );
  }
  const session = await createCheckoutSession(
    {
      orderId: order.id,
      item: { title: order.item_title, currency: order.currency, price_cents: order.price_cents },
      shippingPriceCents: amounts.shippingPriceCents,
      labelQuoteAmountCents: amounts.labelQuoteAmountCents,
      // The stored fee: the item price is not what changes here.
      buyerProtectionFeeCents: order.buyer_protection_fee_cents,
      expiresAt: order.payment_deadline,
      baseUrl: (process.env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/$/, ""),
      replacement: { sessionId: supersededSessionId, attempt: randomUUID() },
    },
    stripe,
  );
  if ((await getCheckoutSessionState(session.id, stripe)) !== "open") {
    // Nobody will ever point an order at this session: do not leave it payable.
    await expireCheckoutSession(session.id, stripe); // best-effort
    throw new OrderFlowError("inconsistent_state", "The new payment session is not payable; nothing was changed. Try again.");
  }
  return session.id;
}

/**
 * The buyer answers a carrier address suggestion that an offer acceptance
 * kept on their behalf (THI-6255; the record carries awaiting_buyer). Only
 * while the order is pending and unpaid, in ONE transaction that holds the
 * order row lock.
 *
 * keep — clears the marker; address and amounts untouched.
 * use  — ships to the suggestion: address + verification (suggested/accepted,
 *        original check time), a fresh shipping quote for the new address
 *        (same call as order creation), and — on card orders — a NEW
 *        Checkout session for the new total.
 *
 * Card orders, both choices: the stored session is read first. Payment under
 * way or unreadable refuses (order_already_paid) and nothing changes. A dead
 * (expired, unpaid) stored session — an earlier attempt expired it and then
 * failed to save — is repaired with a fresh session, or the request refuses
 * with the marker intact: an answer is never recorded on an unpayable order.
 *
 * Money safety on `use` with a live session: the replacement is created
 * first, then the old session is expired STRICTLY, and only then is the row
 * written. Stripe expires only `open` sessions and an expired session can
 * never be paid, so either the old session is dead and the row moves to the
 * new session and totals, or it was paid/unclear — then the replacement is
 * expired, the transaction rolls back and the order is exactly as it was. A
 * payment can therefore never settle an order whose address or amounts
 * differ from what that payment's session charged. Events carry amounts and
 * reasons only.
 */
export async function resolveShippingSuggestion(input: {
  orderId: string;
  buyerId: string;
  choice: "use" | "keep";
}): Promise<void> {
  const cfg = orderFlowConfig();
  const db = await pool.connect();
  // A replacement session that exists while the old one is still payable:
  // if nothing gets committed it must be expired again (see the catch).
  let orphanReplacementId: string | null = null;
  try {
    await db.query("BEGIN");
    const found = await db.query<
      OrderRow & {
        item_title: string; listing_shipping_price_cents: number;
        shipping_tier: string; weight_grams: number | null; dimensions_mm: string | null;
      }
    >(
      `SELECT o.*, i.title AS item_title, i.shipping_price_cents AS listing_shipping_price_cents,
              i.shipping_tier, i.weight_grams, i.dimensions_mm
         FROM orders o JOIN items i ON i.id = o.item_id
        WHERE o.id = $1
          FOR UPDATE OF o`,
      [input.orderId],
    );
    const order = found.rows[0];
    // Buyer only — the seller (and everyone else) gets the same not_found.
    if (!order || order.buyer_id !== input.buyerId) throw new OrderFlowError("not_found", "Order not found.");
    if (order.status !== "pending") {
      throw new OrderFlowError("order_not_pending", "This order is no longer awaiting payment; its address can no longer be changed here.");
    }
    const record = order.shipping_verification;
    if (!record || record.status !== "suggested" || !("kept" in record) || record.awaiting_buyer !== true) {
      throw new OrderFlowError("no_pending_suggestion", "This order has no address suggestion waiting for your answer.");
    }
    const previousTotalCents = chargeTotalCents(order);

    // Card orders: is the stored session still able to take the payment?
    let stripe: ReturnType<typeof getStripe> = null;
    let storedSessionOpen = false;
    if (order.payment_mode === "stripe") {
      stripe = getStripe();
      if (!stripe) throw new OrderFlowError("payments_not_configured", "Stripe payments are not configured on this deployment.");
      if (!order.checkout_session_id) {
        throw new OrderFlowError("inconsistent_state", "Pending card order has no checkout session; refusing to change it.");
      }
      const state = await getCheckoutSessionState(order.checkout_session_id, stripe);
      if (state === "paid_or_unclear") throw new OrderFlowError("order_already_paid", PAYMENT_UNDER_WAY);
      storedSessionOpen = state === "open";
    }

    if (input.choice === "keep") {
      // Same address, same amounts. Only a dead session needs a successor.
      let checkoutSessionId = order.checkout_session_id;
      if (stripe && !storedSessionOpen) {
        checkoutSessionId = await mintReplacementSession(
          stripe, order,
          { shippingPriceCents: order.shipping_price_cents, labelQuoteAmountCents: order.label_quote?.amount_cents ?? 0 },
          order.checkout_session_id!,
        );
      }
      await db.query(
        `UPDATE orders SET shipping_verification = shipping_verification - 'awaiting_buyer', checkout_session_id = $2, updated_at = now()
          WHERE id = $1`,
        [order.id, checkoutSessionId],
      );
      await db.query(
        `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
         VALUES ($1, 'shipping_suggestion_resolved', 'buyer', $2, 'keep', $3::jsonb)`,
        [order.id, input.buyerId, JSON.stringify({ total_cents: previousTotalCents })],
      );
      await db.query("COMMIT");
      return;
    }

    const address = record.suggestion;
    const accepted: ShippingVerificationRecord = { status: "suggested", accepted: true, checked_at: record.checked_at };
    let labelQuote = order.label_quote;
    let shippingPriceCents = order.shipping_price_cents;
    let checkoutSessionId = order.checkout_session_id;

    if (stripe) {
      const outcome = await quoteStripeShipping(cfg, order.id, order, address);
      if (outcome.mode === "label_quote") {
        labelQuote = outcome.quote;
        shippingPriceCents = 0; // §3: quote mode supersedes the flat amount
        await db.query(
          `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
           VALUES ($1, 'label_quote_created', 'system', NULL, 'buyer_paid_quote', $2::jsonb)`,
          [order.id, JSON.stringify({ carrier: outcome.quote.carrier, amount_cents: outcome.quote.amount_cents })],
        );
      } else {
        // Flat mode. An order that was already flat keeps its snapshot; one
        // leaving quote mode stored 0 there, so the listing's flat price —
        // what order creation would snapshot today — is the only source.
        if (order.label_quote) shippingPriceCents = order.listing_shipping_price_cents;
        labelQuote = null;
        await db.query(
          `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
           VALUES ($1, 'label_quote_fallback', 'system', NULL, $2, $3::jsonb)`,
          [order.id, outcome.reason, JSON.stringify({ reason: outcome.reason })],
        );
      }

      // New session first (the buyer has no URL to it yet), then kill the old
      // one; only a dead old session lets the row move.
      const replacementId = await mintReplacementSession(
        stripe, order,
        { shippingPriceCents, labelQuoteAmountCents: labelQuote?.amount_cents ?? 0 },
        order.checkout_session_id!,
      );
      if (storedSessionOpen) {
        orphanReplacementId = replacementId;
        if (!(await expireCheckoutSessionStrict(order.checkout_session_id!, stripe))) {
          throw new OrderFlowError("order_already_paid", PAYMENT_UNDER_WAY);
        }
        // The old session is dead: the replacement is now the order's only
        // payable session and is left alone even if the commit below fails —
        // the next answer finds the dead stored session and repairs it.
        orphanReplacementId = null;
      }
      checkoutSessionId = replacementId;
    }

    await db.query(
      `UPDATE orders SET shipping_address = $2::jsonb, shipping_verification = $3::jsonb, label_quote = $4::jsonb,
              shipping_price_cents = $5, checkout_session_id = $6, updated_at = now()
        WHERE id = $1`,
      [
        order.id, JSON.stringify(address), JSON.stringify(accepted),
        labelQuote === null ? null : JSON.stringify(labelQuote), shippingPriceCents, checkoutSessionId,
      ],
    );
    await db.query(
      `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
       VALUES ($1, 'shipping_suggestion_resolved', 'buyer', $2, 'use', $3::jsonb)`,
      [
        order.id, input.buyerId,
        JSON.stringify({
          previous_total_cents: previousTotalCents,
          total_cents: chargeTotalCents({ ...order, label_quote: labelQuote, shipping_price_cents: shippingPriceCents }),
        }),
      ],
    );
    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    // The old session is still payable and the row still points at it: the
    // replacement must not stay payable next to it.
    if (orphanReplacementId) await expireCheckoutSession(orphanReplacementId);
    throw err;
  } finally {
    db.release();
  }
}

export async function cancelOrder(orderId: string, actorId: string, reason?: string): Promise<OrderRow> {
  const { rows } = await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order || (order.buyer_id !== actorId && order.seller_id !== actorId)) {
    throw new OrderFlowError("not_found", "Order not found.");
  }
  const actorType = actorId === order.buyer_id ? "buyer" : "seller";

  if (order.status === "pending" && order.payment_mode === "stripe") {
    // F2 paid-check: never cancel a paid-but-webhook-pending order.
    if (!order.checkout_session_id) return applyTransition({ orderId, trigger: "cancel_order", actor: { type: actorType, id: actorId }, reason });
    const status = await getCheckoutPaymentStatus(order.checkout_session_id);
    if (status === "paid" || status === "processing" || status === "unknown") {
      await pool.query(
        `INSERT INTO order_events (order_id, event_type, actor_type, actor_id, reason, payload)
         VALUES ($1, 'unexpected_payment', 'system', NULL, 'cancel refused: checkout session paid/unclear', $2::jsonb)`,
        [orderId, JSON.stringify({ payment_status: status })],
      );
      throw new OrderFlowError(
        "order_already_paid",
        "Payment already went through (webhook catching up). Let it settle; after delivery you can open_dispute if needed.",
      );
    }
    await expireCheckoutSession(order.checkout_session_id); // best-effort
  }

  if ((order.status === "sold" || order.status === "label_issued") && order.payment_mode === "stripe") {
    // #8/#11 — refund first under refund:{order_id} idempotency (F3), then
    // transition; a replayed cancel retrieves the same refund instead of
    // creating a second one. refund_confirmed (#21) lands via the PR-6 webhook.
    if (!order.payment_intent_id) {
      throw new OrderFlowError("inconsistent_state", "Paid order missing payment intent; refusing to refund blindly.");
    }
    const stripe = getStripe();
    if (!stripe) throw new OrderFlowError("payments_not_configured", "Stripe payments are not configured on this deployment.");
    // §6 cancel policy: a platform label bought for this order is the
    // buyer's (procured with their money) — the line stays out of the
    // refund; with no label bought the full charge goes back.
    const refund = await createRefundForOrder(order, order.payment_intent_id, stripe, "exclude_label");
    // B1 (THI-1013): a zero remainder (free item + bought label, the C1
    // clamp) settles with no refund_id — the cancel transition still fires,
    // and the unwind completes inline (no charge.refunded webhook can come
    // for a refund that was never created).
    const next = await applyTransition({
      orderId, trigger: "cancel_order", actor: { type: actorType, id: actorId }, reason,
      ...(refund.id ? { sets: { refund_id: refund.id } } : {}),
    });
    // D4 (label-void spec rev 10): the #11 exit from label_issued leaves a
    // live carrier label behind — recover its postage best-effort through
    // the shared registry. Fail-visible (R7): never blocks or rethrows into
    // the cancel; the buyer's Stripe refund above is already committed.
    if (order.status === "label_issued") await fireLabelRefundHook(order, `carrier_refund:${order.id}`);
    return (await settleNothingDueRefund(next, refund)) ?? next;
  }

  // #3 / #8b / #11b — off_platform twins and stripe pre-payment cancel.
  try {
    const next = await applyTransition({ orderId, trigger: "cancel_order", actor: { type: actorType, id: actorId }, reason });
    // THI-6255: the row was read unlocked above, so an address change that
    // committed in between may have swapped the Checkout session. Whatever
    // session the cancelled order ends up with must not stay payable.
    if (
      order.status === "pending" && order.payment_mode === "stripe" &&
      next.checkout_session_id && next.checkout_session_id !== order.checkout_session_id
    ) {
      await expireCheckoutSession(next.checkout_session_id); // best-effort
    }
    // D4 — #11b (label_issued → cancelled, off_platform): same hook. #3/#8b
    // have no live platform label (label_purchase is NULL on pending/sold
    // rows) and the hook's R8 null gate returns without provider calls.
    if (order.status === "label_issued") await fireLabelRefundHook(order, `carrier_refund:${order.id}`);
    return next;
  } catch (err) {
    if (err instanceof IllegalTransitionError) {
      throw new OrderFlowError("invalid_transition", err.message);
    }
    throw err;
  }
}
