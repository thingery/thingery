import { describe, expect, it } from "vitest";

import { planConditionRemaps, type StoredConditionGroup } from "../src/external/condition-remap.js";
import { getExternalSource } from "../src/external/registry.js";

const group = (source_id: string, source_condition: string | null, condition: string, listings = 1): StoredConditionGroup => ({
  source_id,
  source_condition,
  condition,
  listings,
});

describe("planConditionRemaps", () => {
  it("moves stored rows to the grade the registry maps them to today", () => {
    const remaps = planConditionRemaps(
      [group("ebay", "4000", "good", 10), group("ebay", "2020", "good", 619), group("reverb", "very-good", "good", 968)],
      getExternalSource,
    );
    expect(remaps).toEqual([
      { source_id: "ebay", source_condition: "4000", from: "good", to: "very_good", listings: 10 },
      { source_id: "ebay", source_condition: "2020", from: "good", to: "very_good", listings: 619 },
      { source_id: "reverb", source_condition: "very-good", from: "good", to: "very_good", listings: 968 },
    ]);
  });

  it("also corrects rows left behind by an older map (eBay 1500 once mapped to new)", () => {
    expect(planConditionRemaps([group("ebay", "1500", "new", 62)], getExternalSource)).toEqual([
      { source_id: "ebay", source_condition: "1500", from: "new", to: "like_new", listings: 62 },
    ]);
  });

  it("leaves rows that already match, absent and unmapped conditions, and unknown sources alone", () => {
    const remaps = planConditionRemaps(
      [
        group("ebay", "3000", "good"),
        group("ebay", null, "good"),
        group("ebay", "", "good"),
        group("ebay", "9999", "good"),
        group("retired-source", "mint", "good"),
      ],
      getExternalSource,
    );
    expect(remaps).toEqual([]);
  });

  it("normalizes the stored source condition the same way ingest does", () => {
    expect(planConditionRemaps([group("reverb", "  Very-Good ", "good")], getExternalSource)).toEqual([
      { source_id: "reverb", source_condition: "  Very-Good ", from: "good", to: "very_good", listings: 1 },
    ]);
  });
});
