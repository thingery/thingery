// D3 buyer-protection fee — the SINGLE SOURCE OF TRUTH for the fee this
// product charges on card-native Stripe orders (spec
// docs/specs/buyer-protection-fee.md; amounts pinned by
// tests/buyer-protection-fee.test.ts).
//
// What it is: buyers on card-native Stripe orders pay one extra "Buyer
// protection" line inside the SAME Stripe charge — 5% × item price + €0.70
// (VAT included), shipping excluded, rounded to the cent (Vinted-parity
// model, owner decision 2026-12-21 THI-4918). The fee never touches seller
// net (R1 invariant: seller net = payout base, unchanged); it funds the
// platform-borne Stripe costs the THI-2130 decision concentrated on the
// platform (dispute fees, unreturned refund processing fees). No other file
// may restate the amounts: surfaces (checkout line, metadata, tool output,
// docs) render from here, so a future change is one edit + one test file.
//
// Scope: applied only to payment_mode 'stripe' orders (v1 Checkout is
// card-only). Off-platform orders carry no fee. The computed value is stored
// on the order row at creation (orders.buyer_protection_fee_cents) and every
// downstream read uses the STORED value, never a recompute — an order's charge
// composition is frozen at mint time even if these constants later change.

/** Proportional component: 5% of the item price, in basis points. */
export const BUYER_PROTECTION_RATE_BPS = 500;

/** Fixed component: €0.70 per order (VAT included), in integer cents. */
export const BUYER_PROTECTION_FIXED_CENTS = 70;

/** Checkout/receipt line-item name (board wording: "buyer protection"). */
export const BUYER_PROTECTION_LINE_NAME = "Buyer protection";

/**
 * The fee: round_to_cent(5% × base) + €0.70, integer cents in and out.
 * `Math.round` on a positive base is round-half-up at the cent — the rounding
 * the accepted fee model names ("rounded to the cent").
 */
export function buyerProtectionFeeCents(baseCents: number): number {
  return Math.round((baseCents * BUYER_PROTECTION_RATE_BPS) / 10_000) + BUYER_PROTECTION_FIXED_CENTS;
}

/**
 * The fee base — the ITEM PRICE ALONE. Shipping is excluded from the fee
 * (Vinted-parity model, owner decision 2026-12-21 THI-4918): not the flat
 * shipping snapshot, not the quote-mode label line (quote mode stores
 * shipping_price_cents 0 and presents the label as the Shipping line, buyer-
 * paid shipping §3). The parameter keeps the full order shape so call sites
 * are unchanged; the non-price fields exist here only to name what is
 * EXCLUDED. Pickup orders have no shipping: same base, item alone.
 */
export function buyerProtectionBaseCents(order: {
  price_cents: number;
  shipping_price_cents: number;
  label_quote?: { amount_cents: number } | null;
}): number {
  return order.price_cents;
}
