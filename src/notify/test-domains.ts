// THI-4945: the single registry of test email domains. Rehearsal/E2E fixtures
// sign up with addresses on reserved or throwaway domains (example.*, *.test,
// thingery.test, euploading.com — see parent THI-4940). Their payout-security
// events must never page the owner: applyAccountUpdatedSellerSecurity
// suppresses the owner-facing operator alert for sellers whose email lands on
// one of these domains. The list lives here and only here — one module, so
// audit and extension have a single place.
//
// Matching is deliberately conservative (this is routing hygiene, not a
// security boundary — a rehearsal domain outside this list still alerts):
//   - "*.tld"  → any domain under the reserved TLD (thingery.test, x.test);
//   - "label.*"→ the bare label under any TLD (example.com/org/net/…);
//     subdomains (mail.example.com) do NOT match — a fixture domain outside
//     this exact shape still alerts, which is the conservative direction;
//   - plain    → exact domain or any subdomain of it.
// Case-insensitive; a NULL/absent/unparseable address is NOT a test address
// (fail open toward owner visibility — suppression is the exception).

/** Rehearsal/fixture email domains that must never page the owner (THI-4945,
 *  parent THI-4940). Extend only with domains provably used by fixtures. */
export const TEST_EMAIL_DOMAIN_PATTERNS: readonly string[] = [
  "example.*", // RFC 2606 documentation domains: example.com/org/net/…
  "*.test", // RFC 2606 reserved .test TLD (thingery.test, seller.test, …)
  "thingery.test", // spelled out for auditability though *.test covers it
  "euploading.com", // legacy rehearsal domain seen in prod fixtures (THI-4940)
];

/** True when `domain` matches one of TEST_EMAIL_DOMAIN_PATTERNS. Exported for
 *  tests; prefer isTestDomainEmail at call sites. */
export function isTestEmailDomain(domain: string | null | undefined): boolean {
  const d = (domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!d) return false;
  return TEST_EMAIL_DOMAIN_PATTERNS.some((raw) => {
    const p = raw.trim().toLowerCase();
    if (p.endsWith(".*")) {
      // "label.*" — the label under any TLD, or a subdomain of such a domain.
      const label = p.slice(0, -1); // "example."
      return d.startsWith(label);
    }
    if (p.startsWith("*.")) {
      // "*.tld" — any domain under the reserved TLD.
      const tld = p.slice(1); // ".test"
      return d.endsWith(tld);
    }
    return d === p || d.endsWith(`.${p}`);
  });
}

/** True when the email's host part lands on a test domain. No "@" or an empty
 *  host → false (not a recognizable test address). */
export function isTestDomainEmail(email: string | null | undefined): boolean {
  const e = (email ?? "").trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at < 0 || at === e.length - 1) return false;
  return isTestEmailDomain(e.slice(at + 1));
}
