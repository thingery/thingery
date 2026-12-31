// THI-4574 Phase 1 PR 2 — source registry + loader (spec `spec` rev 2 §3,
// §6, §7; THI-4575 T5). Offline suite: pins the §6 cadence/retention table,
// the §7 filtering data (condition/category maps, caps), T5's env-names-only
// + unknown-field-rejection fail-closed posture, and the §7.7 provenance
// gate (RED sources structurally absent). The category slug enum is
// re-pinned against db/schema.sql so the registry cannot drift from the DB.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { adapterSourceKeys } from "../src/external/adapters/index.js";
import {
  coverageGaps,
  externalSourceKeys,
  getExternalSource,
  loadExternalRegistry,
  parseExternalRegistry,
  queryCountry,
  parseReputationProfileHosts,
  REGISTRY_CATEGORY_SLUGS,
  reputationProfileHostsFor,
  resetExternalRegistryForTests,
} from "../src/external/registry.js";

/** Read the raw registry JSON (same file the loader resolves — no tsconfig
 *  JSON-import machinery needed). */
const base = (): Record<string, unknown> =>
  structuredClone(
    JSON.parse(
      readFileSync(fileURLToPath(new URL("../src/external/registry.json", import.meta.url)), "utf8"),
    ) as Record<string, unknown>,
  );

afterEach(() => {
  resetExternalRegistryForTests();
});

describe("external registry — shape + provenance gate (spec §7.7)", () => {
  it("loader resolves registry.json beside the module and validates it", () => {
    const loaded = loadExternalRegistry();
    expect(loaded.map((s) => s.key)).toEqual(["allegro", "ebay", "marktplaats", "reverb"]);
    expect(loaded).toEqual(parseExternalRegistry(base()));
  });

  it("loads exactly the 4 GREEN sources (discogs retired — ADR 0015, THI-4885)", () => {
    expect(externalSourceKeys()).toEqual(["allegro", "ebay", "marktplaats", "reverb"]);
    // THI-4885 retirement pin: the broken/ToS-non-compliant source must stay
    // out of BOTH the registry and the adapter factory.
    expect(adapterSourceKeys()).toEqual(["allegro", "ebay", "marktplaats", "reverb"]);
    expect(getExternalSource("discogs")).toBeNull();
    expect(adapterSourceKeys()).not.toContain("discogs");
  });

  it("RED sources are structurally un-ingestable: absent, and getExternalSource refuses unknown keys", () => {
    for (const red of ["grailed", "vinted", "kleinanzeigen", "craigslist", "fb-marketplace", "facebook"]) {
      expect(getExternalSource(red)).toBeNull();
    }
    expect(getExternalSource("reverb")).not.toBeNull();
    expect(getExternalSource("Reverb")).toBeNull(); // keys are exact slugs
    expect(getExternalSource("")).toBeNull();
    expect(getExternalSource("reverb; drop table x")).toBeNull();
  });

  it("every source carries attribution + legal_note + display_name (spec §9)", () => {
    for (const key of externalSourceKeys()) {
      const s = getExternalSource(key)!;
      expect(s.display_name.length).toBeGreaterThan(0);
      expect(s.attribution.startsWith("Listing data from")).toBe(true);
      expect(s.legal_note).toContain("verify availability");
    }
  });

  it("api_base is https origin-only; redirect domains are exact hosts, lowercase, no wildcards", () => {
    for (const key of externalSourceKeys()) {
      const s = getExternalSource(key)!;
      const u = new URL(s.api_base);
      expect(u.protocol).toBe("https:");
      expect(u.search).toBe("");
      expect(u.hash).toBe("");
      expect(u.username).toBe("");
      for (const host of s.redirect_domains) {
        expect(host).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/);
        expect(host).not.toContain("*");
        expect(host).not.toContain("/");
      }
    }
    // eBay sells across country sites: the registry lists the exact hosts,
    // never a wildcard (THI-4575 T2). THI-4858 adds the EU marketplace
    // hosts the queries deep-link to (it/de/fr/es; co.uk predates).
    // THI-4886: www.ebay.com is GONE — the registry is EU-only (no US
    // scope anywhere), and no EU-marketplace row ever deep-linked there.
    expect(getExternalSource("ebay")!.redirect_domains).toEqual([
      "www.ebay.co.uk", "www.ebay.de", "www.ebay.it", "www.ebay.fr", "www.ebay.es",
    ]);
  });
});

describe("external registry — §6 cadence/retention table pinned", () => {
  // Spec §6 verbatim: source → [revalidate_h, stale_after_h, remove_after_h,
  // raw_retention_d, max_listings]. THI-6366 adds shell_retention_d (removed-
  // shell purge horizon, default 180 — THI-6317 spec rev 2 PR1).
  const EXPECTED: Record<string, [number, number, number, number, number, number]> = {
    reverb: [24, 48, 168, 30, 5000, 180],
    // THI-6022: 53×500 → 16k run cap (schema ceiling) so per-run replenishment
    // can cover observed Mac-era churn (~7k demotions/run); was 18×385 → 6.9k.
    // THI-4858 follow-up computer categories ride the same cap: 71×500 → 16k.
    // EU cameras/watches/tablets: 83 queries at 200/query so every query is
    // reached inside the 16k run cap (at 500/query only the first ~32 ran).
    ebay: [6, 24, 48, 7, 16000, 180],
    allegro: [24, 72, 168, 30, 2000, 180],
    marktplaats: [12, 48, 168, 30, 2000, 180],
  };

  it("per-source cadence/staleness/removal/retention/caps match the spec table", () => {
    for (const [key, [revalidate, stale, remove, retention, max, shellRetention]] of Object.entries(EXPECTED)) {
      const s = getExternalSource(key)!;
      expect([s.revalidate_hours, s.stale_after_hours, s.remove_after_hours, s.raw_retention_days, s.backfill.max_listings, s.shell_retention_days]).toEqual([
        revalidate, stale, remove, retention, max, shellRetention,
      ]);
      expect(s.remove_after_hours).toBeGreaterThan(s.stale_after_hours);
    }
  });

  it("backfill query sets and caps match the spec (4×1250 big sources, 2×1000 expansion sources; ebay EU-only 83×200 → 16k)", () => {
    for (const [key, queries, cap] of [
      ["reverb", 4, 1250], ["ebay", 83, 200],
      ["allegro", 2, 1000], ["marktplaats", 2, 1000],
    ] as const) {
      const s = getExternalSource(key)!;
      expect(s.backfill.queries.length).toBe(queries);
      expect(s.backfill.cap_per_query).toBe(cap);
      for (const q of s.backfill.queries) expect(q.q.length).toBeGreaterThanOrEqual(3);
    }
    // eBay filters by numeric category id; anonymous sources don't.
    expect(getExternalSource("ebay")!.backfill.queries.every((q) => q.category !== undefined)).toBe(true);
    expect(getExternalSource("reverb")!.backfill.queries.every((q) => q.category === undefined)).toBe(true);
  });

  it("THI-4858: ebay queries carry verified marketplace scoping + PT filter, and every query category is mapped", () => {
    const ebay = getExternalSource("ebay")!;
    const queries = ebay.backfill.queries;

    // Marketplace mix, EU-only (THI-4886: EBAY_US dropped). THI-4858
    // follow-up adds the computer categories (MacBook/Mac/mini PC/server):
    // 4 extra per marketplace + 2 extra PT slots. THI-6022 adds
    // Mac Studio/Mini/Air: base 3×(DE/IT/FR/ES+PT-via-ES), aliases studio
    // M1/M2 + mini M2/M4 on all 4 marketplaces + mba M1-M4 on DE only.
    const counts: Record<string, number> = {};
    for (const q of queries) counts[q.marketplace!] = (counts[q.marketplace!] ?? 0) + 1;
    expect(counts).toEqual({ EBAY_DE: 22, EBAY_IT: 18, EBAY_FR: 18, EBAY_ES: 25 });
    expect(queries.every((q) => q.marketplace !== undefined)).toBe(true);
    expect(queries.some((q) => q.marketplace === "EBAY_US")).toBe(false);

    // THI-6022 watchlist: the 3 base Mac models are present on all 5 slots
    // (DE/IT/FR/ES + PT-via-ES) and every requested chip alias is present.
    const macBase = queries.filter((q) => ["mac studio", "mac mini", "macbook air"].includes(q.q));
    expect(macBase.length).toBe(15);
    for (const model of ["mac studio", "mac mini", "macbook air"]) {
      const slots = macBase.filter((q) => q.q === model);
      expect(slots.length).toBe(5);
      expect(new Set(slots.map((q) => q.marketplace)).size).toBe(4);
      expect(slots.some((q) => q.filter === "itemLocationCountry:PT")).toBe(true);
    }
    const aliasQs = new Set([
      "mac studio m1", "mac studio m2", "mac mini m2", "mac mini m4",
      "macbook air m1", "macbook air m2", "macbook air m3", "macbook air m4",
    ]);
    expect(queries.filter((q) => aliasQs.has(q.q)).length).toBe(20);
    expect(macBase.every((q) => q.category === "177")).toBe(true);

    // PT has no own eBay marketplace (live-verified 2026-12-21: EBAY_PT is
    // rejected with the supported list). Its coverage rides EBAY_ES with a
    // single-country location filter (braces form is silently ignored).
    const pt = queries.filter((q) => q.filter !== undefined);
    expect(pt.length).toBe(7); // 4 THI-4858 computer PT + 3 THI-6022 Mac PT slots (2 legacy iphone/console)
    for (const q of pt) {
      expect(q.marketplace).toBe("EBAY_ES");
      expect(q.filter).toMatch(/^itemLocationCountry:[A-Z]{2}$/);
    }
    expect(queries.filter((q) => q.marketplace === "EBAY_ES").length).toBe(18 + pt.length); // +3 cameras/watches/tablets

    // End-to-end mapping guarantee: every query's category id has a
    // category_map entry — otherwise the quality gate would silently drop
    // the whole query (unmapped_category).
    for (const q of queries) {
      expect(ebay.category_map[q.category!]).toBeDefined();
    }
    // New product families map into the existing registry slugs (nearest
    // category, no schema extension): consoles → games, watches →
    // accessories, drones → cameras, EU phones (9355) → phones, THI-4858
    // follow-up: Apple laptops (111422) / Apple desktops (111418) / PC
    // desktops incl. mini PCs (179) / servers (11211) → computers. THI-6022:
    // Mac queries reuse "177" (PC notebooks) → computers. Live probe
    // 2026-12-26: Browse `categoryIds` is INERT (identical totals across
    // category values) — `category` is the §7.3 mapping/drop key only, so
    // every query category just needs its mapped entry (quality gate drops
    // unmapped ones).
    expect(ebay.category_map).toMatchObject({ "139971": "games", "14324": "accessories", "181016": "cameras", "9355": "phones", "177": "computers", "111422": "computers", "111418": "computers", "179": "computers", "11211": "computers", "31388": "cameras", "31387": "accessories" });
  });

  it("auth modes + env NAMES match the spec (values can never enter the file)", () => {
    expect(getExternalSource("reverb")!.auth).toEqual({
      mode: "none", optional: true, env_names: { token: "REVERB_TOKEN" },
    });
    expect(getExternalSource("ebay")!.auth).toEqual({
      mode: "client_credentials", optional: false,
      env_names: { client_id: "EBAY_CLIENT_ID", client_secret: "EBAY_CLIENT_SECRET" },
    });
    expect(getExternalSource("allegro")!.auth.mode).toBe("client_credentials");
    expect(getExternalSource("marktplaats")!.auth).toEqual({
      mode: "none", optional: true,
      env_names: { client_id: "MARKTPLAATS_CLIENT_ID", client_secret: "MARKTPLAATS_CLIENT_SECRET" },
    });
    // T5: no value-shaped strings anywhere — every env-shaped string is
    // ALL_CAPS_SNAKE (a pasted token/secret cannot satisfy this).
    const whole = JSON.stringify(base());
    expect(whole).not.toMatch(/sk-[A-Za-z0-9]|eyJ[A-Za-z0-9_-]{10,}/); // API keys / JWTs
  });
});

describe("external registry — §7 filtering data", () => {
  it("condition maps cover the research §2.2 rows; default 'good' only for absent conditions", () => {
    const reverb = getExternalSource("reverb")!;
    expect(reverb.condition_map).toMatchObject({ "brand-new": "new", mint: "like_new", excellent: "very_good", "very-good": "very_good", good: "good", fair: "fair", poor: "poor", "non-functioning": "poor" });
    const ebay = getExternalSource("ebay")!;
    expect(ebay.condition_map).toMatchObject({ "1000": "new", "2000": "like_new", "6000": "fair", "7000": "poor" });
    for (const key of externalSourceKeys()) {
      expect(getExternalSource(key)!.condition_default_when_absent).toBe("good");
    }
  });

  it("eBay condition map is the canonical ConditionID table, shared with the platform's eBay CSV import", () => {
    // The platform's seller import (ebay-import/ebay-listing.ts) copies this
    // table: change both together. Six-level scale: 4000 Very Good and 2020
    // Very good refurbished land on very_good, below eBay's own 2750 Like New;
    // 1750's defects can be as bad as visible marks, so it rounds down to fair.
    expect(getExternalSource("ebay")!.condition_map).toEqual({
      "1000": "new", // New
      "1500": "like_new", // New other / open box
      "1750": "fair", // New with defects
      "2000": "like_new", // Certified refurbished
      "2010": "like_new", // Excellent refurbished
      "2020": "very_good", // Very good refurbished
      "2030": "good", // Good refurbished
      "2500": "good", // Seller refurbished
      "2750": "like_new", // Like New
      "3000": "good", // Used
      "4000": "very_good", // Very Good
      "5000": "good", // Good
      "6000": "fair", // Acceptable
      "7000": "poor", // For parts or not working
    });
  });

  it("category maps target only real Thingery slugs (re-pinned against db/schema.sql)", () => {
    // Parse the categories seed out of the schema so drift fails here, not
    // in production browse filtering.
    const schema = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
    const seeded = new Set<string>();
    for (const m of schema.matchAll(/^\s+\('([a-z0-9-]+)',/gm)) seeded.add(m[1]!);
    expect(seeded.size).toBeGreaterThan(30);
    expect([...REGISTRY_CATEGORY_SLUGS].every((s) => seeded.has(s))).toBe(true);

    for (const key of externalSourceKeys()) {
      const s = getExternalSource(key)!;
      for (const slug of Object.values(s.category_map)) {
        expect(REGISTRY_CATEGORY_SLUGS).toContain(slug);
        expect(seeded.has(slug)).toBe(true);
      }
      for (const slug of Object.values(s.condition_map)) {
        expect(["new", "like_new", "very_good", "good", "fair", "poor"]).toContain(slug);
      }
    }
  });
});

describe("external registry — declared coverage", () => {
  it("every source that declares coverage reaches every declared (country, category) pair", () => {
    for (const src of loadExternalRegistry()) {
      expect({ source: src.key, gaps: coverageGaps(src) }).toEqual({ source: src.key, gaps: [] });
    }
  });

  it("ebay declares the EU markets it is meant to cover", () => {
    expect(Object.keys(getExternalSource("ebay")!.coverage ?? {}).sort()).toEqual(["DE", "ES", "FR", "IT", "PT"]);
  });

  it("queryCountry reads the location filter first, then the eBay marketplace", () => {
    expect(queryCountry({ q: "iphone usado", marketplace: "EBAY_ES", filter: "itemLocationCountry:PT" })).toBe("PT");
    expect(queryCountry({ q: "iphone gebraucht", marketplace: "EBAY_DE" })).toBe("DE");
    expect(queryCountry({ q: "techno vinyl" })).toBeNull();
  });

  it("reports a gap when the only query for a declared pair is removed", () => {
    const raw = base();
    const backfill = (raw.ebay as Record<string, unknown>).backfill as { queries: Record<string, unknown>[]; max_listings: number };
    backfill.queries = backfill.queries.filter((q) => !(q.marketplace === "EBAY_IT" && q.category === "139971"));
    backfill.max_listings = 1000; // keep the max ≤ cap × queries invariant with one query fewer
    const ebay = parseExternalRegistry(raw).find((s) => s.key === "ebay")!;
    expect(coverageGaps(ebay)).toEqual([{ country: "IT", category: "games" }]);
  });

  it("rejects a lowercase country key and an unknown category slug", () => {
    const raw = base();
    (raw.ebay as Record<string, unknown>).coverage = { de: ["phones"] };
    expect(() => parseExternalRegistry(raw)).toThrow(/ebay\.coverage\.de/);

    const raw2 = base();
    (raw2.ebay as Record<string, unknown>).coverage = { DE: ["spaceships"] };
    expect(() => parseExternalRegistry(raw2)).toThrow(/ebay\.coverage\.DE/);
  });
});

describe("external registry — T5 fail-closed loader", () => {
  it("rejects an unknown field at the top level of a source", () => {
    const raw = base();
    (raw.reverb as Record<string, unknown>).unknown_field = true;
    expect(() => parseExternalRegistry(raw)).toThrow(/unknown_field/);
  });

  it("rejects an unknown field nested inside auth and inside backfill", () => {
    const raw = base();
    ((raw.ebay as Record<string, unknown>).auth as Record<string, unknown>).session = "x";
    expect(() => parseExternalRegistry(raw)).toThrow(/auth.*Unrecognized key: .session./);

    const raw2 = base();
    const backfill = (raw2.reverb as Record<string, unknown>).backfill as Record<string, unknown>;
    (backfill as Record<string, unknown>).cap_per_page = 10;
    expect(() => parseExternalRegistry(raw2)).toThrow(/backfill.*cap_per_page/);
  });

  it("rejects wrong types, missing fields, and a source key that mismatches its own field", () => {
    const raw = base();
    (raw.allegro as Record<string, unknown>).revalidate_hours = "24";
    expect(() => parseExternalRegistry(raw)).toThrow(/revalidate_hours/);

    const raw2 = base();
    delete (raw2.marktplaats as Record<string, unknown>).stale_after_hours;
    expect(() => parseExternalRegistry(raw2)).toThrow(/stale_after_hours/);

    const raw3 = base();
    ((raw3.allegro as Record<string, unknown>).key as string) = "allegro-pl";
    expect(() => parseExternalRegistry(raw3)).toThrow(/key/);
  });

  it("rejects broken invariants: remove_after ≤ stale_after, non-https api_base, wildcard host, value-shaped env", () => {
    const raw = base();
    (raw.reverb as Record<string, unknown>).remove_after_hours = 24;
    expect(() => parseExternalRegistry(raw)).toThrow(/remove_after_hours/);

    const raw2 = base();
    (raw2.ebay as Record<string, unknown>).api_base = "http://api.ebay.com";
    expect(() => parseExternalRegistry(raw2)).toThrow(/api_base/);

    const raw3 = base();
    (raw3.allegro as Record<string, unknown>).redirect_domains = ["*.allegro.pl"];
    expect(() => parseExternalRegistry(raw3)).toThrow(/redirect_domains|redirect host/);

    const raw4 = base();
    ((raw4.allegro as Record<string, unknown>).auth as Record<string, unknown>).env_names = { client_id: "super-secret-id-value", client_secret: "super-secret-secret-value" };
    expect(() => parseExternalRegistry(raw4)).toThrow(/ALL_CAPS_SNAKE|must match pattern/);

    const raw5 = base();
    (raw5.reverb as Record<string, unknown>).revalidate_hours = 0;
    expect(() => parseExternalRegistry(raw5)).toThrow(/revalidate_hours/);

    const raw6 = base();
    const backfill = (raw6.reverb as Record<string, unknown>).backfill as Record<string, unknown>;
    backfill.max_listings = 99999; // > cap × queries
    expect(() => parseExternalRegistry(raw6)).toThrow(/max_listings/);
  });

  it("THI-6366 B1 clamp (binding, Security THI-6363): shell_retention_days outside [30, 3650] refuses the whole registry, with the clamp reason logged", () => {
    // The Phase F shell purge is IRREVERSIBLE (a purged pile cannot be
    // restored; re-listing resets first_seen_at). A typo'd 0/negative
    // therefore must never load: the loader throws and NO source is served
    // (no partial registry, T5). Each violation logs path + reason.
    for (const [key, bad] of [
      ["reverb", 0], // the exact one-keystroke typo B1 exists for
      ["reverb", -5],
      ["reverb", 29], // just below the clamp
      ["ebay", 3651], // just above — unbounded-pile failure mode (THI-6313)
      ["allegro", 0.5], // non-integer refused too
    ] as const) {
      const raw = base();
      (raw[key] as Record<string, unknown>).shell_retention_days = bad;
      expect(() => parseExternalRegistry(raw)).toThrow(/shell_retention_days/);
      expect(() => parseExternalRegistry(raw)).toThrow(new RegExp(`${key}\\.shell_retention_days`)); // logged reason carries the path
      // Sanity: the pristine file still loads — the refusal is caused by the mutation.
      expect(() => parseExternalRegistry(base())).not.toThrow();
    }

    // Boundary values pass and surface verbatim on the source.
    const low = base();
    (low.reverb as Record<string, unknown>).shell_retention_days = 30;
    expect(parseExternalRegistry(low).find((s) => s.key === "reverb")!.shell_retention_days).toBe(30);
    const high = base();
    (high.ebay as Record<string, unknown>).shell_retention_days = 3650;
    expect(parseExternalRegistry(high).find((s) => s.key === "ebay")!.shell_retention_days).toBe(3650);
    // Fractional values are refused (days are whole days).
    const frac = base();
    (frac.reverb as Record<string, unknown>).shell_retention_days = 179.5;
    expect(() => parseExternalRegistry(frac)).toThrow(/shell_retention_days/);
  });

  it("rejects an unknown marketplace id and a non-whitelisted Browse filter (THI-4858: Browse silently falls back to EBAY_US / ignores unknown filters)", () => {
    const raw = base();
    const q0 = ((raw.ebay as Record<string, unknown>).backfill as { queries: Record<string, unknown>[] }).queries[0]!;
    q0.marketplace = "EBAY_PT"; // live-verified unsupported — enum must refuse
    expect(() => parseExternalRegistry(raw)).toThrow(/marketplace/);

    const raw2 = base();
    const q1 = ((raw2.ebay as Record<string, unknown>).backfill as { queries: Record<string, unknown>[] }).queries[0]!;
    q1.marketplace = "EBAY_USA"; // typo would silently pollute US results
    expect(() => parseExternalRegistry(raw2)).toThrow(/marketplace/);

    const raw3 = base();
    const q2 = ((raw3.ebay as Record<string, unknown>).backfill as { queries: Record<string, unknown>[] }).queries[0]!;
    q2.filter = "itemLocationCountry:{PT}"; // braces are silently ignored by Browse
    expect(() => parseExternalRegistry(raw3)).toThrow(/itemLocationCountry/);

    const raw4 = base();
    const q3 = ((raw4.ebay as Record<string, unknown>).backfill as { queries: Record<string, unknown>[] }).queries[0]!;
    q3.filter = "hidingOptions:SOMETHING"; // not the whitelisted filter field
    expect(() => parseExternalRegistry(raw4)).toThrow(/itemLocationCountry/);
  });

  it("succeeds on a clean deep clone (validation is structural, not identity)", () => {
    expect(() => parseExternalRegistry(base())).not.toThrow();
  });
});

describe("external registry — reputation profile-host allowlist (THI-5240, spec rev 5 Δ13)", () => {
  it("the reserved section is not a listing source; GREEN source count stays 4", () => {
    expect(externalSourceKeys()).toEqual(["allegro", "ebay", "marktplaats", "reverb"]);
    expect(getExternalSource("reputation")).toBeNull();
  });

  it("exposes exact-host allowlists: vinted 26 markets (platform canonical list), ebay 5 markets (EU-only, = ebay redirect_domains)", () => {
    const vinted = reputationProfileHostsFor("vinted");
    expect(vinted).not.toBeNull();
    expect(vinted!.size).toBe(26);
    for (const h of ["www.vinted.fr", "www.vinted.de", "www.vinted.co.uk", "www.vinted.com", "www.vinted.lt", "www.vinted.lv"]) {
      expect(vinted!.has(h)).toBe(true);
    }
    const ebay = reputationProfileHostsFor("ebay");
    expect(ebay).not.toBeNull();
    expect(ebay!.size).toBe(5);
    expect([...ebay!].sort()).toEqual([...getExternalSource("ebay")!.redirect_domains].sort());
    expect(ebay!.has("www.ebay.com")).toBe(false); // THI-4886 EU-only: the US host is gone from redirect_domains and the allowlist tracks it exactly
    expect(reputationProfileHostsFor("grailed")).toBeNull(); // unknown platform ⇒ fail closed
    expect(reputationProfileHostsFor("reverb")).toBeNull(); // listed source ≠ reputation platform
  });

  it("section absent ⇒ empty allowlist map, sources still parse (dark-by-default posture)", () => {
    const raw = base();
    delete raw.reputation;
    expect(parseReputationProfileHosts(raw)).toEqual({});
    expect(() => parseExternalRegistry(raw)).not.toThrow();
  });

  it("rejects invalid sections (T5 fail-closed): wildcard/uppercase/pathed host, duplicate host, unknown field, empty map, non-slug platform", () => {
    const bad = (mutate: (section: Record<string, unknown>) => void) => {
      const raw = base();
      mutate(raw.reputation as Record<string, unknown>);
      return raw;
    };
    expect(() => parseReputationProfileHosts(bad((s) => { (s.profile_hosts as Record<string, unknown>).vinted = ["*.vinted.fr"]; }))).toThrow(/profile host|exact lowercase host/);
    expect(() => parseReputationProfileHosts(bad((s) => { (s.profile_hosts as Record<string, unknown>).ebay = ["WWW.EBAY.COM"]; }))).toThrow(/profile host|exact lowercase host/);
    expect(() => parseReputationProfileHosts(bad((s) => { (s.profile_hosts as Record<string, unknown>).ebay = ["www.ebay.com/members"]; }))).toThrow(/profile host|exact lowercase host/);
    expect(() => parseReputationProfileHosts(bad((s) => { (s.profile_hosts as Record<string, unknown>).ebay = ["www.ebay.com", "www.ebay.com"]; }))).toThrow(/unique/);
    expect(() => parseReputationProfileHosts(bad((s) => { (s as Record<string, unknown>).unknown_field = true; }))).toThrow(/unknown_field|Unrecognized key/);
    expect(() => parseReputationProfileHosts(bad((s) => { s.profile_hosts = {}; }))).toThrow(/at least one platform/);
    expect(() => parseReputationProfileHosts(bad((s) => { (s.profile_hosts as Record<string, unknown>).Vinted = ["www.vinted.fr"]; }))).toThrow(/Invalid key in record/);
  });

  it("the shipped file's section parses and equals the accessor's map (loader reads the same artifact)", () => {
    const shipped = parseReputationProfileHosts(base());
    expect(shipped.vinted).toEqual([...reputationProfileHostsFor("vinted")!].sort());
    expect(shipped.ebay).toEqual([...reputationProfileHostsFor("ebay")!].sort());
    expect(Object.keys(shipped).sort()).toEqual(["ebay", "vinted"]);
  });
});
