// THI-4574 Phase 1 — adapter factory keyed by source-registry key. The
// provenance gate lives HERE and in the runner: an unknown/unregistered key
// returns null (refuse, never guess — spec §7.7). Sources registered in the
// registry but whose adapter has not shipped yet also return null (the
// runner reports a run error; they are never silently skipped).

import { createAllegroAdapter } from "./allegro.js";
import { createDiscogsAdapter } from "./discogs.js";
import { createEbayAdapter } from "./ebay.js";
import { createMarktplaatsAdapter } from "./marktplaats.js";
import { createReverbAdapter } from "./reverb.js";
import type { AdapterDeps, ExternalAdapter } from "../types.js";

const FACTORIES: Record<string, (deps: AdapterDeps) => ExternalAdapter> = {
  reverb: createReverbAdapter,
  ebay: createEbayAdapter,
  discogs: createDiscogsAdapter,
  allegro: createAllegroAdapter,
  marktplaats: createMarktplaatsAdapter,
};

export function createExternalAdapter(sourceKey: string, deps: AdapterDeps = {}): ExternalAdapter | null {
  const factory = FACTORIES[sourceKey];
  return factory === undefined ? null : factory(deps);
}

/** Keys with a shipped adapter (all five GREEN sources as of PR 4). */
export function adapterSourceKeys(): string[] {
  return Object.keys(FACTORIES).sort();
}
