// THI-4574 Phase 1 — external-feed ingestion shared vocabulary (spec `spec`
// rev 2 §3/§4/§7). Pure types only: no I/O, no DB, no adapter code. The
// status/condition/price enums MIRROR the db/schema.sql CHECKs added by
// schema PR thingery#700 (external_listings) — the two sides encode the same
// machine; tests/external-registry.test.ts pins the category slugs against
// the schema seed so the registry cannot drift from the DB enum.

/** external_listings.status (schema CHECK; sync engine owns transitions —
 *  spec §3 state machine: active → stale → removed, re-observation revives,
 *  blocked is admin-only both ways). */
export type ExternalListingStatus = "active" | "stale" | "removed" | "blocked";

/** items-compatible condition enum (same 5 slugs as first-party items). */
export type ExternalCondition = "new" | "like_new" | "very_good" | "good" | "fair" | "poor";

/** external_listings.price_basis (auctions carry ends_at). */
export type ExternalPriceBasis = "fixed" | "auction" | "cash" | "credit" | "exchange";

/** external_listings.stock_state. */
export type ExternalStockState = "in_stock" | "one_off" | "auction_live" | "unknown";

/** How a source authenticates (spec §3): anonymous, a bearer token (optional
 *  Reverb token), or OAuth2 client-credentials (eBay, Allegro,
 *  Marktplaats at signup). The registry carries env NAMES only — values live
 *  in VPS env (THI-4575 T5: never in the repo, never logged). */
export type ExternalAuthMode = "none" | "bearer_token" | "client_credentials";

/** One curated backfill query (spec §13.2 — proposed here, tunable by
 *  registry PR without re-review). `category` is the source's own category
 *  identifier where the API filters by it (eBay: numeric category id).
 *  `marketplace` scopes the query to one source marketplace (eBay Browse:
 *  the X-EBAY-C-MARKETPLACE-ID header; adapters that have no marketplace
 *  concept ignore it — THI-4858). `filter` is a whitelisted Browse filter
 *  (loader-validated: currently ONLY `itemLocationCountry:<ISO-2>`), used
 *  to reach a country with no own marketplace — Portugal rides EBAY_ES. */
export interface ExternalBackfillQuery {
  q: string;
  category?: string;
  marketplace?: string;
  filter?: string;
}

/** One validated registry source (loader output — see registry.ts). */
export interface ExternalSource {
  key: string;
  display_name: string;
  /** §9: renders on every card/detail page; disclaimer is not flag-gated. */
  attribution: string;
  legal_note: string;
  /** https origin (+ optional base path) of the documented API. */
  api_base: string;
  auth: {
    mode: ExternalAuthMode;
    /** Anonymous-capable at launch; env credentials upgrade the tier. */
    optional: boolean;
    env_names: { token?: string; client_id?: string; client_secret?: string };
  };
  /** Exact hosts (WHATWG host form, no wildcards — THI-4575 T2) whose
   *  origins a source_url may target at click time. */
  redirect_domains: string[];
  revalidate_hours: number;
  stale_after_hours: number;
  remove_after_hours: number;
  raw_retention_days: number;
  /** Removed-shell retention (THI-6366 Phase F): a `removed` row is purged
   *  IRREVERSIBLY once older than this many days (observed_at horizon).
   *  Independent of raw_retention_days — that bounds payload weight, this
   *  bounds ROWS. Optional: absent ⇒ the runner's 180d default. The loader
   *  fail-closed clamps [30, 3650] (B1, binding Security THI-6363): a typo'd
   *  0/negative must never be one keystroke from purging a source's entire
   *  removed pile. */
  shell_retention_days?: number;
  rate_limit_rps: number;
  /** Daily API call quota the source enforces (eBay Browse: calls per
   *  calendar day in `reset_timezone`). The runner counts its own calls
   *  against `calls` and stops before the source starts answering 429.
   *  Optional: sources without a known daily quota run uncapped. */
  daily_call_budget?: { calls: number; reset_timezone: string };
  backfill: { queries: ExternalBackfillQuery[]; cap_per_query: number; max_listings: number };
  /** Raw source condition (normalized: lowercase, whitespace-collapsed) →
   *  Thingery slug. Stated-but-unmapped → the listing is DROPPED, never
   *  guessed (spec §7.5). */
  condition_map: Record<string, ExternalCondition>;
  /** Default only when the source states no condition at all. */
  condition_default_when_absent: ExternalCondition;
  /** Raw source category (normalized like condition keys) → Thingery
   *  category slug; unmapped categories drop, counted in run details
   *  (spec §7.3). */
  category_map: Record<string, string>;
  /** Target coverage: ISO-3166 alpha-2 country → Thingery category slugs the
   *  backfill must reach there. Declared once per source so a gap (a
   *  category searched in one market but not another) fails CI instead of
   *  going unnoticed. Optional: sources whose queries carry no country stay
   *  undeclared. Checked by coverageGaps() in registry.ts. */
  coverage?: Record<string, string[]>;
}

/** The normalized write shape adapters hand to the sync runner (maps onto
 *  external_listings columns; `raw` keeps the original payload for the
 *  audit/re-map trail, purged past the source's raw_retention_days — T4).
 *  No seller contact fields (email/phone/handle) exist here by design (T4). */
export interface NormalizedListing {
  source_id: string;
  external_id: string;
  /** Canonical deep link — https, registry-domain validated at write time
   *  AND re-validated at click time (defense in depth, never a substitute). */
  source_url: string;
  title: string;
  description?: string;
  category: string;
  source_category?: string;
  condition: ExternalCondition;
  source_condition?: string;
  brand?: string;
  model?: string;
  gtin?: string;
  price_cents: number;
  currency: string;
  price_basis: ExternalPriceBasis;
  ends_at?: string;
  location?: string;
  stock_state: ExternalStockState;
  images: string[];
  attributes: Record<string, unknown>;
  raw: Record<string, unknown>;
}

/** Adapter verdict for one revalidation probe (spec §3): observed-alive or
 *  source-signals-gone. Errors are the adapter's own thrown/handled failures
 *  (status codes only in logs — never response bodies, T5). */
export type FetchOneResult = { status: "active" } | { status: "removed" };

/** One search page. `dropped` carries the §7 drop tallies (counts only —
 *  the runner aggregates them into run `details`, never payloads — T4). */
export interface AdapterPage {
  listings: NormalizedListing[];
  dropped: {
    unmapped_category: number;
    unmapped_condition: number;
    quality: number;
    malformed: number;
  };
  hasMore: boolean;
}

/** The per-source adapter contract (spec §3): plain `fetch`, zero new npm
 *  dependencies. `search` walks the backfill query set (runner enforces
 *  caps/pagination); `fetchOne` probes one id for revalidation. */
export interface ExternalAdapter {
  readonly sourceKey: string;
  search(query: ExternalBackfillQuery, page: number): Promise<AdapterPage>;
  fetchOne(externalId: string): Promise<FetchOneResult>;
  /** Image-only re-fetch of one id (THI-4994 backfill): the https-harvested
   *  image URLs (same ingest harvest: https-only, cap 10) the source serves
   *  for this listing TODAY. `[]` = listing exists, no images at source;
   *  `null` = listing gone (404/410 — skipped by the caller, it retires via
   *  the normal probe/TTL sweep, never deleted here). Optional: sources
   *  without a per-id read simply don't implement it. Transport/auth errors
   *  throw (status codes only — never bodies, T5). */
  fetchImages?(externalId: string): Promise<string[] | null>;
  /** Quota-counted API requests made so far by this adapter instance
   *  (OAuth token requests excluded: they are not part of the data API
   *  quota). Optional: the runner falls back to probes + pages. */
  apiCalls?(): number;
}

/** Injectable seams so tests run fully offline against recorded fixtures
 *  (no network, no real time, no real env). */
export interface AdapterDeps {
  fetchImpl?: typeof fetch;
  /** Credential lookup override (defaults to process.env). */
  env?: Record<string, string | undefined>;
  /** Rate-gate interval override; 0 disables pacing (tests). */
  rateIntervalMs?: number;
}
