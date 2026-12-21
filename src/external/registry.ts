// THI-4574 Phase 1 — source-registry loader (spec `spec` rev 2 §3/§6/§7;
// Security verdict THI-4575, constraint **T5** binds this file).
//
// The registry is DATA, not code (src/external/registry.json, PR-reviewed):
// per-source display/attribution/legal fields, API base, auth mode with env
// NAMES only (values live in VPS env — never the repo), exact redirect
// hosts, cadence/staleness/retention, backfill query set + caps, and the
// condition/category mapping tables (spec §7.5/§7.3). Consumers:
//   - the sync runner + adapters (PRs 3–5) — provenance gate: a --source
//     key absent from this file is refused, so RED sources (Grailed,
//     Vinted, Kleinanzeigen, Craigslist, FB Marketplace) are structurally
//     un-ingestable;
//   - the redirector external branch (PR 6) — exact-origin allow-list.
//
// Fail-closed by construction (T5): the loader validates with a strict
// schema — an unknown field ANYWHERE, a wrong type, a missing required
// field, or a broken invariant (remove_after ≤ stale_after, non-https
// api_base, non-exact-host redirect domain, credential-shaped env name)
// THROWS and the registry refuses to load. No partial registry is ever
// served. Category slugs mirror the db/schema.sql categories seed; the
// regression test re-pins that set so the two cannot drift silently.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import type { ExternalBackfillQuery, ExternalSource } from "./types.js";

/** Thingery category slugs (db/schema.sql categories VALUES seed —
 *  departments + leaves). The registry maps into THIS closed set only;
 *  tests/external-registry.test.ts parses schema.sql and re-pins it. */
const CATEGORY_SLUGS = [
  "fashion", "kids", "electronics", "home", "media", "hobbies", "sports", "other",
  "clothing", "shoes", "sneakers", "bags", "accessories", "beauty",
  "baby", "baby-gear", "kids-clothing", "toys",
  "phones", "computers", "cameras", "games", "pc-components", "networking", "nas",
  "camera-lenses", "camera-accessories", "appliances", "furniture", "garden-diy",
  "tools", "pets", "books", "music", "collectibles", "board-games",
  "instruments", "bikes", "outdoor",
] as const;

const CONDITION_SLUGS = ["new", "like_new", "good", "fair", "poor"] as const;

/** Source-registry key: lowercase slug (provenance gate token). */
const KEY_RE = /^[a-z][a-z0-9-]*$/;
/** Env NAME only (T5): ALL_SNAKE_UPPERCASE — a credential-shaped value
 *  (lowercase, `sk-…`, URL, JWT-ish dots) cannot satisfy this pattern, so a
 *  pasted value cannot sneak into the PR-reviewed file. */
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{3,}$/;
/** Exact host form (THI-4575 T2: exact-origin equality, no subdomain
 *  wildcards in Phase 1): lowercase registrable-domain shape, no scheme,
 *  no path, no port, no leading dot, no `*`. */
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

const envNamesSchema = z
  .strictObject({
    token: z.string().regex(ENV_NAME_RE, "env name must be ALL_CAPS_SNAKE (names only, never values)").optional(),
    client_id: z.string().regex(ENV_NAME_RE).optional(),
    client_secret: z.string().regex(ENV_NAME_RE).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "auth.env_names must carry at least one env name" });

const authSchema = z
  .strictObject({
    mode: z.enum(["none", "bearer_token", "client_credentials"]),
    optional: z.boolean(),
    env_names: envNamesSchema,
  })
  .refine(
    (v) => {
      // Mode/name pairing (fail-closed on misconfig):
      //   none → anonymous-capable; any env names are tier upgrades.
      //   bearer_token → exactly `token`. client_credentials → exactly the
      //   client pair. optional === (mode === 'none') in Phase 1 data.
      if (v.mode === "bearer_token") return v.env_names.token !== undefined && v.env_names.client_id === undefined && v.env_names.client_secret === undefined;
      if (v.mode === "client_credentials") return v.env_names.client_id !== undefined && v.env_names.client_secret !== undefined && v.env_names.token === undefined;
      return v.optional === true; // mode 'none'
    },
    { message: "auth mode/env_names/optional combination is invalid" },
  );

/** eBay marketplace IDs (X-EBAY-C-MARKETPLACE-ID). Closed enum on purpose:
 *  Browse silently FALLS BACK to EBAY_US for an unknown marketplace, so a
 *  typo'd registry value would quietly pollute US results — the exact
 *  silent-wrongness the fail-closed loader exists to prevent. This is the
 *  live-supported set (verified 2026-12-21 THI-4858: an EBAY_PT Browse call
 *  enumerates the supported list; PT is absent — covered via EBAY_ES plus
 *  an itemLocationCountry filter instead). */
const EBAY_MARKETPLACE_IDS = [
  "EBAY_AT", "EBAY_AU", "EBAY_BE", "EBAY_CA", "EBAY_CH", "EBAY_DE",
  "EBAY_ES", "EBAY_FR", "EBAY_GB", "EBAY_HK", "EBAY_IE", "EBAY_IT",
  "EBAY_NL", "EBAY_PL", "EBAY_SG", "EBAY_US",
] as const;

/** The ONLY Browse filter the registry may carry: a single ISO-3166 alpha-2
 *  country (NO curly braces — braces are silently ignored by Browse,
 *  verified live THI-4858). Keep narrow: unknown/misspelled filter fields
 *  are ignored by eBay rather than rejected, so anything wider than this
 *  pattern risks the same silent-no-op failure mode. */
const BROWSE_FILTER_RE = /^itemLocationCountry:[A-Z]{2}$/;

const COUNTRY_RE = /^[A-Z]{2}$/;
const EBAY_MARKETPLACE_COUNTRY_RE = /^EBAY_([A-Z]{2})$/;
const LOCATION_FILTER_COUNTRY_RE = /^itemLocationCountry:([A-Z]{2})$/;

const backfillQuerySchema = z.strictObject({
  q: z.string().trim().min(3).max(200),
  category: z.string().trim().min(1).max(64).optional(),
  marketplace: z.enum(EBAY_MARKETPLACE_IDS).optional(),
  filter: z.string().regex(BROWSE_FILTER_RE, "filter must be itemLocationCountry:<ISO-3166 alpha-2> (single country, no braces)").optional(),
});

const backfillSchema = z
  .strictObject({
    queries: z.array(backfillQuerySchema).min(1).max(32),
    cap_per_query: z.number().int().min(1).max(2000),
    max_listings: z.number().int().min(1).max(16000),
  })
  .refine((v) => v.max_listings <= v.cap_per_query * v.queries.length, {
    message: "backfill.max_listings must be ≤ cap_per_query × queries",
  });

const sourceSchema = z
  .strictObject({
    key: z.string().regex(KEY_RE),
    display_name: z.string().trim().min(1).max(120),
    attribution: z.string().trim().min(1).max(300),
    legal_note: z.string().trim().min(1).max(500),
    api_base: z
      .string()
      .trim()
      .refine((s) => {
        // https origin (+ optional base path). No userinfo, query, hash,
        // credentials, or trailing slash — the adapters join endpoint paths.
        try {
          const u = new URL(s);
          return (
            u.protocol === "https:" &&
            u.username === "" &&
            u.password === "" &&
            u.search === "" &&
            u.hash === "" &&
            (u.pathname === "/" || !u.pathname.endsWith("/"))
          );
        } catch {
          return false;
        }
      }, "api_base must be an https origin with an optional base path (no query/hash/userinfo/trailing slash)"),
    auth: authSchema,
    redirect_domains: z
      .array(z.string().regex(HOST_RE, "redirect host must be an exact lowercase host (no scheme/path/port/wildcard)"))
      .min(1)
      .max(10)
      .refine((hosts) => new Set(hosts).size === hosts.length, { message: "redirect_domains must be unique" }),
    revalidate_hours: z.number().int().min(1).max(720),
    stale_after_hours: z.number().int().min(1).max(2160),
    remove_after_hours: z.number().int().min(2).max(8760),
    raw_retention_days: z.number().int().min(1).max(365),
    rate_limit_rps: z.number().min(0.5).max(10),
    backfill: backfillSchema,
    condition_map: z.record(z.string().min(1).max(64), z.enum(CONDITION_SLUGS)),
    condition_default_when_absent: z.enum(CONDITION_SLUGS),
    category_map: z.record(z.string().min(1).max(64), z.enum(CATEGORY_SLUGS)),
    coverage: z
      .record(
        z.string().regex(COUNTRY_RE, "coverage keys must be ISO-3166 alpha-2 countries (uppercase)"),
        z
          .array(z.enum(CATEGORY_SLUGS))
          .min(1)
          .refine((slugs) => new Set(slugs).size === slugs.length, { message: "coverage categories must be unique" }),
      )
      .optional(),
  })
  .refine((v) => v.remove_after_hours > v.stale_after_hours, {
    message: "remove_after_hours must be > stale_after_hours (stale first, then removed — spec §3)",
  })
  .refine(
    (v) =>
      // Map keys are matched against ADAPTER-NORMALIZED source values
      // (normalizeSourceValue below), so the hand-authored registry keys
      // must already be canonical — an uppercase/spaced key would silently
      // never match, which fail-closed refuses here instead.
      Object.keys(v.condition_map).every((k) => normalizeSourceValue(k) === k) &&
      Object.keys(v.category_map).every((k) => normalizeSourceValue(k) === k),
    { message: "condition_map/category_map keys must be pre-normalized (lowercase, trimmed, single spaces)" },
  );

const registrySchema = z.record(z.string().regex(KEY_RE), sourceSchema);

/** Aggregate, human-readable loader failure. The registry NEVER partially
 *  loads: callers either get all validated sources or a thrown error. */
export class ExternalRegistryError extends Error {
  constructor(issues: string[]) {
    super(`external registry rejected (fail-closed): ${issues.join("; ")}`);
    this.name = "ExternalRegistryError";
  }
}

/** Canonical form for raw source condition/category values before a
 *  registry-map lookup (shared by the adapters in PRs 3–4): lowercase,
 *  whitespace-collapsed, trimmed. Keys in registry.json must already be in
 *  this form (enforced by the loader). */
export function normalizeSourceValue(raw: string): string {
  return raw.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Validate a raw parsed registry object. Returns the source list ordered by
 *  registry key. Throws ExternalRegistryError on ANY violation — unknown
 *  fields, wrong types, missing fields, broken invariants (THI-4575 T5). */
export function parseExternalRegistry(raw: unknown): ExternalSource[] {
  const result = registrySchema.safeParse(raw);
  if (!result.success) {
    throw new ExternalRegistryError(
      result.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`),
    );
  }
  const keys = Object.keys(result.data).sort();
  const sources = keys.map((dictKey) => {
    const s = result.data[dictKey] as z.infer<typeof sourceSchema>;
    if (s.key !== dictKey) {
      throw new ExternalRegistryError([`${dictKey}: object key must equal its "key" field ("${s.key}")`]);
    }
    return s as ExternalSource;
  });
  return sources;
}

/** Resolve registry.json next to this module. Works from src/ (vitest, tsx
 *  operator scripts) AND from dist/ — `npm run build` copies the JSON beside
 *  the compiled module so the shipped image/package serves the same data. */
function registryPath(): string {
  return fileURLToPath(new URL("./registry.json", import.meta.url));
}

let cache: ExternalSource[] | null = null;

/** Load (once, cached) and validate the registry. Throws rather than
 *  serving a partial registry. */
export function loadExternalRegistry(): ExternalSource[] {
  if (cache === null) {
    cache = parseExternalRegistry(JSON.parse(readFileSync(registryPath(), "utf8")) as unknown);
  }
  return cache;
}

/** Provenance gate accessor (spec §7.7): an unknown key returns null — the
 *  runner and redirector must refuse, never guess. */
export function getExternalSource(key: string): ExternalSource | null {
  if (typeof key !== "string" || !KEY_RE.test(key)) return null;
  return loadExternalRegistry().find((s) => s.key === key) ?? null;
}

/** All registered source keys (sorted). */
export function externalSourceKeys(): string[] {
  return loadExternalRegistry().map((s) => s.key);
}

/** Test seam: drop the cache so a mutated registry.json is re-read. */
export function resetExternalRegistryForTests(): void {
  cache = null;
}

/** The country a backfill query reaches. A location filter wins over the
 *  marketplace (Portugal rides EBAY_ES filtered to PT); null when the query
 *  carries neither. */
export function queryCountry(query: ExternalBackfillQuery): string | null {
  const filtered = query.filter?.match(LOCATION_FILTER_COUNTRY_RE);
  if (filtered) return filtered[1]!;
  const market = query.marketplace?.match(EBAY_MARKETPLACE_COUNTRY_RE);
  return market ? market[1]! : null;
}

export interface CoverageGap {
  country: string;
  category: string;
}

/** Declared (country, category) pairs that no backfill query reaches. A
 *  query reaches a pair when its country matches and its source category
 *  maps to that Thingery slug. Empty when the source declares no coverage. */
export function coverageGaps(src: ExternalSource): CoverageGap[] {
  if (src.coverage === undefined) return [];
  const reached = new Set<string>();
  for (const query of src.backfill.queries) {
    const country = queryCountry(query);
    const category = query.category === undefined ? undefined : src.category_map[normalizeSourceValue(query.category)];
    if (country !== null && category !== undefined) reached.add(`${country}:${category}`);
  }
  const gaps: CoverageGap[] = [];
  for (const [country, categories] of Object.entries(src.coverage)) {
    for (const category of categories) {
      if (!reached.has(`${country}:${category}`)) gaps.push({ country, category });
    }
  }
  return gaps;
}

/** Exposed for the schema-drift regression test only. */
export const REGISTRY_CATEGORY_SLUGS: readonly string[] = CATEGORY_SLUGS;

export type { ExternalBackfillQuery };
