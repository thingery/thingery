// THI-4574 Phase 1 PR 2 — source registry + loader (spec `spec` rev 2 §3,
// §6, §7; THI-4575 T5). Offline suite: pins the §6 cadence/retention table,
// the §7 filtering data (condition/category maps, caps), T5's env-names-only
// + unknown-field-rejection fail-closed posture, and the §7.7 provenance
// gate (RED sources structurally absent). The category slug enum is
// re-pinned against db/schema.sql so the registry cannot drift from the DB.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  externalSourceKeys,
  getExternalSource,
  loadExternalRegistry,
  parseExternalRegistry,
  REGISTRY_CATEGORY_SLUGS,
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
    expect(loaded.map((s) => s.key)).toEqual(["allegro", "discogs", "ebay", "marktplaats", "reverb"]);
    expect(loaded).toEqual(parseExternalRegistry(base()));
  });

  it("loads exactly the 5 GREEN sources", () => {
    expect(externalSourceKeys()).toEqual(["allegro", "discogs", "ebay", "marktplaats", "reverb"]);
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
    // never a wildcard (THI-4575 T2).
    expect(getExternalSource("ebay")!.redirect_domains).toEqual(["www.ebay.com", "www.ebay.co.uk", "www.ebay.de"]);
  });
});

describe("external registry — §6 cadence/retention table pinned", () => {
  // Spec §6 verbatim: source → [revalidate_h, stale_after_h, remove_after_h,
  // raw_retention_d, max_listings].
  const EXPECTED: Record<string, [number, number, number, number, number]> = {
    reverb: [24, 48, 168, 30, 5000],
    ebay: [6, 24, 48, 7, 5000],
    discogs: [24, 72, 168, 30, 5000],
    allegro: [24, 72, 168, 30, 2000],
    marktplaats: [12, 48, 168, 30, 2000],
  };

  it("per-source cadence/staleness/removal/retention/caps match the spec table", () => {
    for (const [key, [revalidate, stale, remove, retention, max]] of Object.entries(EXPECTED)) {
      const s = getExternalSource(key)!;
      expect([s.revalidate_hours, s.stale_after_hours, s.remove_after_hours, s.raw_retention_days, s.backfill.max_listings]).toEqual([
        revalidate, stale, remove, retention, max,
      ]);
      expect(s.remove_after_hours).toBeGreaterThan(s.stale_after_hours);
    }
  });

  it("backfill query sets and caps match the spec (4×1250 big sources, 2×1000 expansion sources)", () => {
    for (const [key, queries, cap] of [
      ["reverb", 4, 1250], ["ebay", 4, 1250], ["discogs", 4, 1250],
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

  it("auth modes + env NAMES match the spec (values can never enter the file)", () => {
    expect(getExternalSource("reverb")!.auth).toEqual({
      mode: "none", optional: true, env_names: { token: "REVERB_TOKEN" },
    });
    expect(getExternalSource("ebay")!.auth).toEqual({
      mode: "client_credentials", optional: false,
      env_names: { client_id: "EBAY_CLIENT_ID", client_secret: "EBAY_CLIENT_SECRET" },
    });
    expect(getExternalSource("discogs")!.auth).toEqual({
      mode: "bearer_token", optional: false, env_names: { token: "DISCOGS_TOKEN" },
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
    expect(reverb.condition_map).toMatchObject({ "brand new": "new", mint: "like_new", "very good": "good", fair: "fair", poor: "poor", "non functioning": "poor" });
    const discogs = getExternalSource("discogs")!;
    expect(discogs.condition_map).toMatchObject({ "near mint": "like_new", "very good": "good", "good plus": "fair", poor: "poor" });
    const ebay = getExternalSource("ebay")!;
    expect(ebay.condition_map).toMatchObject({ "1000": "new", "2000": "like_new", "6000": "fair", "7000": "poor" });
    for (const key of externalSourceKeys()) {
      expect(getExternalSource(key)!.condition_default_when_absent).toBe("good");
    }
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
        expect(["new", "like_new", "good", "fair", "poor"]).toContain(slug);
      }
    }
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
    const backfill = (raw2.discogs as Record<string, unknown>).backfill as Record<string, unknown>;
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
    (raw3.discogs as Record<string, unknown>).redirect_domains = ["*.discogs.com"];
    expect(() => parseExternalRegistry(raw3)).toThrow(/redirect_domains|redirect host/);

    const raw4 = base();
    ((raw4.discogs as Record<string, unknown>).auth as Record<string, unknown>).env_names = { token: "super-secret-pat-value" };
    expect(() => parseExternalRegistry(raw4)).toThrow(/ALL_CAPS_SNAKE/);

    const raw5 = base();
    (raw5.reverb as Record<string, unknown>).revalidate_hours = 0;
    expect(() => parseExternalRegistry(raw5)).toThrow(/revalidate_hours/);

    const raw6 = base();
    const backfill = (raw6.reverb as Record<string, unknown>).backfill as Record<string, unknown>;
    backfill.max_listings = 99999; // > cap × queries
    expect(() => parseExternalRegistry(raw6)).toThrow(/max_listings/);
  });

  it("succeeds on a clean deep clone (validation is structural, not identity)", () => {
    expect(() => parseExternalRegistry(base())).not.toThrow();
  });
});
