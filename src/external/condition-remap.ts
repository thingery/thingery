// Re-map stored external listings onto the current registry condition_map.
//
// A condition_map edit only reaches stored rows when the listing is observed
// again (the sync upsert rewrites condition). Rows never re-seen keep the old
// grade until they age out. This computes the grade each stored
// (source, source_condition) pair should carry now, so a one-shot script can
// bring live rows in line after a mapping change.
//
// Same §7.5 posture as ingest: an absent source condition keeps whatever the
// row has (the registry default was applied at ingest), and a stated value
// the map no longer knows is left untouched, never guessed.

import { mapCondition } from "./quality-gate.js";
import type { ExternalCondition, ExternalSource } from "./types.js";

export interface StoredConditionGroup {
  source_id: string;
  source_condition: string | null;
  condition: string;
  listings: number;
}

export interface ConditionRemap {
  source_id: string;
  source_condition: string;
  from: string;
  to: ExternalCondition;
  listings: number;
}

/** The groups whose stored grade differs from what the registry maps their
 *  source condition to today. Unknown sources, absent and unmapped source
 *  conditions produce no remap. */
export function planConditionRemaps(
  groups: readonly StoredConditionGroup[],
  sourceFor: (key: string) => ExternalSource | null,
): ConditionRemap[] {
  const remaps: ConditionRemap[] = [];
  for (const group of groups) {
    const src = sourceFor(group.source_id);
    if (src === null || group.source_condition === null || group.source_condition === "") continue;
    const mapped = mapCondition(src, group.source_condition);
    if (!mapped.ok || mapped.condition === group.condition) continue;
    remaps.push({
      source_id: group.source_id,
      source_condition: group.source_condition,
      from: group.condition,
      to: mapped.condition,
      listings: group.listings,
    });
  }
  return remaps;
}
