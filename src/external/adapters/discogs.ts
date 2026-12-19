// THI-4574 Phase 1 PR 4 — Discogs adapter (spec §3, §7; THI-4575 T4/T5).
// Documented Marketplace API only (https://api.discogs.com), free personal
// access token via env NAME DISCOGS_TOKEN (registry: required) — sent as
// `Authorization: Discogs token=…`, never logged (T5). Unique vinyl/CD/
// cassette items → one_off/fixed. Sleeve condition (raw string) is kept as
// a mapped characteristic in `attributes`; the §7.5 media-condition map is
// paren-strip + registry lookup ("Very Good Plus (VG+)" → "very good plus").
//
// Category provenance (§7.3): marketplace search rows carry no format/
// category field — Phase 1 uses the row's `category` when present, else the
// backfill query's registry `category` token (queries literally name the
// format, e.g. "techno vinyl" → vinyl). Item-level provenance upgrade is
// flagged for integration verification (platform lane, PR 9 evidence).

import { AdapterCredentialError, AdapterHttpError, RateGate, asObject, fetchJson, str } from "../adapter-http.js";
import { gateListing, newDrops, parsePriceToCents, stripContactFields } from "../quality-gate.js";
import { getExternalSource, normalizeSourceValue } from "../registry.js";
import type { AdapterDeps, AdapterPage, ExternalAdapter, ExternalBackfillQuery, ExternalSource, NormalizedListing } from "../types.js";

const PER_PAGE = 50;

/** Discogs grades conditions as `Free text (Codes)` — drop the codes. */
function discogsCondition(value: unknown): string | undefined {
  const s = str(value);
  return s === undefined ? undefined : s.replace(/\s*\([^)]*\)\s*/g, " ").trim();
}

export function createDiscogsAdapter(deps: AdapterDeps = {}): ExternalAdapter {
  const reg = getExternalSource("discogs");
  if (reg === null) throw new Error("discogs missing from source registry (fail-closed)");
  const src: ExternalSource = reg;
  const env = deps.env ?? process.env;
  const gate = new RateGate(deps.rateIntervalMs ?? Math.ceil(1000 / src.rate_limit_rps));

  const tokenName = src.auth.env_names.token ?? "DISCOGS_TOKEN";
  const token = env[tokenName] ?? "";
  if (token === "") throw new AdapterCredentialError("discogs", tokenName);

  async function get(path: string, endpoint: string): Promise<Record<string, unknown>> {
    await gate.pass();
    const { body } = await fetchJson(
      `${src.api_base}${path}`,
      {
        method: "GET",
        headers: {
          Accept: "application/vnd.discogs.v2.marketplace+json",
          // Discogs etiquette: identify the app. Static, non-secret.
          "User-Agent": "thingery-sync/1.0 (+https://thingery.dev)",
          Authorization: `Discogs token=${token}`,
        },
      },
      { source: "discogs", endpoint, fetchImpl: deps.fetchImpl },
    );
    const obj = asObject(body);
    if (obj === null) throw new AdapterHttpError("discogs", endpoint, 200, "bad_shape");
    return obj;
  }

  function normalizeRow(row: unknown, query: ExternalBackfillQuery, drops: ReturnType<typeof newDrops>): NormalizedListing | null {
    const r = asObject(row);
    if (r === null) {
      drops.malformed++;
      return null;
    }
    const price = asObject(r.price);
    const release = asObject(r.release);
    const idStr = typeof r.id === "number" ? String(r.id) : str(r.id);
    const g = gateListing(
      src,
      {
        externalId: idStr,
        title: str(r.title) ?? release?.title,
        priceCents: price === null ? null : parsePriceToCents(price.value),
        currency: price === null ? undefined : price.currency,
        sourceUrl: str(r.listing_url) ?? str(r.url) ?? (idStr !== undefined ? `https://www.discogs.com/sell/item/${idStr}` : undefined),
        sourceCategory: str(r.category),
        fallbackCategory: query.category,
        sourceCondition: discogsCondition(r.condition),
      },
      drops,
    );
    if (g === null) return null;

    const sleeve = discogsCondition(r.sleeve_condition);
    return {
      source_id: "discogs",
      external_id: g.externalId,
      source_url: g.sourceUrl,
      title: g.title,
      description: undefined, // marketplace search rows carry no description in Phase 1
      category: g.category,
      source_category: g.sourceCategory,
      condition: g.condition,
      // Record the RAW source string verbatim; the paren-stripped form is
      // only the §7.5 mapping key.
      source_condition: str(r.condition),
      brand: undefined,
      gtin: undefined,
      price_cents: g.priceCents,
      currency: g.currency,
      price_basis: "fixed",
      location: str(r.location),
      stock_state: "one_off",
      images: [], // search rows carry no images; browse pages use source embeds
      attributes: sleeve !== undefined ? { sleeve_condition: normalizeSourceValue(sleeve) } : {},
      raw: stripContactFields(r), // strips `seller` (handle) — T4
    };
  }

  return {
    sourceKey: "discogs",
    async search(query: ExternalBackfillQuery, page: number): Promise<AdapterPage> {
      const qs = new URLSearchParams({
        query: query.q,
        page: String(Math.max(1, Math.trunc(page))),
        per_page: String(PER_PAGE),
      });
      const data = await get(`/marketplace/search?${qs.toString()}`, "marketplace/search");
      const rows = Array.isArray(data.results) ? data.results : [];
      const drops = newDrops();
      const listings = rows.map((row) => normalizeRow(row, query, drops)).filter((l): l is NormalizedListing => l !== null);
      const pagination = asObject(data.pagination);
      const pageNo = pagination !== null && typeof pagination.page === "number" ? pagination.page : Math.max(1, Math.trunc(page));
      const pages = pagination !== null && typeof pagination.pages === "number" ? pagination.pages : null;
      return { listings, dropped: drops, hasMore: pages !== null ? pageNo < pages : rows.length === PER_PAGE };
    },
    async fetchOne(externalId: string) {
      const path = `/marketplace/listings/${encodeURIComponent(externalId)}`;
      try {
        await get(path, "marketplace/listings/{id}");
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
