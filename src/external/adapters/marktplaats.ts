// THI-4574 Phase 1 PR 4 — Marktplaats adapter (spec §3, §7; THI-4575 T4/T5).
// THI-4685 upstream fix: public discovery is GET /v1/search (HAL, embedded
// "mp:search-result", offset/limit paging — offset must be a multiple of
// limit, offset*limit ≤ 5000). The old /v1/advertisements path is the
// AUTHENTICATED seller collection: anon it returns only a _links index, so
// runs parsed 0 rows and recorded ok/0 — silently empty. /v1/search is
// OAuth-gated upstream (anon → 401), so the optional MARKTPLAATS_CLIENT_ID /
// MARKTPLAATS_CLIENT_SECRET pair (registry env NAMES, free-tier OAuth per
// spec §1.2) fetches a client-credentials token from the documented
// endpoint auth.marktplaats.nl/accounts/oauth/token — client_id/secret as
// FORM FIELDS, not Basic (T5: values live only inside that token request
// and the Bearer header; never logged, never persisted). Without
// credentials the run fails LOUD (search_http_401 recorded by the runner),
// never silently empty.
//
// Search rows carry priceModel.askingPrice as integer CENTS (float-free).
// Marktplaats is a single-currency marketplace: EUR is the documented
// platform currency (the same items' /v1/advertisements resource states
// currency "EUR") — stored verbatim, never converted (§7.2, no FX).
// Rows carry numeric categoryIds → §7.3 provenance rides the curated
// backfill query's registry category token (Allegro precedent). Condition
// is absent on search rows → registry default (§7.5, never guessed; a
// stated condition still goes through the registry map). The canonical web
// URL is built from itemId on the registry host
// (www.marktplaats.nl/a/{itemId}.html — upstream 301s to its canonical
// form; the row's mp:advertisement-website-link is an http tracking host
// and fails §7.4). Rows embed API-only image relations (no public https
// URL) → images stay empty (cosmetic, not gate material).

import { AdapterCredentialError, AdapterHttpError, ClientCredentialsTokenManager, RateGate, asObject, fetchJson, str } from "../adapter-http.js";
import { plainText } from "../html.js";
import { gateListing, newDrops, stripContactFields } from "../quality-gate.js";
import { getExternalSource } from "../registry.js";
import type { AdapterDeps, AdapterPage, ExternalAdapter, ExternalBackfillQuery, ExternalSource, NormalizedListing } from "../types.js";

// /v1/search limit: default 30, max 200. 25 keeps offset*limit far under
// the upstream 5000 deep-paging cap at registry page counts.
const PER_PAGE = 25;

const ADVERTISEMENT_ENDPOINT = "v1/advertisements/{id}";

/** Removal requires the 404/410 to come from the ADVERTISEMENT endpoint
 *  (THI-4892 — port of the PR #724 fix class): with credentials configured
 *  the token fetch rides the same catch, and a 404/410 from the token
 *  endpoint must never mark a live listing removed. Anything else throws —
 *  the runner records probe_http_* and keeps the row. */
function isAdvertisementGone(err: unknown): boolean {
  return (
    err instanceof AdapterHttpError &&
    err.endpoint === ADVERTISEMENT_ENDPOINT &&
    (err.status === 404 || err.status === 410)
  );
}

export function createMarktplaatsAdapter(deps: AdapterDeps = {}): ExternalAdapter {
  const reg = getExternalSource("marktplaats");
  if (reg === null) throw new Error("marktplaats missing from source registry (fail-closed)");
  const src: ExternalSource = reg;
  const env = deps.env ?? process.env;
  const gate = new RateGate(deps.rateIntervalMs ?? Math.ceil(1000 / src.rate_limit_rps));

  // OAuth free tier is OPTIONAL (registry auth.optional): anon remains a
  // supported tier — upstream rejects it with 401, which the runner records
  // (search_http_401 / probe_http_401). A HALF-configured pair is a setup
  // error: fail closed, naming the missing ENV NAME only (never a value).
  const idName = src.auth.env_names.client_id ?? "MARKTPLAATS_CLIENT_ID";
  const secretName = src.auth.env_names.client_secret ?? "MARKTPLAATS_CLIENT_SECRET";
  const clientId = env[idName] ?? "";
  const clientSecret = env[secretName] ?? "";
  if ((clientId === "") !== (clientSecret === "")) {
    throw new AdapterCredentialError("marktplaats", clientId === "" ? idName : secretName);
  }
  const tokens =
    clientId !== "" && clientSecret !== ""
      ? new ClientCredentialsTokenManager({
          source: "marktplaats",
          tokenUrl: "https://auth.marktplaats.nl/accounts/oauth/token",
          clientId,
          clientSecret,
          credentialsInBody: true, // Marktplaats documents form-field credentials (no Basic)
          fetchImpl: deps.fetchImpl,
          rateGate: gate,
        })
      : null;

  async function get(path: string, endpoint: string): Promise<Record<string, unknown>> {
    const token = tokens !== null ? await tokens.token() : undefined;
    await gate.pass();
    const headers: Record<string, string> = { Accept: "application/hal+json" };
    if (token !== undefined) headers.Authorization = `Bearer ${token}`; // value only ever placed here (T5)
    const { body } = await fetchJson(
      `${src.api_base}${path}`,
      { method: "GET", headers },
      { source: "marktplaats", endpoint, fetchImpl: deps.fetchImpl },
    );
    const obj = asObject(body);
    if (obj === null) throw new AdapterHttpError("marktplaats", endpoint, 200, "bad_shape");
    return obj;
  }

  /** HAL _embedded rows: documented rel "mp:search-result" on /v1/search;
   *  the "advertisement" spellings stay tolerated (older recorded shapes). */
  function searchRows(body: Record<string, unknown>): unknown[] {
    const embedded = asObject(body._embedded);
    if (embedded === null) return [];
    const rows: unknown[] = [];
    for (const [key, value] of Object.entries(embedded)) {
      if ((key.includes("search-result") || key.includes("advertisement")) && Array.isArray(value)) rows.push(...value);
    }
    return rows;
  }

  function normalizeRow(row: unknown, query: ExternalBackfillQuery, drops: ReturnType<typeof newDrops>): NormalizedListing | null {
    const r = asObject(row);
    if (r === null) {
      drops.malformed++;
      return null;
    }
    const priceModel = asObject(r.priceModel);
    // v1 /v1/search: priceModel.askingPrice is integer CENTS. Never float math.
    const centsRaw = priceModel === null ? undefined : priceModel.askingPrice;
    const priceCents = typeof centsRaw === "number" && Number.isSafeInteger(centsRaw) ? centsRaw : null;
    const itemId = str(r.itemId);
    const g = gateListing(
      src,
      {
        externalId: itemId,
        title: r.title,
        priceCents,
        // Single-currency marketplace (see header note) — verbatim, no FX.
        currency: priceCents !== null ? "EUR" : undefined,
        sourceUrl: itemId !== undefined ? `https://www.marktplaats.nl/a/${encodeURIComponent(itemId)}.html` : undefined,
        sourceCategory: typeof r.categoryId === "number" ? String(r.categoryId) : str(r.categoryId),
        fallbackCategory: query.category,
        sourceCondition: str(r.condition), // search rows carry none → registry default (§7.5)
      },
      drops,
    );
    if (g === null) return null;

    return {
      source_id: "marktplaats",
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
      brand: undefined,
      gtin: undefined,
      price_cents: g.priceCents,
      currency: g.currency,
      price_basis: "fixed",
      location: undefined, // /v1/search rows carry no location
      stock_state: "one_off",
      images: [], // rows embed API-only image relations — no public https URL (§7.4 harvest skips)
      attributes: {},
      raw: stripContactFields(r), // strips top-level seller {sellerId, sellerName} — T4
    };
  }

  return {
    sourceKey: "marktplaats",
    async search(query: ExternalBackfillQuery, page: number): Promise<AdapterPage> {
      // /v1/search pagination: offset must be a MULTIPLE of limit (upstream
      // answers 400 pagination-invalid otherwise) — hence (page-1)*PER_PAGE.
      const pageNo = Math.max(1, Math.trunc(page));
      const qs = new URLSearchParams({
        query: query.q,
        offset: String((pageNo - 1) * PER_PAGE),
        limit: String(PER_PAGE),
      });
      const data = await get(`/v1/search?${qs.toString()}`, "v1/search");
      const rows = searchRows(data);
      const drops = newDrops();
      const listings = rows.map((row) => normalizeRow(row, query, drops)).filter((l): l is NormalizedListing => l !== null);
      // hasMore: preferred HAL _links.next; else totalCount page math; else
      // full-page heuristic (upstream caps deep paging at offset*limit 5000).
      const hasMore =
        str(asObject(asObject(data._links)?.next)?.href) !== undefined ||
        (typeof data.totalCount === "number" ? pageNo * PER_PAGE < data.totalCount : rows.length === PER_PAGE);
      return { listings, dropped: drops, hasMore };
    },
    async fetchOne(externalId: string) {
      const path = `/v1/advertisements/${encodeURIComponent(externalId)}`;
      try {
        await get(path, ADVERTISEMENT_ENDPOINT);
        return { status: "active" as const };
      } catch (err) {
        // Endpoint-tagged removal (THI-4892): 404/410 means gone only when
        // it comes from the advertisement probe — never from the token
        // endpoint (only reachable when credentials are configured).
        if (isAdvertisementGone(err)) return { status: "removed" as const };
        throw err;
      }
    },
  };
}
