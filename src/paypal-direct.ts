// PayPal direct payments (THI-3706 P2 spec §5.2): the PURE half of the
// PayPal-direct slice — link minting + the single orderability predicate.
// No I/O, no env reads, no DB: every input arrives as an argument so preview
// surfaces (get_item flag, settings readiness) and the execute surface
// (create_order offer) can never disagree (§5.4 "single source of truth",
// THI-1788 parity discipline).
//
// The env half (PAYPAL_DIRECT_ENABLED / PAYPAL_SELLER_COUNTRIES parsing +
// boot logs) lives in src/config.ts, mirroring the SELLER_MANUAL_PAYOUTS /
// SELLER_COUNTRY_ALLOWLIST siblings.
//
// Inert by default: with the deployment flag off the predicate is false for
// every input, so no surface consumes this module's outputs at all (O5 —
// flag-off deployments stay byte-identical; the code default never flips).

/** PayPal.me handle charset: PayPal's own username rules (P1 spike §2) —
 *  1–20 chars of ASCII letters/digits. The charset is also a security
 *  property: it excludes every URL-significant character (`/ . ? # @ %`),
 *  so a handle can never escape its path segment or smuggle a scheme/query
 *  into the minted deep link (Security verdict THI-3709 finding 1). The
 *  settings route (P3-b) enforces this at write time; this regex is the one
 *  shared definition. */
export const PAYPAL_ME_USERNAME_RE = /^[A-Za-z0-9]{1,20}$/;

/**
 * Mint a paypal.me deep link for `username` charging exactly `amountCents`
 * (EUR). Dot notation, always two decimals, always the `EUR` suffix — the
 * suffix pins the request currency regardless of the seller's PayPal account
 * default (spec §5.2, deterministic control). The amount is always derived
 * server-side from the stored order row; never from client input.
 *
 * Examples: 5 → `https://paypal.me/u/0.05EUR`, 1234567 → `https://paypal.me/u/12345.67EUR`.
 */
export function paypalMeLink(username: string, amountCents: number): string {
  return `https://paypal.me/${username}/${(amountCents / 100).toFixed(2)}EUR`;
}

/** The config slice `paypalDirectOrderability` reads: the two env-derived
 *  deployment values (parsed in src/config.ts). Structural — callers pass
 *  their own config object without depending on this module. Empty
 *  `paypalSellerCountries` means INERT (nothing enabled), never unrestricted —
 *  the deliberate semantic difference from the sibling restriction list. */
export interface PaypalDirectConfig {
  /** PAYPAL_DIRECT_ENABLED — the kill switch. */
  paypalDirectEnabled: boolean;
  /** PAYPAL_SELLER_COUNTRIES — uppercased ISO 3166-1 alpha-2 enablement set. */
  paypalSellerCountries: ReadonlySet<string>;
}

/** The seller/order slice the predicate reads. All nullable: the seller
 *  settings columns start NULL (P3-b schema) and an order's currency is
 *  whatever the listing carried. `attestedAt` is the DB's
 *  `paypal_commercial_attested_at` (pg surfaces TIMESTAMPTZ as Date). */
export interface PaypalDirectOrderInput {
  /** Seller's attested PayPal account country (already trim+uppercase from
   *  the settings writer; membership is checked as stored). */
  paypalCountry: string | null | undefined;
  /** Seller's stored PayPal.me handle (as entered; presence only here — the
   *  charset is enforced at write time by PAYPAL_ME_USERNAME_RE). */
  username: string | null | undefined;
  /** Commercial-use attestation timestamp; null ⇒ never attested ⇒ no arm. */
  attestedAt: Date | null | undefined;
  /** The order's currency (ISO 4217). EUR-only is P2 scope (spec §5.2). */
  currency: string | null | undefined;
}

/**
 * THE single source of truth for "this order can show a PayPal direct pay
 * arm" (spec §5.4): flag ∧ username present ∧ attested ∧ country enabled ∧
 * EUR. Consumed by create_order (offer row), get_item (flag), the pay-step
 * render and the settings readiness display — preview and execute can never
 * disagree because they call this same function.
 *
 * Two independent fail-closed switches: the deployment flag must be on AND
 * the seller's country must be in the enablement list — an empty list
 * enables nothing (inert), never everything.
 */
export function paypalDirectOrderability(
  cfg: PaypalDirectConfig,
  order: PaypalDirectOrderInput,
): boolean {
  return (
    cfg.paypalDirectEnabled &&
    !!order.username &&
    order.attestedAt != null &&
    order.paypalCountry != null &&
    cfg.paypalSellerCountries.has(order.paypalCountry) &&
    order.currency === "EUR"
  );
}
