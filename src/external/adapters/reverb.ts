// THI-4574 Phase 1 PR 3 — Reverb adapter (spec §3, §7; THI-4575 T4/T5).
// Documented API only (https://api.reverb.com/api, Accept: v2+json +
// Accept-Version: 3.0): no scraping anywhere. Anonymous at launch;
// REVERB_TOKEN (registry env NAME) upgrades the tier when present — the
// header is built here and never logged (T5). Reverb listings are unique
// used items → price_basis fixed / stock_state one_off. Currency is stored
// verbatim (§7.2 — no FX). The §7 gates (category/condition/quality) are
// enforced by quality-gate.ts with drop counts surfaced per page.
//
// v3.0 response-shape findings (prod bootstrap 2026-12-19, THI-4574):
// listing `id` is a JSON number; category entries carry `full_name`
// ("-separated paths", no `name`); `state` is an object {slug}. The
// adapter accepts both the v3.0 and legacy documented shapes; registry
// category_map carries the live top-level names.

import { fetchJson, asObject, str, RateGate, AdapterHttpError } from "../adapter-http.js";
import {
  gateListing,
  harvestImageUrls,
  newDrops,
  stripContactFields,
  parsePriceToCents,
} from "../quality-gate.js";
import { plainText } from "../html.js";
import { getExternalSource } from "../registry.js";
import type { AdapterDeps, AdapterPage, ExternalAdapter, ExternalBackfillQuery, ExternalSource, NormalizedListing } from "../types.js";

const PER_PAGE = 50; // Reverb per_page max

const LISTING_ENDPOINT = "listings/{id}";

/** Removal requires the 404/410 to come from the LISTING endpoint (THI-4892 —
 *  port of the PR #724 fix class). Today fetchOne/fetchImages reach exactly
 *  one endpoint, so the tag is defense-in-depth: the moment a second
 *  endpoint (e.g. a token endpoint for an authenticated tier) joins the
 *  `get` path, its failures must never read as "listing gone". Anything
 *  else throws — the runner records probe_http_* and keeps the row. */
function isListingGone(err: unknown): boolean {
  return (
    err instanceof AdapterHttpError &&
    err.endpoint === LISTING_ENDPOINT &&
    (err.status === 404 || err.status === 410)
  );
}

export function createReverbAdapter(deps: AdapterDeps = {}): ExternalAdapter {
  const reg = getExternalSource("reverb");
  if (reg === null) throw new Error("reverb missing from source registry (fail-closed)");
  const src: ExternalSource = reg; // narrowed capture for closures below
  const env = deps.env ?? process.env;
  const gate = new RateGate(deps.rateIntervalMs ?? Math.ceil(1000 / src.rate_limit_rps));

  // REVERB_TOKEN is OPTIONAL (registry auth.optional): anonymous works at
  // launch. The token value is read here and only ever placed in the header.
  const token = env[src.auth.env_names.token ?? ""] ?? "";

  function headers(): Record<string, string> {
    // Accept-Version: 3.0 — Reverb's API rejects every call without an
    // Accept-Version header ("Please set your Accept-Version header", HTTP 400;
    // first-sync finding 2026-12-19, THI-4574). 4.0 is unsupported (406); 3.0
    // serves the same documented listings/all shape this adapter parses.
    const h: Record<string, string> = {
      Accept: "application/vnd.reverb.v2+json",
      "Accept-Version": "3.0",
    };
    if (token !== "") h.Authorization = `Bearer ${token}`;
    return h;
  }

  async function get(path: string, endpoint: string): Promise<Record<string, unknown>> {
    await gate.pass();
    const { body } = await fetchJson(`${src.api_base}${path}`, { method: "GET", headers: headers() }, {
      source: "reverb",
      endpoint,
      fetchImpl: deps.fetchImpl,
    });
    const obj = asObject(body);
    if (obj === null) throw new AdapterHttpError("reverb", endpoint, 200, "bad_shape");
    return obj;
  }

  function normalizeRow(row: unknown, drops: ReturnType<typeof newDrops>): NormalizedListing | null {
    const r = asObject(row);
    if (r === null) {
      drops.malformed++;
      return null;
    }
    const price = asObject(r.price);
    const g = gateListing(
      src,
      {
        // v3.0 serves listing ids as JSON numbers (bootstrap finding
        // 2026-12-19, THI-4574); accept both, stringify the numeric form.
        externalId: idString(r.id),
        title: r.title,
        priceCents: price === null ? null : parsePriceToCents(price.amount),
        currency: price === null ? undefined : price.currency,
        sourceUrl: str(asObject(asObject(r._links)?.web)?.href) ?? str(r.listing_url),
        sourceCategory: lastCategoryName(r.categories),
        sourceCondition: str(asObject(r.condition)?.slug),
      },
      drops,
    );
    if (g === null) return null;

    const location = asObject(r.location);
    const photoUrls = photoHrefs(r.photos);
    return {
      source_id: "reverb",
      external_id: g.externalId,
      source_url: g.sourceUrl,
      title: g.title,
      // THI-4759 + THI-4787: cap source BEFORE plainText (CPU bound on hostile
      // input), plain-text invariant, original kept in `raw`.
      description:
        typeof r.description === "string"
          ? plainText(r.description.slice(0, 4000)).slice(0, 4000) || undefined // THI-4787: cap source BEFORE plainText
          : undefined,
      category: g.category,
      source_category: g.sourceCategory,
      condition: g.condition,
      source_condition: g.sourceCondition,
      brand: str(asObject(r.brand)?.name),
      gtin: str(r.gtin),
      price_cents: g.priceCents,
      currency: g.currency,
      price_basis: "fixed",
      location: location ? [str(location.city), str(location.country_code)].filter(Boolean).join(", ") || undefined : undefined,
      stock_state: "one_off",
      images: harvestImageUrls(photoUrls, 10),
      attributes: {},
      raw: stripContactFields(r),
    };
  }

  return {
    sourceKey: "reverb",
    async search(query: ExternalBackfillQuery, page: number): Promise<AdapterPage> {
      const qs = new URLSearchParams({
        query: query.q,
        page: String(Math.max(1, Math.trunc(page))),
        per_page: String(PER_PAGE),
      });
      const data = await get(`/listings/all?${qs.toString()}`, "listings/all");
      const rows = Array.isArray(data.listings) ? data.listings : [];
      const drops = newDrops();
      const listings = rows.map((row) => normalizeRow(row, drops)).filter((l): l is NormalizedListing => l !== null);
      return { listings, dropped: drops, hasMore: rows.length === PER_PAGE };
    },
    async fetchOne(externalId: string) {
      await gate.pass();
      const path = `/listings/${encodeURIComponent(externalId)}`;
      try {
        const data = await get(path, LISTING_ENDPOINT);
        // v3.0 serves `state` as an object ({slug:"live"}); the legacy
        // documented shape was the bare string "all" (bootstrap finding
        // 2026-12-19, THI-4574). live/all = active; anything else = removed.
        const slug = stateSlug(data.state);
        return slug === "live" || slug === "all" ? { status: "active" as const } : { status: "removed" as const };
      } catch (err) {
        // Endpoint-tagged removal (THI-4892).
        if (isListingGone(err)) return { status: "removed" as const };
        throw err;
      }
    },
    // Image-only re-fetch (THI-4994 backfill): the per-listing read carries
    // `photos`; same named-size preference and https-only cap-10 harvest as
    // ingest. 404/410 → null (gone — caller skips, normal sweep retires).
    async fetchImages(externalId: string): Promise<string[] | null> {
      const path = `/listings/${encodeURIComponent(externalId)}`;
      try {
        const data = await get(path, LISTING_ENDPOINT);
        return harvestImageUrls(photoHrefs(data.photos), 10);
      } catch (err) {
        // Endpoint-tagged gone (THI-4892): 404/410 → null only from the
        // listing probe itself.
        if (isListingGone(err)) return null;
        throw err;
      }
    },
  };
}

/** Listing id as string: v3.0 serves JSON numbers; legacy strings stay
 *  valid (fixtures + defensive). Non-finite/other → undefined (gate drops). */
function idString(v: unknown): string | undefined {
  return typeof v === "number" && Number.isFinite(v) ? String(v) : str(v);
}

/** State slug: v3.0 object {slug} or legacy bare string. */
function stateSlug(v: unknown): string | undefined {
  return str(asObject(v)?.slug) ?? str(v);
}

/** Leaf-most category name from the categories array (Reverb nests parents
 *  first). v3.0 renamed the field to `full_name` ("Keyboards and Synths /
 *  Drum Machines"); the legacy `name` stays accepted. Unset → undefined
 *  (gate drops on §7.3; mapCategory's segment fallback maps stated paths). */
function lastCategoryName(v: unknown): string | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  const leaf = asObject(v[v.length - 1]);
  return leaf === null ? undefined : str(leaf.full_name) ?? str(leaf.name);
}

/** Photo hrefs from the documented listing shape (verified live 2026-12-20,
 *  THI-4759): each entry of `photos` is an image resource whose `_links`
 *  carry NAMED SIZE links (`full`, `large_crop`, `small_crop`, `thumbnail`)
 *  and NO `src` link — the shipped `_links.src` read dropped every photo,
 *  leaving all 1,950 prod rows imageless (2026-12-20 probe). Prefer the
 *  largest deterministic size, fall through to any first link; the
 *  https-only filter stays downstream in harvestImageUrls. */
function photoHrefs(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const p of v) {
    const links = asObject(asObject(p)?._links);
    if (links === null) continue;
    const preferred =
      str(asObject(links.full)?.href) ??
      str(asObject(links.large_crop)?.href) ??
      str(asObject(links.thumbnail)?.href) ??
      Object.values(links)
        .map((l) => str(asObject(l)?.href))
        .find((u): u is string => typeof u === "string");
    if (typeof preferred === "string") out.push(preferred);
  }
  return out;
}
