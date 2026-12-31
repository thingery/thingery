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

const CONDITION_SLUGS = ["new", "like_new", "very_good", "good", "fair", "poor"] as const;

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

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const backfillQuerySchema = z.strictObject({
  q: z.string().trim().min(3).max(200),
  category: z.string().trim().min(1).max(64).optional(),
  marketplace: z.enum(EBAY_MARKETPLACE_IDS).optional(),
  filter: z.string().regex(BROWSE_FILTER_RE, "filter must be itemLocationCountry:<ISO-3166 alpha-2> (single country, no braces)").optional(),
});

const backfillSchema = z
  .strictObject({
    // THI-6022 raised 32 → 64 for the Mac watchlist (53 queries); the
    // THI-4858 follow-up computer categories (this PR) need 71 total, so the
    // bound stays at the PR's 128. Arithmetic safety stays with the refine
    // below: max_listings ≤ cap_per_query × queries bounds total pages/run
    // regardless of the query count.
    queries: z.array(backfillQuerySchema).min(1).max(128),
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
    // THI-6366 B1 clamp (binding, Security THI-6363): the removed-shell purge
    // (sync-runner Phase F) is irreversible, so the retention horizon is
    // validated fail-closed AT PARSE TIME — outside [30, 3650] the loader
    // throws and the registry never loads (no partial registry, T5). The
    // message names the clamp reason, so the failure log carries the why.
    // Optional: absent ⇒ the runner's 180d default (SHELL_RETENTION_DEFAULT_DAYS).
    shell_retention_days: z
      .number()
      .int()
      .min(30, "shell_retention_days below 30 would put dedup/revival diagnostics one keystroke from near-immediate purge of the removed pile")
      .max(3650, "shell_retention_days above 3650 would let the removed pile grow unbounded (the exact THI-6313 failure mode)")
      .optional(),
    rate_limit_rps: z.number().min(0.5).max(10),
    daily_call_budget: z
      .strictObject({
        calls: z.number().int().min(100).max(1_000_000),
        reset_timezone: z.string().refine(isTimeZone, "reset_timezone must be an IANA time zone (e.g. America/Los_Angeles)"),
      })
      .optional(),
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

/** Reserved top-level section (THI-5240): per-reputation-platform exact-host
 *  allowlists for seller profile URLs (`profile_hosts`). It lives in THIS file
 *  so the write-path pin has one source of truth — the same registry the
 *  listings pipeline reads — and never a per-route hardcode. Platforms are
 *  KEY_RE slugs (open set; a new reputation platform arrives here together
 *  with its routes-side platform enum amendment); hosts are the same exact
 *  lowercase HOST_RE shape as redirect_domains (no scheme/path/port/wildcard),
 *  1–32 per platform, duplicates rejected. Fail-closed both ways: the section
 *  is OPTIONAL at load — absent ⇒ empty allowlist ⇒ every profile_url is
 *  rejected at the write path (dark by default, like REPUTATION_DISPLAY's
 *  default-empty allowlist) — and present-but-invalid ⇒ ExternalRegistryError,
 *  the registry never partially loads. The key is stripped before source
 *  validation, so it can never collide with a listing source and
 *  getExternalSource("reputation") stays null. */
const REPUTATION_SECTION_KEY = "reputation";

const reputationSectionSchema = z
  .strictObject({
    profile_hosts: z.record(
      z.string().regex(KEY_RE, "reputation platform key must be a lowercase slug"),
      z
        .array(z.string().regex(HOST_RE, "profile host must be an exact lowercase host (no scheme/path/port/wildcard)"))
        .min(1)
        .max(32)
        .refine((hosts) => new Set(hosts).size === hosts.length, { message: "profile_hosts entries must be unique" }),
    ),
  })
  .refine((v) => Object.keys(v.profile_hosts).length > 0, {
    message: "reputation.profile_hosts must carry at least one platform",
  });

export type ReputationProfileHosts = Readonly<Record<string, readonly string[]>>;

/** Peel + validate the reserved reputation section from a raw parsed
 *  registry document. Returns an empty map when the section is absent (the
 *  write-path pin then rejects every profile_url — fail-closed). Throws
 *  ExternalRegistryError on ANY violation (T5: never partially load). */
export function parseReputationProfileHosts(raw: unknown): ReputationProfileHosts {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const section = (raw as Record<string, unknown>)[REPUTATION_SECTION_KEY];
  if (section === undefined) return {};
  const result = reputationSectionSchema.safeParse(section);
  if (!result.success) {
    throw new ExternalRegistryError(
      result.error.issues.map((i) => `${REPUTATION_SECTION_KEY}.${i.path.join(".") || "<root>"}: ${i.message}`),
    );
  }
  const out: Record<string, readonly string[]> = {};
  for (const [platform, hosts] of Object.entries(result.data.profile_hosts)) {
    out[platform] = [...hosts].sort();
  }
  return out;
}

/** Strip the reserved key so the source-record validator never sees it. */
function stripReputationSection(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const copy = { ...(raw as Record<string, unknown>) };
  delete copy[REPUTATION_SECTION_KEY];
  return copy;
}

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
 *  fields, wrong types, missing fields, broken invariants (THI-4575 T5).
 *  The reserved `reputation` section (THI-5240) is peeled first — validate it
 *  with parseReputationProfileHosts; here it is only removed so it cannot be
 *  mistaken for a listing source. */
export function parseExternalRegistry(raw: unknown): ExternalSource[] {
  const result = registrySchema.safeParse(stripReputationSection(raw));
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
let reputationHostsCache: ReputationProfileHosts | null = null;

/** Load (once, cached) and validate the registry — sources AND the reserved
 *  reputation profile-host section. Throws rather than serving a partial
 *  registry. */
export function loadExternalRegistry(): ExternalSource[] {
  if (cache === null) {
    const raw = JSON.parse(readFileSync(registryPath(), "utf8")) as unknown;
    reputationHostsCache = parseReputationProfileHosts(raw);
    cache = parseExternalRegistry(raw);
  }
  return cache;
}

/** Exact-host allowlist for a reputation platform's seller profile URLs
 *  (THI-5240 write-path pin). Null when the platform has no entry or the
 *  section is absent — callers MUST treat null as "reject everything". */
export function reputationProfileHostsFor(platform: string): ReadonlySet<string> | null {
  loadExternalRegistry();
  const hosts = reputationHostsCache?.[platform];
  return hosts ? new Set(hosts) : null;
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
  reputationHostsCache = null;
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
