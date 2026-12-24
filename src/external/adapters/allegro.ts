// THI-4574 Phase 1 PR 4 — Allegro adapter (spec §3, §7; THI-4575 T4/T5).
// Documented public Buyer API only (https://api.allegro.pl/offers/listing),
// OAuth2 client-credentials via registry env NAMES ALLEGRO_CLIENT_ID /
// ALLEGRO_CLIENT_SECRET (token endpoint allegro.pl/auth/oauth/token) —
// shared in-memory ClientCredentialsTokenManager (T5: token never persisted,
// never logged, never in errors). Polish-language source: condition comes
// from the offer's "Stan" parameter (Nowy / Używany / Uszkodzony — registry
// §7.5 map); currency stored verbatim (PLN/EUR, no FX); auction offers carry
// price_basis=auction when an end date is present.
//
// Category provenance (§7.3): offer rows carry only a numeric category id;
// the registry map is name-keyed and verified numeric ids are recorded at
// integration time (platform lane, PR 9). Phase 1 uses the row's category
// id when present, else the backfill query's registry `category` token;
// adapter sets the documented category.id filter once queries carry ids.

import { AdapterCredentialError, AdapterHttpError, ClientCredentialsTokenManager, RateGate, asObject, fetchJson, str } from "../adapter-http.js";
import { gateListing, harvestImageUrls, newDrops, parseIsoDate, parsePriceToCents, stripContactFields } from "../quality-gate.js";
import { getExternalSource, normalizeSourceValue } from "../registry.js";
import type { AdapterDeps, AdapterPage, ExternalAdapter, ExternalBackfillQuery, ExternalSource, NormalizedListing } from "../types.js";

const PER_PAGE = 60;

const OFFER_ENDPOINT = "offers/{id}";

/** Removal requires the 404/410 to come from the OFFER endpoint (THI-4892 —
 *  port of the PR #724 fix class): a 404/410 from the token endpoint rides
 *  the same catch, and turning it into `removed` would clear live rows on a
 *  credential/infrastructure failure. Anything else throws — the runner
 *  records probe_http_* and keeps the row. */
function isOfferGone(err: unknown): boolean {
  return (
    err instanceof AdapterHttpError &&
    err.endpoint === OFFER_ENDPOINT &&
    (err.status === 404 || err.status === 410)
  );
}

export function createAllegroAdapter(deps: AdapterDeps = {}): ExternalAdapter {
  const reg = getExternalSource("allegro");
  if (reg === null) throw new Error("allegro missing from source registry (fail-closed)");
  const src: ExternalSource = reg;
  const env = deps.env ?? process.env;
  const gate = new RateGate(deps.rateIntervalMs ?? Math.ceil(1000 / src.rate_limit_rps));

  const idName = src.auth.env_names.client_id ?? "ALLEGRO_CLIENT_ID";
  const secretName = src.auth.env_names.client_secret ?? "ALLEGRO_CLIENT_SECRET";
  const clientId = env[idName] ?? "";
  const clientSecret = env[secretName] ?? "";
  if (clientId === "") throw new AdapterCredentialError("allegro", idName);
  if (clientSecret === "") throw new AdapterCredentialError("allegro", secretName);

  const tokens = new ClientCredentialsTokenManager({
    source: "allegro",
    tokenUrl: "https://allegro.pl/auth/oauth/token",
    clientId,
    clientSecret,
    fetchImpl: deps.fetchImpl,
    rateGate: gate,
  });

  async function get(path: string, endpoint: string): Promise<Record<string, unknown>> {
    const token = await tokens.token();
    await gate.pass();
    const { body } = await fetchJson(
      `${src.api_base}${path}`,
      { method: "GET", headers: { Accept: "application/vnd.allegro.public.v1+json", Authorization: `Bearer ${token}` } },
      { source: "allegro", endpoint, fetchImpl: deps.fetchImpl },
    );
    const obj = asObject(body);
    if (obj === null) throw new AdapterHttpError("allegro", endpoint, 200, "bad_shape");
    return obj;
  }

  /** Condition parameter: the offer's "Stan" (condition) parameter value. */
  function stanValue(row: Record<string, unknown>): string | undefined {
    const parameters = Array.isArray(row.parameters) ? row.parameters : [];
    for (const p of parameters) {
      const param = asObject(p);
      if (param === null || normalizeSourceValue(str(param.name) ?? "") !== "stan") continue;
      const values = Array.isArray(param.values) ? param.values : [];
      for (const v of values) {
        const value = asObject(v);
        const s = value === null ? str(v) : str(value.value);
        if (s !== undefined) return s;
      }
    }
    return undefined;
  }

  function normalizeRow(row: unknown, query: ExternalBackfillQuery, promotedBucket: boolean, drops: ReturnType<typeof newDrops>): NormalizedListing | null {
    const r = asObject(row);
    if (r === null) {
      drops.malformed++;
      return null;
    }
    const selling = asObject(r.sellingMode);
    const price = selling === null ? null : asObject(selling.price);
    const category = asObject(r.category);
    const endsAt = parseIsoDate(r.itemEndDate);
    const g = gateListing(
      src,
      {
        externalId: str(r.id),
        title: r.name,
        priceCents: price === null ? null : parsePriceToCents(price.amount),
        currency: price === null ? undefined : price.currency,
        // Canonical offer deep link: allegro.pl/oferta/<id> (registry host).
        sourceUrl: str(r.id) !== undefined ? `https://allegro.pl/oferta/${String(r.id)}` : undefined,
        sourceCategory: str(category?.id),
        fallbackCategory: query.category,
        sourceCondition: stanValue(r),
      },
      drops,
    );
    if (g === null) return null;

    const location = asObject(r.location);
    const imageUrls = (Array.isArray(r.images) ? r.images : [])
      .map((img) => str(asObject(img)?.url) ?? str(img))
      .filter((u): u is string => typeof u === "string");
    // Honest display fact: promoted placement is advertising, not item data.
    const promoted = promotedBucket || r.promoted === true;
    return {
      source_id: "allegro",
      external_id: g.externalId,
      source_url: g.sourceUrl,
      title: g.title,
      description: undefined, // offer listing rows carry no description in Phase 1
      category: g.category,
      source_category: g.sourceCategory,
      condition: g.condition,
      source_condition: g.sourceCondition,
      brand: undefined,
      gtin: str(r.ean),
      price_cents: g.priceCents,
      currency: g.currency,
      price_basis: endsAt !== undefined ? "auction" : "fixed",
      ends_at: endsAt,
      location: location ? [str(location.city), str(location.country)].filter(Boolean).join(", ") || undefined : undefined,
      stock_state: endsAt !== undefined ? "auction_live" : "one_off",
      images: harvestImageUrls(imageUrls, 10),
      attributes: { promoted }, // honest display fact; placement is not data
      raw: stripContactFields(r), // strips `seller` (login handle) — T4
    };
  }

  return {
    sourceKey: "allegro",
    async search(query: ExternalBackfillQuery, page: number): Promise<AdapterPage> {
      const qs = new URLSearchParams({
        phrase: query.q,
        page: String(Math.max(1, Math.trunc(page))),
      });
      if (query.category !== undefined) qs.set("category.id", query.category);
      const data = await get(`/offers/listing?${qs.toString()}`, "offers/listing");
      const items = asObject(data.items);
      const regular = Array.isArray(items?.regular) ? (items!.regular as unknown[]) : [];
      const promotedRows = Array.isArray(items?.promoted) ? (items!.promoted as unknown[]) : [];
      const drops = newDrops();
      const listings = [
        ...regular.map((row) => normalizeRow(row, query, false, drops)),
        ...promotedRows.map((row) => normalizeRow(row, query, true, drops)),
      ].filter((l): l is NormalizedListing => l !== null);
      const rows = regular.length + promotedRows.length;
      // hasMore: full page heuristic (offers/listing has no stable total).
      return { listings, dropped: drops, hasMore: rows > 0 };
    },
    async fetchOne(externalId: string) {
      // Public offer-details probe (GET /offers/{id}). If the live tier
      // routes revalidation differently, integration evidence (PR 9) adjusts
      // — status-only errors keep the runner honest either way.
      const path = `/offers/${encodeURIComponent(externalId)}`;
      try {
        await get(path, OFFER_ENDPOINT);
        return { status: "active" as const };
      } catch (err) {
        // Endpoint-tagged removal (THI-4892): 404/410 means gone only when
        // it comes from the offer probe — never from the token endpoint.
        if (isOfferGone(err)) return { status: "removed" as const };
        throw err;
      }
    },
  };
}
