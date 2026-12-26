// THI-5240 — shared https-only, exact-host validator for seller profile URLs
// (write-path pin; spec docs/specs/external-seller-reputation.md rev 5 Δ13).
//
// The identity write path (POST /me/external-identities, src/routes.ts — RC7
// pin philosophy: reject unsafe values at write, never clean up at read)
// refuses any `profile_url` that is not https on the platform's exact-host
// allowlist from src/external/registry.json (`reputation.profile_hosts` —
// single source of truth, never a per-route hardcode). Later S2 display/MCP
// emission surfaces MUST import this same validator for their emission-time
// re-validation (§4.5) so the pin stays single-sourced.
//
// Fail-closed by construction: a platform with no allowlist (or a registry
// shipped without the section) rejects EVERY url — the same dark-by-default
// posture as REPUTATION_DISPLAY's default-empty display allowlist.
//
// Exact equality only (THI-4575 T2 precedent): suffix/substring matching
// would admit `evil-vinted.fr` / `vinted.fr.evil.com`; the WHATWG URL parser
// lowercases hostnames, so the comparison is case-insensitive by construction.

import { reputationProfileHostsFor } from "./registry.js";

export type ProfileUrlRejection =
  | "unparseable"
  | "not_https"
  | "userinfo_or_port"
  | "host_not_allowed";

export type ProfileUrlVerdict = { ok: true } | { ok: false; reason: ProfileUrlRejection };

/** Validate `raw` as a profile URL for `platform`. Order of checks is
 *  deliberate: parse → scheme → credentials/port → host, so the rejection
 *  reason names the outermost violated bound. Query strings and fragments
 *  pass the pin: canonical de-tracking and re-derivation from
 *  (platform, external_user_id) are the emission side's §4.5 job. */
export function validateProfileUrl(platform: string, raw: string): ProfileUrlVerdict {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "unparseable" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "not_https" };
  if (url.username !== "" || url.password !== "" || url.port !== "") {
    return { ok: false, reason: "userinfo_or_port" };
  }
  const allowlist = reputationProfileHostsFor(platform);
  if (!allowlist || !allowlist.has(url.hostname.toLowerCase())) {
    return { ok: false, reason: "host_not_allowed" };
  }
  return { ok: true };
}
