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

import { AdapterCredentialError, AdapterHttpError, RateGate, asObject, fetchJson, str } from "../adapter-http.js";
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

/** "v1|123456789|0" → the stable numeric item id; plain digits pass through. */
function ebayItemId(v: unknown): string | null {
  const s = str(v);
  if (s === undefined) return null;
  const m = /^v1\|(\d+)\|\d*$/.exec(s);
  if (m !== null) return m[1]!;
  return /^\d{5,}$/.test(s) ? s : null;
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

  // OAuth2 client-credentials: in-memory cache keyed on expiry. The token
  // value never leaves this closure except into the Authorization header.
  let cachedToken: { value: string; expiresAtMs: number } | null = null;
  async function bearerToken(): Promise<string> {
    const now = Date.now();
    if (cachedToken !== null && cachedToken.expiresAtMs - 60_000 > now) return cachedToken.value;
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      scope: `${src.api_base}/oauth/api_scope`,
    });
    await gate.pass();
    const { body: tokenBody } = await fetchJson(
      `${src.api_base}/identity/v2/oauth2/token`,
      {
        method: "POST",
        // Basic id:secret over https only; never logged, never stored.
        headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}` },
        body: body.toString(),
      },
      { source: "ebay", endpoint: "oauth2/token", fetchImpl: deps.fetchImpl },
    );
    const obj = asObject(tokenBody);
    const token = str(obj?.access_token);
    const expiresIn = typeof obj?.expires_in === "number" ? obj.expires_in : NaN;
    if (obj === null || token === undefined || !Number.isFinite(expiresIn)) {
      throw new AdapterHttpError("ebay", "oauth2/token", 200, "bad_shape");
    }
    cachedToken = { value: token, expiresAtMs: now + expiresIn * 1000 };
    return token;
  }

  async function get(path: string, endpoint: string): Promise<Record<string, unknown>> {
    const token = await bearerToken();
    await gate.pass();
    const { body } = await fetchJson(
      `${src.api_base}${path}`,
      { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}` } },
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
        sourceCategory: query.category,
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
      images: harvestImageUrls([str(asObject(r.image)?.imageUrl)], 10),
      attributes: {},
      raw: stripContactFields(r),
    };
  }

  return {
    sourceKey: "ebay",
    async search(query: ExternalBackfillQuery, page: number): Promise<AdapterPage> {
      const p = Math.max(1, Math.trunc(page));
      const qs = new URLSearchParams({
        q: query.q,
        limit: String(PER_PAGE),
        offset: String((p - 1) * PER_PAGE),
      });
      if (query.category !== undefined) qs.set("categoryIds", query.category);
      const data = await get(`/buy/browse/v1/item_summary/search?${qs.toString()}`, "item_summary/search");
      const rows = Array.isArray(data.itemSummaries) ? data.itemSummaries : [];
      const drops = newDrops();
      const listings = rows.map((row) => normalizeRow(row, query, drops)).filter((l): l is NormalizedListing => l !== null);
      // hasMore: page position vs total (shape-tolerant: missing total →
      // full-page heuristic).
      const total = typeof data.total === "number" ? data.total : null;
      return { listings, dropped: drops, hasMore: total !== null ? p * PER_PAGE < total : rows.length === PER_PAGE };
    },
    async fetchOne(externalId: string) {
      const path = `/buy/browse/v1/item/${encodeURIComponent(externalId)}`;
      try {
        await get(path, "item/{id}");
        return { status: "active" as const };
      } catch (err) {
        if (err instanceof AdapterHttpError && (err.status === 404 || err.status === 410)) {
          return { status: "removed" as const };
        }
        throw err;
      }
    },
  };
}
