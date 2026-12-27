// THI-4574 Phase 1 PR 3 — eBay adapter (spec §3, §6, §7; THI-4575 T4/T5).
// Browse API only (https://api.ebay.com/buy/browse/v1) — documented API, no
// scraping. OAuth2 client-credentials (registry env NAMES EBAY_CLIENT_ID /
// EBAY_CLIENT_SECRET): the token is fetched with Basic auth over https and
// held IN MEMORY ONLY with its expiry — never persisted, never logged, and
// the Basic header is never serialized into any error (T5). eBay compliance
// cadence (6 h revalidate / 24 h stale / 48 h remove / 7 d raw purge) rides
// the registry values pinned in PR 2 — this adapter carries no cadence
// numbers of its own.
//
// §7 verbatim: currency verbatim (no FX); the backfill query's category id
// (registry `category` field) is the search filter AND the §7.3 mapping key
// (Browse item summaries carry no categoryId — searching within the mapped
// category is the honest source-category provenance); conditionId drives
// the §7.5 map (stated-but-unmapped drops, absent defaults); itemEndDate
// marks auctions (price_basis auction / stock_state auction_live). Seller
// handles in summaries are DROPPED on the floor (T4: no contact fields).

import { AdapterCredentialError, AdapterHttpError, ClientCredentialsTokenManager, RateGate, asObject, fetchJson, str } from "../adapter-http.js";
import {
  gateListing,
  harvestImageUrls,
  newDrops,
  stripContactFields,
  parseIsoDate,
  parsePriceToCents,
} from "../quality-gate.js";
import { getExternalSource } from "../registry.js";
import type { AdapterDeps, AdapterPage, ExternalAdapter, ExternalBackfillQuery, ExternalSource, NormalizedListing } from "../types.js";

const PER_PAGE = 100; // Browse item_summary limit max

/** Image candidates from one item summary: the primary `image.imageUrl`
 *  first, then every `additionalImages[].imageUrl`. EU marketplaces
 *  (THI-4994, prod evidence 2026-12-21: 194 imageless rows, 97% EBAY_FR/
 *  EBAY_ES/EBAY_DE) frequently omit the primary `image` object entirely
 *  while carrying valid i.ebayimg.com URLs in `additionalImages` — reading
 *  only the primary field stored `images='{}'` for those rows. Missing
 *  entries are skipped downstream (harvestImageUrls keeps https-only). */
function imageCandidates(r: Record<string, unknown>): string[] {
  const candidates = [str(asObject(r.image)?.imageUrl)];
  if (Array.isArray(r.additionalImages)) {
    for (const entry of r.additionalImages) candidates.push(str(asObject(entry)?.imageUrl));
  }
  return candidates.filter((u): u is string => typeof u === "string");
}

/** "v1|123456789|0" → the stable numeric item id; plain digits pass through. */
function ebayItemId(v: unknown): string | null {
  const s = str(v);
  if (s === undefined) return null;
  const m = /^v1\|(\d+)\|\d*$/.exec(s);
  if (m !== null) return m[1]!;
  return /^\d{5,}$/.test(s) ? s : null;
}

const ITEM_BY_LEGACY_ID = "item/get_item_by_legacy_id";
const ITEMS_BY_GROUP = "item/get_items_by_item_group";

function isItemGone(err: unknown): boolean {
  return (
    err instanceof AdapterHttpError &&
    (err.endpoint === ITEM_BY_LEGACY_ID || err.endpoint === ITEMS_BY_GROUP) &&
    (err.status === 404 || err.status === 410)
  );
}

/** True when any item (variation) is not stated OUT_OF_STOCK. An item with
 *  no availability data counts as in stock: never guess "sold". */
function inStock(items: Record<string, unknown>[]): boolean {
  return items.some((item) => {
    const availabilities = Array.isArray(item.estimatedAvailabilities) ? item.estimatedAvailabilities : [];
    const statuses = availabilities.map((a) => str(asObject(a)?.estimatedAvailabilityStatus));
    return statuses.length === 0 || statuses.some((s) => s !== "OUT_OF_STOCK");
  });
}

export function createEbayAdapter(deps: AdapterDeps = {}): ExternalAdapter {
  const reg = getExternalSource("ebay");
  if (reg === null) throw new Error("ebay missing from source registry (fail-closed)");
  const src: ExternalSource = reg; // narrowed capture for closures below
  const env = deps.env ?? process.env;
  const gate = new RateGate(deps.rateIntervalMs ?? Math.ceil(1000 / src.rate_limit_rps));

  const clientId = env[src.auth.env_names.client_id ?? ""] ?? "";
  const clientSecret = env[src.auth.env_names.client_secret ?? ""] ?? "";
  if (clientId === "") throw new AdapterCredentialError("ebay", src.auth.env_names.client_id ?? "EBAY_CLIENT_ID");
  if (clientSecret === "") throw new AdapterCredentialError("ebay", src.auth.env_names.client_secret ?? "EBAY_CLIENT_SECRET");

  // OAuth2 client-credentials (shared in-memory manager, T5 posture).
  const tokens = new ClientCredentialsTokenManager({
    source: "ebay",
    // Production OAuth2 token endpoint is identity/v1 (v2 does not exist → 404; THI-4683 smoke 2026-12-20).
    tokenUrl: `${src.api_base}/identity/v1/oauth2/token`,
    clientId,
    clientSecret,
    scope: `${src.api_base}/oauth/api_scope`,
    fetchImpl: deps.fetchImpl,
    rateGate: gate,
  });

  // Browse quota counter: every data request counts, including the ones eBay
  // rejects, so the runner's budget never undercounts.
  let apiCalls = 0;

  async function get(
    path: string,
    endpoint: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    const token = await tokens.token();
    await gate.pass();
    apiCalls++;
    const { body } = await fetchJson(
      `${src.api_base}${path}`,
      { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}`, ...extraHeaders } },
      { source: "ebay", endpoint, fetchImpl: deps.fetchImpl },
    );
    const obj = asObject(body);
    if (obj === null) throw new AdapterHttpError("ebay", endpoint, 200, "bad_shape");
    return obj;
  }

  function normalizeRow(row: unknown, query: ExternalBackfillQuery, drops: ReturnType<typeof newDrops>): NormalizedListing | null {
    const r = asObject(row);
    if (r === null) {
      drops.malformed++;
      return null;
    }
    const price = asObject(r.price);
    const g = gateListing(
      src,
      {
        externalId: ebayItemId(r.itemId),
        title: r.title,
        priceCents: price === null ? null : parsePriceToCents(price.value),
        currency: price === null ? undefined : price.currency,
        sourceUrl: str(r.itemWebUrl),
        sourceCategory: str(r.categoryId),
        fallbackCategory: query.category,
        sourceCondition: str(r.conditionId),
      },
      drops,
    );
    if (g === null) return null;

    const endsAt = parseIsoDate(r.itemEndDate);
    const location = asObject(r.itemLocation);
    return {
      source_id: "ebay",
      external_id: g.externalId,
      source_url: g.sourceUrl,
      title: g.title,
      description: undefined, // item summaries carry no description in Phase 1
      category: g.category,
      source_category: g.sourceCategory,
      condition: g.condition,
      source_condition: g.sourceCondition,
      brand: str(r.brand),
      gtin: undefined,
      price_cents: g.priceCents,
      currency: g.currency,
      price_basis: endsAt !== undefined ? "auction" : "fixed",
      ends_at: endsAt,
      location: location ? [str(location.city), str(location.countryCode) ?? str(location.country)].filter(Boolean).join(", ") || undefined : undefined,
      stock_state: endsAt !== undefined ? "auction_live" : "one_off",
      images: harvestImageUrls(imageCandidates(r), 10),
      // Provenance only (never a read-path field): which eBay marketplace the
      // query rode — THI-4858 EU expansion reporting. The internal read
      // projection and cards never expose attributes.
      attributes: query.marketplace !== undefined ? { marketplace: query.marketplace } : {},
      raw: stripContactFields(r),
    };
  }

  return {
    sourceKey: "ebay",
    apiCalls: () => apiCalls,
    async search(query: ExternalBackfillQuery, page: number): Promise<AdapterPage> {
      const p = Math.max(1, Math.trunc(page));
      const qs = new URLSearchParams({
        q: query.q,
        limit: String(PER_PAGE),
        offset: String((p - 1) * PER_PAGE),
      });
      if (query.category !== undefined) qs.set("categoryIds", query.category);
      // Registry-carried Browse filter (loader-validated itemLocationCountry
      // form only) — how Portugal is reached through EBAY_ES (THI-4858).
      if (query.filter !== undefined) qs.set("filter", query.filter);
      // Per-query marketplace scoping (THI-4858): the header names the
      // marketplace; without it every query hits the EBAY_US default. Note
      // Browse silently falls back to EBAY_US for UNKNOWN ids — the loader's
      // closed enum is what keeps a registry typo from quietly cross-wiring
      // marketplaces.
      const headers: Record<string, string> = query.marketplace !== undefined ? { "X-EBAY-C-MARKETPLACE-ID": query.marketplace } : {};
      const data = await get(`/buy/browse/v1/item_summary/search?${qs.toString()}`, "item_summary/search", headers);
      const rows = Array.isArray(data.itemSummaries) ? data.itemSummaries : [];
      const drops = newDrops();
      const listings = rows.map((row) => normalizeRow(row, query, drops)).filter((l): l is NormalizedListing => l !== null);
      // hasMore: page position vs total (shape-tolerant: missing total →
      // full-page heuristic).
      const total = typeof data.total === "number" ? data.total : null;
      return { listings, dropped: drops, hasMore: total !== null ? p * PER_PAGE < total : rows.length === PER_PAGE };
    },
    // Revalidation probe. external_id is the bare legacy number (ebayItemId),
    // which `/item/{id}` never accepts (it wants "v1|N|V"): probing that path
    // answered 404 for every live listing and the runner removed 500 live rows
    // per run. Verified live 2026-12-21: get_item_by_legacy_id resolves plain
    // listings, answers 400 for multi-variation ones (whose "v1|N|0" form is
    // ALSO 404), and get_items_by_item_group resolves those with per-variation
    // availability. A listing counts as gone only on 404/410 from an ITEM
    // endpoint (never the token endpoint) or when every variation is
    // OUT_OF_STOCK.
    async fetchOne(externalId: string) {
      const legacyId = encodeURIComponent(externalId);
      try {
        const item = await get(`/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=${legacyId}`, ITEM_BY_LEGACY_ID);
        return { status: inStock([item]) ? ("active" as const) : ("removed" as const) };
      } catch (err) {
        if (isItemGone(err)) return { status: "removed" as const };
        if (!(err instanceof AdapterHttpError && err.endpoint === ITEM_BY_LEGACY_ID && err.status === 400)) throw err;
      }
      try {
        const group = await get(`/buy/browse/v1/item/get_items_by_item_group?item_group_id=${legacyId}`, ITEMS_BY_GROUP);
        const variations = Array.isArray(group.items) ? group.items.map(asObject).filter((v) => v !== null) : [];
        if (variations.length === 0) throw new AdapterHttpError("ebay", ITEMS_BY_GROUP, 200, "bad_shape");
        return { status: inStock(variations) ? ("active" as const) : ("removed" as const) };
      } catch (err) {
        if (isItemGone(err)) return { status: "removed" as const };
        throw err;
      }
    },
    // Image-only re-fetch (THI-4994 backfill): the full item carries `image`
    // + `additionalImages`; multi-variation items (the documented 400 from
    // get_item_by_legacy_id, same trigger as fetchOne) fall back to the item
    // group with candidates merged across variations in group order. Same
    // https-only cap-10 harvest as ingest; dedupe stays the caller's job.
    async fetchImages(externalId: string): Promise<string[] | null> {
      const legacyId = encodeURIComponent(externalId);
      try {
        const item = await get(`/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=${legacyId}`, ITEM_BY_LEGACY_ID);
        return harvestImageUrls(imageCandidates(item), 10);
      } catch (err) {
        if (isItemGone(err)) return null;
        if (!(err instanceof AdapterHttpError && err.endpoint === ITEM_BY_LEGACY_ID && err.status === 400)) throw err;
      }
      try {
        const group = await get(`/buy/browse/v1/item/get_items_by_item_group?item_group_id=${legacyId}`, ITEMS_BY_GROUP);
        const variations = Array.isArray(group.items) ? group.items.map(asObject).filter((v) => v !== null) : [];
        if (variations.length === 0) throw new AdapterHttpError("ebay", ITEMS_BY_GROUP, 200, "bad_shape");
        const merged: string[] = [];
        for (const v of variations) {
          merged.push(...harvestImageUrls(imageCandidates(v), 10));
          if (merged.length >= 10) break;
        }
        return merged.slice(0, 10);
      } catch (err) {
        if (isItemGone(err)) return null;
        throw err;
      }
    },
  };
}
