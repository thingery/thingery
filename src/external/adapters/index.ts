// THI-4574 Phase 1 — adapter factory keyed by source-registry key. The
// provenance gate lives HERE and in the runner: an unknown/unregistered key
// returns null (refuse, never guess — spec §7.7). Sources registered in the
// registry but whose adapter has not shipped yet also return null (the
// runner reports a run error; they are never silently skipped).

import { createEbayAdapter } from "./ebay.js";
import { createReverbAdapter } from "./reverb.js";
import type { AdapterDeps, ExternalAdapter } from "../types.js";

const FACTORIES: Record<string, (deps: AdapterDeps) => ExternalAdapter> = {
  reverb: createReverbAdapter,
  ebay: createEbayAdapter,
  // PR 4: discogs, allegro, marktplaats (registered in the registry from
  // PR 2 — adapters intentionally land after the GREEN-1 pair).
};

export function createExternalAdapter(sourceKey: string, deps: AdapterDeps = {}): ExternalAdapter | null {
  const factory = FACTORIES[sourceKey];
  return factory === undefined ? null : factory(deps);
}

/** Keys with a shipped adapter (registry may list more — that gap is a run
 *  error in the runner, never a silent skip). */
export function adapterSourceKeys(): string[] {
  return Object.keys(FACTORIES).sort();
}
