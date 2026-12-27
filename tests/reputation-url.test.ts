// THI-5240 — unit coverage for the shared profile_url validator
// (src/external/reputation-url.ts; spec docs/specs/external-seller-reputation.md
// rev 5 Δ13). Offline suite: pins the https-only + exact-host + no-userinfo/
// no-port pin against the registry-sourced allowlist, including the
// bypass classes the pin exists to kill (zod's bare `.url()` admits ALL of
// these — every rejected case here fails against the pre-pin code).
import { describe, expect, it } from "vitest";

import { validateProfileUrl } from "../src/external/reputation-url.js";

describe("reputation profile_url validator (THI-5240 write-path pin)", () => {
  it("accepts https URLs on the platform's exact allowlisted hosts", () => {
    expect(validateProfileUrl("vinted", "https://www.vinted.fr/member/12345")).toEqual({ ok: true });
    expect(validateProfileUrl("vinted", "https://www.vinted.co.uk/member/9")).toEqual({ ok: true });
    expect(validateProfileUrl("vinted", "HTTPS://WWW.VINTED.DE/member/7")).toEqual({ ok: true }); // URL parser lowercases
    expect(validateProfileUrl("ebay", "https://www.ebay.co.uk/usr/testseller")).toEqual({ ok: true });
    expect(validateProfileUrl("ebay", "https://www.ebay.de/usr/x?tab=feedback")).toEqual({ ok: true });
    expect(validateProfileUrl("ebay", "https://www.ebay.com/usr/testseller")).toEqual({ ok: false, reason: "host_not_allowed" }); // THI-4886 EU-only merge: the US host left redirect_domains, the allowlist tracks it exactly
  });

  it("rejects non-https schemes — javascript:/data:/http: (the stored-XSS class)", () => {
    for (const url of [
      "javascript:alert(1)",
      "Javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=",
      "http://www.vinted.fr/member/1",
      "ftp://www.vinted.fr/member/1",
    ]) {
      expect(validateProfileUrl("vinted", url)).toEqual({ ok: false, reason: "not_https" });
    }
  });

  it("rejects unparseable URLs", () => {
    expect(validateProfileUrl("ebay", "not a url")).toEqual({ ok: false, reason: "unparseable" });
    expect(validateProfileUrl("ebay", "")).toEqual({ ok: false, reason: "unparseable" });
  });

  it("rejects userinfo and non-default ports (spoofing classes: https://www.vinted.fr@evil.com/)", () => {
    expect(validateProfileUrl("vinted", "https://www.vinted.fr@evil.com/member/1")).toEqual({
      ok: false,
      reason: "userinfo_or_port", // hostname is evil.com; credentials caught first
    });
    expect(validateProfileUrl("vinted", "https://user:pass@www.vinted.fr/member/1")).toEqual({
      ok: false,
      reason: "userinfo_or_port",
    });
    expect(validateProfileUrl("ebay", "https://www.ebay.co.uk:8443/usr/x")).toEqual({
      ok: false,
      reason: "userinfo_or_port",
    });
  });

  it("rejects non-allowlisted hosts — exact equality only (suffix match would admit evil-vinted.fr / vinted.fr.evil.com)", () => {
    for (const [platform, url] of [
      ["vinted", "https://evil.com/member/1"],
      ["vinted", "https://vinted.fr/member/1"], // bare registrable domain — exact hosts only
      ["vinted", "https://evil-vinted.fr/member/1"],
      ["vinted", "https://vinted.fr.evil.com/member/1"],
      ["vinted", "https://www.vinted.com.evil.com/member/1"],
      ["ebay", "https://www.vinted.fr/usr/x"], // cross-platform host
      ["ebay", "https://ebay.com/usr/x"], // bare domain
      ["ebay", "https://www.ebay.com/usr/x"], // US host — gone since the THI-4886 EU-only merge
      ["ebay", "https://www.ebay.co.jp/usr/x"], // unlisted market
    ] as const) {
      expect(validateProfileUrl(platform, url)).toEqual({ ok: false, reason: "host_not_allowed" });
    }
  });

  it("fails closed: a platform with no allowlist rejects everything", () => {
    for (const url of ["https://www.grailed.com/x", "https://www.vinted.fr/member/1", "https://www.ebay.com/usr/x"]) {
      expect(validateProfileUrl("grailed", url)).toEqual({ ok: false, reason: "host_not_allowed" });
    }
  });
});
