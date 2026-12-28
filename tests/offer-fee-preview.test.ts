// Offer buyer-protection fee preview (THI-6217): the pure derivation behind
// buyer_protection_fee_cents on offer payloads — priced on the OFFER amount
// through src/fees.ts, present exactly when the order the offer produces is a
// card ('stripe') order. DB-free; the tool/route wiring is exercised in
// tests/offers-tools.test.ts and tests/offers-web-routes.test.ts.

import { describe, expect, it } from "vitest";
import { buyerProtectionBaseCents, buyerProtectionFeeCents } from "../src/fees.js";
import { offerFeePreview } from "../src/offers.js";

const open = { cardOnlyMode: false, stripePaymentsEnabled: true, sellerCountryAllowlist: null };
const cardOnly = { cardOnlyMode: true, stripePaymentsEnabled: true, sellerCountryAllowlist: new Set(["IT", "ES"]) };
const ready = { seller_payout_ready: true, seller_stripe_country: "IT" };

describe("offerFeePreview", () => {
  it("prices the fee on the offer amount via src/fees.ts (5% + €0.70)", () => {
    const preview = offerFeePreview(open, { amount_cents: 8500, ...ready });
    expect(preview).toEqual({ buyer_protection_fee_cents: 495 });
    expect(preview.buyer_protection_fee_cents).toBe(
      buyerProtectionFeeCents(buyerProtectionBaseCents({ price_cents: 8500, shipping_price_cents: 0 })),
    );
  });

  it("absent when the order would be off_platform: payments unconfigured or seller not payout-ready", () => {
    expect(offerFeePreview({ ...open, stripePaymentsEnabled: false }, { amount_cents: 8500, ...ready })).toEqual({});
    expect(offerFeePreview(open, { amount_cents: 8500, seller_payout_ready: false, seller_stripe_country: null })).toEqual({});
  });

  it("card-only: present on the stripe channel, absent on every blocker", () => {
    expect(offerFeePreview(cardOnly, { amount_cents: 8500, ...ready })).toEqual({ buyer_protection_fee_cents: 495 });
    expect(offerFeePreview(cardOnly, { amount_cents: 8500, seller_payout_ready: true, seller_stripe_country: "US" })).toEqual({});
    expect(offerFeePreview(cardOnly, { amount_cents: 8500, seller_payout_ready: false, seller_stripe_country: "IT" })).toEqual({});
    expect(offerFeePreview({ ...cardOnly, stripePaymentsEnabled: false }, { amount_cents: 8500, ...ready })).toEqual({});
  });

  it("an existing order wins: its stored fee on a stripe order, absent on an off_platform one", () => {
    // Stored value, not a recompute — the order's charge composition is frozen at mint.
    expect(
      offerFeePreview(open, {
        amount_cents: 8500, ...ready, order_payment_mode: "stripe", order_buyer_protection_fee_cents: 480,
      }),
    ).toEqual({ buyer_protection_fee_cents: 480 });
    expect(
      offerFeePreview(open, {
        amount_cents: 8500, ...ready, order_payment_mode: "off_platform", order_buyer_protection_fee_cents: 0,
      }),
    ).toEqual({});
    // Seller lost payout readiness after the order minted: the order still carries its fee.
    expect(
      offerFeePreview(open, {
        amount_cents: 8500, seller_payout_ready: false, seller_stripe_country: null,
        order_payment_mode: "stripe", order_buyer_protection_fee_cents: 495,
      }),
    ).toEqual({ buyer_protection_fee_cents: 495 });
  });
});
