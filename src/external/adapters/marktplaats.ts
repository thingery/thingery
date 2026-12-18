// THI-4574 Phase 1 PR 4 — Marktplaats adapter (spec §3, §7; THI-4575 T4/T5).
// Documented public v1 API only (https://api.marktplaats.nl/v1), HAL JSON.
// Registry auth mode is "none" (anonymous tier at launch — research §1.2);
// the optional MARKTPLAATS_CLIENT_ID/SECRET env NAMES stay pinned in the
// registry for the free-tier OAuth upgrade, but no credential is sent today.
// Price amounts arrive as integer CENTS (v1 contract) — parsed float-free;
// currency verbatim EUR (no FX). Condition is usually absent on classifieds
// → registry default applies (never guessed); when the source states one it
// goes through the §7.5 map (nieuw / zo goed als nieuw / goed / redelijk).

import { AdapterHttpError, RateGate, asObject, fetchJson, str } from "../adapter-http.js";
import { gateListing, harvestImageUrls, newDrops, stripContactFields } from "../quality-gate.js";
import { getExternalSource } from "../registry.js";
import type { AdapterDeps, AdapterPage, ExternalAdapter, ExternalBackfillQuery, ExternalSource, NormalizedListing } from "../types.js";

const PER_PAGE = 25;

export function createMarktplaatsAdapter(deps: AdapterDeps = {}): ExternalAdapter {
  const reg = getExternalSource("marktplaats");
  if (reg === null) throw new Error("marktplaats missing from source registry (fail-closed)");
  const src: ExternalSource = reg;
  const gate = new RateGate(deps.rateIntervalMs ?? Math.ceil(1000 / src.rate_limit_rps));

  async function get(path: string, endpoint: string): Promise<Record<string, unknown>> {
    await gate.pass();
    const { body } = await fetchJson(
      `${src.api_base}${path}`,
      { method: "GET", headers: { Accept: "application/hal+json" } },
      { source: "marktplaats", endpoint, fetchImpl: deps.fetchImpl },
    );
    const obj = asObject(body);
    if (obj === null) throw new AdapterHttpError("marktplaats", endpoint, 200, "bad_shape");
    return obj;
  }

  /** HAL _embedded advertisement collections (key spellings vary). */
  function advertisementRows(body: Record<string, unknown>): unknown[] {
    const embedded = asObject(body._embedded);
    if (embedded === null) return [];
    const rows: unknown[] = [];
    for (const [key, value] of Object.entries(embedded)) {
      if (key.includes("advertisement") && Array.isArray(value)) rows.push(...value);
    }
    return rows;
  }

  function normalizeRow(row: unknown, query: ExternalBackfillQuery, drops: ReturnType<typeof newDrops>): NormalizedListing | null {
    const r = asObject(row);
    if (r === null) {
      drops.malformed++;
      return null;
    }
    const price = asObject(r.price);
    const amount = price === null ? null : asObject(price.amount);
    // v1: amount.amount is integer cents. Never float math.
    const centsRaw = amount === null ? undefined : amount.amount;
    const priceCents = typeof centsRaw === "number" && Number.isSafeInteger(centsRaw) ? centsRaw : null;
    const category = asObject(r.category);
    const location = asObject(r.location);
    const g = gateListing(
      src,
      {
        externalId: typeof r.id === "number" ? String(r.id) : str(r.id),
        title: r.title,
        priceCents,
        currency: amount === null ? undefined : amount.currency,
        sourceUrl: str(asObject(asObject(r._links)?.self)?.href) ?? marktplaatsSelfHref(r) ?? (typeof r.id === "number" ? `https://www.marktplaats.nl/a/${String(r.id)}.html` : undefined),
        sourceCategory: str(category?.name),
        fallbackCategory: query.category,
        sourceCondition: str(r.condition),
      },
      drops,
    );
    if (g === null) return null;

    const media = Array.isArray(r.media) ? r.media : [];
    const imageUrls = media.map((m) => str(asObject(m)?.url) ?? str(m)).filter((u): u is string => typeof u === "string");
    return {
      source_id: "marktplaats",
      external_id: g.externalId,
      source_url: g.sourceUrl,
      title: g.title,
      description: typeof r.description === "string" ? r.description.slice(0, 4000) : undefined,
      category: g.category,
      source_category: g.sourceCategory,
      condition: g.condition,
      source_condition: g.sourceCondition,
      brand: undefined,
      gtin: undefined,
      price_cents: g.priceCents,
      currency: g.currency,
      price_basis: "fixed",
      location: location ? [str(location.cityName), str(location.countryCode)].filter(Boolean).join(", ") || undefined : undefined,
      stock_state: "one_off",
      images: harvestImageUrls(imageUrls, 10),
      attributes: {},
      raw: stripContactFields(r), // strips seller-ish keys if the tier adds them — T4
    };
  }

  return {
    sourceKey: "marktplaats",
    async search(query: ExternalBackfillQuery, page: number): Promise<AdapterPage> {
      const qs = new URLSearchParams({
        query: query.q,
        page: String(Math.max(1, Math.trunc(page))),
        limit: String(PER_PAGE),
      });
      const data = await get(`/v1/advertisements?${qs.toString()}`, "v1/advertisements");
      const rows = advertisementRows(data);
      const drops = newDrops();
      const listings = rows.map((row) => normalizeRow(row, query, drops)).filter((l): l is NormalizedListing => l !== null);
      // hasMore: canonical HAL _links.next, fallback to full-page heuristic.
      const nextPage = str(asObject(asObject(data._links)?.next)?.href);
      const pageMeta = asObject(data.page);
      const total = pageMeta !== null && typeof pageMeta.totalElements === "number" ? pageMeta.totalElements : null;
      const pageNo = pageMeta !== null && typeof pageMeta.number === "number" ? pageMeta.number : Math.max(1, Math.trunc(page));
      const hasMore = nextPage !== undefined ? true : total !== null ? pageNo * PER_PAGE < total : rows.length === PER_PAGE;
      return { listings, dropped: drops, hasMore };
    },
    async fetchOne(externalId: string) {
      const path = `/v1/advertisements/${encodeURIComponent(externalId)}`;
      try {
        await get(path, "v1/advertisements/{id}");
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

/** Find rel="self" href in the HAL links array. */
function marktplaatsSelfHref(row: Record<string, unknown>): string | undefined {
  const links = Array.isArray(row.links) ? row.links : [];
  for (const l of links) {
    const link = asObject(l);
    if (link !== null && str(link.rel) === "self") return str(link.href);
  }
  return undefined;
}
