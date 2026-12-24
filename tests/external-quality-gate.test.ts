// THI-4697 — §7.3/§7.5 map lookups must consult OWN registry keys only.
//
// `mapCategory`/`mapCondition` index `category_map`/`condition_map` with a
// key derived from REMOTE source rows (marketplace API payloads). The maps
// are plain JSON-parsed objects, so a plain bracket read also resolves
// `Object.prototype` inherited members. Lowercase normalization (the maps'
// key contract) leaves two inherited names reachable: "constructor" and
// "__proto__" — both resolve to truthy non-string objects, so the old code
// treated a row with source category "Constructor" as MAPPED and let a
// non-string value through the fail-closed gate instead of dropping it.
//
// Regression: every case below must map to null / { ok: false } (row
// DROPPED, spec §7.3/§7.5), while genuine registry keys keep resolving.
import { describe, expect, it } from "vitest";

import { gateListing, mapCategory, mapCondition, newDrops } from "../src/external/quality-gate.js";
import type { ExternalSource } from "../src/external/types.js";

// Minimal registry-source stand-in: the gates under test only touch the
// §7.3/§7.5 mapping tables and the absent-condition default.
const src = {
  condition_default_when_absent: "good",
  condition_map: { "very good": "good" },
  category_map: { guitars: "instruments" },
} as ExternalSource;

// A registry that legitimately authors a key colliding with an inherited
// name must still resolve it (own property wins, lookup stays correct).
// Built via JSON.parse because an object literal's `__proto__:` key drives
// the prototype setter instead of creating an own property — while the real
// data path (JSON.parse → zod) makes it a genuine own key, which is exactly
// what the hardened lookup must keep finding.
const srcWithOwnCtorKey = JSON.parse(`{
  "condition_default_when_absent": "good",
  "condition_map": { "good": "good" },
  "category_map": { "constructor": "collectibles", "__proto__": "hobbies" }
}`) as ExternalSource;

// A registry that maps a DIFFERENT subtree: it authors neither the full
// stated path "guitars / constructor", nor the "guitars" ancestor segment,
// nor any `constructor`-named category. Only this shape forces the §7.3
// ancestor-segment fallback to walk ALL the way to the second stated
// segment — the case PR #714's fallback opened and PR #715's bare read
// left prototype-reachable (THI-4710 finding).
const srcOtherSubtree = {
  condition_default_when_absent: "good",
  condition_map: { "very good": "good" },
  category_map: { amplifiers: "amps" },
} as ExternalSource;

const inheritedKeyNames = ["constructor", "__proto__", "Constructor", " CONSTRUCTOR ", "__PROTO__"];

describe("external quality gate — prototype-chain-safe map lookups (THI-4697)", () => {
  it("mapCategory: inherited Object.prototype names do NOT count as mapped", () => {
    for (const key of inheritedKeyNames) {
      expect(mapCategory(src, key), `mapCategory(${JSON.stringify(key)})`).toBeNull();
    }
  });

  it("mapCondition: inherited Object.prototype names do NOT count as mapped (drop, never guess)", () => {
    for (const key of inheritedKeyNames) {
      expect(mapCondition(src, key), `mapCondition(${JSON.stringify(key)})`).toEqual({ ok: false });
    }
  });

  it("gateListing: a row whose source category normalizes onto an inherited name is DROPPED as unmapped_category", () => {
    for (const key of ["constructor", "__proto__"]) {
      const drops = newDrops();
      const gated = gateListing(
        src,
        {
          externalId: "row-1",
          title: "Genuine listing title",
          priceCents: 1000,
          currency: "EUR",
          sourceUrl: "https://reverb.com/item/row-1",
          sourceCategory: key,
        },
        drops,
      );
      expect(gated, `gateListing(sourceCategory=${JSON.stringify(key)})`).toBeNull();
      expect(drops.unmapped_category).toBe(1);
    }
  });

  it("gateListing: an inherited name reachable ONLY via the §7.3 ancestor-segment fallback DROPS as unmapped_category", () => {
    // "guitars / constructor": the full stated path is no registry key and
    // neither is the first segment, so the fallback walks to the SECOND
    // segment "constructor" — a lowercase-normalized inherited name. The
    // own-property read must miss it and fail closed (row dropped); the old
    // bare bracket read resolved Object.prototype.constructor as a truthy
    // "mapped" value and passed the row through the gate.
    expect(mapCategory(srcOtherSubtree, "guitars / constructor")).toBeNull();
    const drops = newDrops();
    const gated = gateListing(
      srcOtherSubtree,
      {
        externalId: "row-3",
        title: "Genuine listing title",
        priceCents: 1000,
        currency: "EUR",
        sourceUrl: "https://reverb.com/item/row-3",
        sourceCategory: "guitars / constructor",
      },
      drops,
    );
    expect(gated, "gateListing must drop the row, not resolve a category").toBeNull();
    expect(drops.unmapped_category).toBe(1);
  });

  it("gateListing: a source condition normalizing onto an inherited name DROPS as unmapped_condition", () => {
    const drops = newDrops();
    const gated = gateListing(
      src,
      {
        externalId: "row-2",
        title: "Genuine listing title",
        priceCents: 1000,
        currency: "EUR",
        sourceUrl: "https://reverb.com/item/row-2",
        sourceCategory: "guitars",
        sourceCondition: "constructor",
      },
      drops,
    );
    expect(gated).toBeNull();
    expect(drops.unmapped_condition).toBe(1);
  });

  it("genuine registry keys still resolve — including own keys named like inherited members", () => {
    expect(mapCategory(src, "Guitars")).toBe("instruments");
    expect(mapCondition(src, " Very  good ")).toEqual({ ok: true, condition: "good" });
    expect(mapCondition(src, undefined)).toEqual({ ok: true, condition: "good" }); // absent → default
    expect(mapCategory(srcWithOwnCtorKey, "constructor")).toBe("collectibles");
    expect(mapCategory(srcWithOwnCtorKey, "__proto__")).toBe("hobbies");
    expect(mapCondition(srcWithOwnCtorKey, "good")).toEqual({ ok: true, condition: "good" });
  });

  it("unmapped-but-ordinary keys still drop (gate stays fail-closed)", () => {
    expect(mapCategory(src, "vintage synths")).toBeNull();
    expect(mapCondition(src, "mint in box")).toEqual({ ok: false });
  });
});
