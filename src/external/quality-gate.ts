// THI-4574 Phase 1 — the §7 filtering rules, encoded once and shared by
// every adapter ("spec §7 filters verbatim"). Order of enforcement per
// candidate: category gate (§7.3) → condition mapping (§7.5) → quality gate
// (§7.4). Any failure DROPS the listing (counted in the adapter page's drop
// tally, surfaced in run details as counts/reasons only — THI-4575 T4
// shape). No region/destination filter (§7.1) and no FX conversion (§7.2)
// exist here: currency is stored verbatim; source data flows through
// untouched beyond the mappings in the registry.

import { normalizeSourceValue } from "./registry.js";
import type { ExternalCondition, ExternalSource } from "./types.js";

/** Drop tallies (counts only — no payloads, T4). */
export interface AdapterDrops {
  unmapped_category: number;
  unmapped_condition: number;
  quality: number;
  malformed: number;
}

export function newDrops(): AdapterDrops {
  return { unmapped_category: 0, unmapped_condition: 0, quality: 0, malformed: 0 };
}

/** §7.4: https-only, no userinfo, ≤2048 chars, and EXACT WHATWG host
 *  equality against the source's registry redirect hosts (defense in depth
 *  at write time — the click-time THI-3146 discipline in PR 6 stays the
 *  authoritative gate). Returns the validated URL string or null. */
export function validateSourceUrl(src: ExternalSource, raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username !== "" || u.password !== "") return null;
  return src.redirect_domains.includes(u.hostname) ? u.toString() : null;
}

/** Own-property-only map read (THI-4697). The lookup keys come from REMOTE
 *  source rows; the maps are plain JSON-parsed objects whose prototype is
 *  Object.prototype, so a bare bracket read also resolves inherited members.
 *  Lowercase normalization leaves "constructor" and "__proto__" reachable —
 *  both return truthy non-string objects that silently PASSED the §7.3/§7.5
 *  fail-closed gate instead of dropping the row. `Object.hasOwn` pins the
 *  read to registry-authored keys without blocking legitimate own keys that
 *  collide with inherited names (JSON.parse owns them, e.g. "constructor"). */
function ownLookup<V>(map: Record<string, V>, key: string): V | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** §7.3: the source category must be present AND map to a registry slug;
 *  anything else drops. Source taxonomies nest with "/"-separated paths
 *  ("Electric Guitars / Solid Body"); when the full stated path misses the
 *  map, the nearest mapped ancestor SEGMENT wins — every fallback candidate
 *  is still a name the source itself stated (never synthesized). Bootstrap
 *  finding 2026-12-19 (THI-4574): Reverb v3.0 serves such paths where the
 *  registry keys only cover top-level names. */
export function mapCategory(src: ExternalSource, raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const normalized = normalizeSourceValue(raw);
  const direct = ownLookup(src.category_map, normalized);
  if (direct) return direct;
  for (const segment of normalized.split("/")) {
    const mapped = ownLookup(src.category_map, segment.trim());
    if (mapped) return mapped;
  }
  return null;
}

/** §7.5: stated-but-unmapped conditions DROP (never guess); an ABSENT
 *  condition takes the registry default ('good'). */
export function mapCondition(
  src: ExternalSource,
  raw: unknown,
): { ok: true; condition: ExternalCondition } | { ok: false } {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: true, condition: src.condition_default_when_absent };
  }
  const mapped = ownLookup(src.condition_map, normalizeSourceValue(raw));
  return mapped ? { ok: true, condition: mapped } : { ok: false };
}

/** Decimal string/number → integer cents, float-free (string parse only).
 *  Null for anything non-numeric, negative, zero, or >2dp — §7.4 requires a
 *  present, positive price. */
export function parsePriceToCents(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    value = String(value);
  }
  if (typeof value !== "string") return null;
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (m === null) return null;
  const whole = m[1]!;
  const frac = (m[2] ?? "").padEnd(2, "0");
  const cents = Number(whole) * 100 + Number(frac);
  return cents > 0 && Number.isSafeInteger(cents) ? cents : null;
}

/** ISO-8601 datetime string or nothing (auctions only). */
export function parseIsoDate(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const ts = Date.parse(value);
  return Number.isNaN(ts) ? undefined : new Date(ts).toISOString();
}

/** Shared candidate→NormalizedListing gate. `raws` carries the raw source
 *  fields; `built` carries adapter-built strings (title/price already
 *  parsed by the caller). Category provenance policy (spec §7.3): the
 *  ROW-level category is preferred; the backfill query's registry category
 *  (`fallbackCategory`) is used only when the row-level value is absent or
 *  unmapped — the registry queries are curated with a named category, and
 *  the raw row stays in `raw` for audit. Returns null + increments the
 *  matching drop counter on any gate failure. */
export function gateListing(
  src: ExternalSource,
  candidate: {
    externalId: string | null | undefined;
    title: unknown;
    priceCents: number | null;
    currency: unknown;
    sourceUrl: unknown;
    sourceCategory: unknown;
    fallbackCategory?: unknown;
    sourceCondition: unknown;
  },
  drops: AdapterDrops,
): { externalId: string; title: string; priceCents: number; currency: string; sourceUrl: string; category: string; condition: ExternalCondition; sourceCategory: string; sourceCondition: string | undefined } | null {
  if (typeof candidate.externalId !== "string" || candidate.externalId.length === 0 || candidate.externalId.length > 256) {
    drops.malformed++;
    return null;
  }
  let rawCategory = candidate.sourceCategory;
  if (mapCategory(src, rawCategory) === null && candidate.fallbackCategory !== undefined) {
    rawCategory = candidate.fallbackCategory;
  }
  const category = mapCategory(src, rawCategory);
  if (category === null) {
    drops.unmapped_category++;
    return null;
  }
  const cond = mapCondition(src, candidate.sourceCondition);
  if (!cond.ok) {
    drops.unmapped_condition++;
    return null;
  }
  // §7.4 quality gate: title ≥3 chars, price > 0, valid registry-domain
  // https URL, ISO 3-letter currency (§7.2: verbatim, never converted).
  const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
  const url = validateSourceUrl(src, candidate.sourceUrl);
  const currency = typeof candidate.currency === "string" ? candidate.currency : "";
  if (title.length < 3 || candidate.priceCents === null || url === null || !/^[A-Z]{3}$/.test(currency)) {
    drops.quality++;
    return null;
  }
  return {
    externalId: candidate.externalId,
    title,
    priceCents: candidate.priceCents,
    currency,
    sourceUrl: url,
    category,
    condition: cond.condition,
    sourceCategory: normalizeSourceValue(String(rawCategory)),
    sourceCondition: typeof candidate.sourceCondition === "string" && candidate.sourceCondition.length > 0 ? String(candidate.sourceCondition) : undefined,
  };
}

/** T4 (THI-4575): no seller contact fields (email/phone/handle) survive to
 *  Phase 1 storage. Source rows may carry them anywhere in the payload —
 *  shallow-strip the known contact keys from the `raw` snapshot before it
 *  is returned. The rest stays verbatim for audit. */
const CONTACT_KEYS = ["seller", "sellerInfo", "shop", "shop_name", "contact"];
export function stripContactFields(raw: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...raw };
  for (const key of CONTACT_KEYS) delete copy[key];
  return copy;
}

/** https-only image URL harvest (≤cap). Non-https or unparseable entries
 *  are skipped silently — images are cosmetic, not gate material. */
export function harvestImageUrls(rows: unknown, cap: number): string[] {
  if (!Array.isArray(rows)) return [];
  const out: string[] = [];
  for (const row of rows) {
    const url = typeof row === "string" ? tryUrl(row) : null;
    if (url !== null && out.length < cap) out.push(url);
    if (out.length >= cap) break;
  }
  return out;

  function tryUrl(v: string): string | null {
    try {
      const u = new URL(v);
      return u.protocol === "https:" ? u.toString() : null;
    } catch {
      return null;
    }
  }
}
