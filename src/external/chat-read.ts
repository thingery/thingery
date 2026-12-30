// THI-4763 §D5: bounded external-listing read for the chat `search_items` op.
//
// Security posture (THI-4776 verdict, F2/F3/F5):
// - F3 fixed minimal projection: exactly id, source_id, title (truncated),
//   price_cents, currency, observed_at — plus optional location/condition
//   when present. Never SELECT *, never source_url / external_id /
//   description / images: no source URL and no long third-party text enters
//   model context. Description matching happens server-side in SQL (the
//   ILIKE pattern needs no returned column).
// - THI-4876 (parent ask THI-4875): each row additionally carries
//   `go_url` — the Thingery /go/{id} click-out. The redirect re-validates
//   the stored source_url AT CLICK TIME against the registry allow-list
//   (src/go-redirect.ts, THI-3146 discipline); emitting this URL moves no
//   validation to response time and carries no source data. And `found_via` —
//   a fixed provenance literal (EXTERNAL_FOUND_VIA) so an agent can say the
//   item was found via Thingery without exposing internals.
// - THI-4876 cap: raised 3 → 8 (proposed; the FINAL bound is set by Security
//   in THI-4877 — adjust the one named constant below, nothing else).
// - F2 filter honesty: prices are never converted, so a price filter only
//   reaches rows in the currency it was asked in. The condition is the
//   source's own grade mapped at ingest; a source that only says "used" maps
//   to 'good', and the tool text says so. Filters these rows have no data for
//   (attributes, shipping) still make the caller skip this read.
// - F5 rollout honesty: no flag on this read — rollback is image redeploy.
//   (The web-side `externalSurfaceEnabled` flag gates cards/feed only.)
//
// The read is one parameterized SELECT against the local `external_listings`
// table — the same data the guarded /internal/external-listings endpoint
// serves — capped at CHAT_EXTERNAL_LIMIT rows, so no upstream marketplace
// egress and no fan-out beyond the existing chat turn limits.

import { pool } from "../db.js";
import { categoryFilterNames, resolveCategory } from "../categories.js";
import { EXTERNAL_VISIBLE, matchText } from "./search.js";

export const CHAT_EXTERNAL_LIMIT = 8;
export const CHAT_EXTERNAL_TITLE_MAX = 120;

/** THI-4876 provenance line: a FIXED literal so an agent can say the item was
 *  found via Thingery. Never derived from source_id/source_url/crawl fields —
 *  the only link a row carries is our own /go/{id} click-out. */
export const EXTERNAL_FOUND_VIA = "Thingery";

/** THI-4876 click-out URL: the Thingery /go/{id} redirect (see header —
 *  click-time re-validation lives in src/go-redirect.ts, untouched). Base URL
 *  follows the same PUBLIC_BASE_URL convention as the other deep-link
 *  surfaces (tools.ts publicBaseUrl / chat.ts), trailing slash stripped. */
export function externalGoUrl(id: string): string {
  const base = (process.env.PUBLIC_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  return `${base}/go/${id}`;
}

export interface ChatExternalListing {
  id: string;
  /** Source slug ("ebay", "marktplaats", …) — the card/source name. */
  source_id: string;
  /** Truncated title (CHAT_EXTERNAL_TITLE_MAX) — bounded injection payload. */
  title: string;
  /** Listed price in the listing's own currency (BIGINT normalized to a JSON number). */
  price_cents: number;
  currency: string;
  /** ISO timestamp of our last crawl observation — the "seen" date. */
  observed_at: string;
  /** THI-4876: Thingery /go/{id} click-out — re-validates at click time. */
  go_url: string;
  /** THI-4876 provenance: fixed literal "Thingery" (EXTERNAL_FOUND_VIA). */
  found_via: string;
  location?: string;
  condition?: string;
}

export interface ExternalSearch {
  q?: string;
  category?: string;
  conditions?: string[];
  min_price_cents?: number;
  max_price_cents?: number;
  /** The currency of the price filters; rows in another one are left out, never converted. */
  currency?: string;
  offset?: number;
}

/** One bounded external read for a chat search, best match first. Throws only on infrastructure
 *  failure; the caller degrades to first-party-only results (no `external` key). */
export async function searchExternalForChat(input: ExternalSearch): Promise<ChatExternalListing[]> {
  return (await searchExternalPage(input)).listings;
}

/** The same read, saying also whether the next offset has more. */
export async function searchExternalPage(
  input: ExternalSearch,
): Promise<{ listings: ChatExternalListing[]; hasMore: boolean }> {
  const where: string[] = [EXTERNAL_VISIBLE];
  const params: unknown[] = [];
  const bind = (value: unknown) => `$${params.push(value)}`;
  let orderBy = () => "observed_at DESC, id DESC";
  const q = typeof input.q === "string" ? input.q.trim() : "";
  if (q) {
    const match = await matchText(q, params);
    where.push(...match.where);
    orderBy = match.orderBy;
  }
  const category = typeof input.category === "string" ? input.category.trim() : "";
  if (category) {
    // Unknown category degrades to no external rows (the model-facing search
    // still returns its internal results) — never a thrown error.
    const resolved = await resolveCategory(category);
    if (!resolved) return { listings: [], hasMore: false };
    where.push(`category = ANY(${bind(await categoryFilterNames(resolved.canonical))})`);
  }
  if (input.conditions?.length) where.push(`condition = ANY(${bind(input.conditions)})`);
  if (input.min_price_cents != null || input.max_price_cents != null) {
    where.push(`currency = ${bind((input.currency ?? "EUR").toUpperCase())}`);
    if (input.min_price_cents != null) where.push(`price_cents >= ${bind(input.min_price_cents)}`);
    if (input.max_price_cents != null) where.push(`price_cents <= ${bind(input.max_price_cents)}`);
  }
  const order = orderBy();
  const { rows } = await pool.query<{
    id: string;
    source_id: string;
    title: string;
    /** BIGINT — node-pg returns int8 as a string; normalized below. */
    price_cents: string | number;
    currency: string;
    observed_at: Date | string;
    location: string | null;
    condition: string | null;
  }>(
    // F3: fixed projection — the column list is the contract, nothing more.
    `SELECT id, source_id, title, price_cents, currency, observed_at, location, condition
     FROM external_listings
     WHERE ${where.join(" AND ")}
     ORDER BY ${order}
     LIMIT ${CHAT_EXTERNAL_LIMIT + 1} OFFSET ${bind(input.offset ?? 0)}`,
    params,
  );
  const listings = rows.slice(0, CHAT_EXTERNAL_LIMIT).map((row) => ({
    id: row.id,
    source_id: row.source_id,
    title: [...row.title].slice(0, CHAT_EXTERNAL_TITLE_MAX).join(""),
    price_cents: Number(row.price_cents),
    currency: row.currency,
    observed_at: row.observed_at instanceof Date ? row.observed_at.toISOString() : String(row.observed_at),
    go_url: externalGoUrl(row.id),
    found_via: EXTERNAL_FOUND_VIA,
    ...(row.location ? { location: row.location } : {}),
    ...(row.condition ? { condition: row.condition } : {}),
  }));
  return { listings, hasMore: rows.length > CHAT_EXTERNAL_LIMIT };
}

export const EXTERNAL_DESCRIPTION_MAX = 1000;
export const EXTERNAL_IMAGES_MAX = 8;

/** One external listing for someone who asked to see it. More than a search row carries (its photos
 *  and the start of its description), and still no source URL: `go_url` is the way out. */
export interface ExternalListingDetail extends ChatExternalListing {
  status: string;
  category: string;
  /** The source's own words for the condition, when it gave any. */
  source_condition?: string;
  brand?: string;
  model?: string;
  price_basis: string;
  ends_at?: string;
  description?: string;
  description_truncated?: true;
  images: string[];
  /** The listing's page on Thingery. */
  page_url: string;
}

/** eBay sends the condition as a number; these are the names it shows for them. */
const EBAY_CONDITIONS: Record<string, string> = {
  "1000": "New",
  "1500": "New other",
  "1750": "New with defects",
  "2000": "Certified refurbished",
  "2010": "Excellent - Refurbished",
  "2020": "Very Good - Refurbished",
  "2030": "Good - Refurbished",
  "2500": "Seller refurbished",
  "2750": "Like new",
  "3000": "Used",
  "4000": "Very Good",
  "5000": "Good",
  "6000": "Acceptable",
  "7000": "For parts or not working",
};

/** The source's condition in words; undefined when all we have is a number nobody can read. */
export function sourceConditionWords(sourceId: string, raw: string | null): string | undefined {
  if (!raw) return undefined;
  if (sourceId === "ebay" && Object.hasOwn(EBAY_CONDITIONS, raw)) return EBAY_CONDITIONS[raw];
  return /^\d+$/.test(raw) ? undefined : raw;
}

/** Null when it does not exist or is no longer shown. */
export async function readExternalListing(id: string): Promise<ExternalListingDetail | null> {
  const { rows } = await pool.query(
    `SELECT id, source_id, title, price_cents, currency, observed_at, location, condition, status, category,
            source_condition, brand, model, price_basis, ends_at, description, images
       FROM external_listings WHERE id = $1 AND ${EXTERNAL_VISIBLE}`,
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  const sourceCondition = sourceConditionWords(row.source_id, row.source_condition);
  const description = [...((row.description as string | null) ?? "").trim()];
  return {
    id: row.id,
    source_id: row.source_id,
    title: [...row.title].slice(0, CHAT_EXTERNAL_TITLE_MAX).join(""),
    price_cents: Number(row.price_cents),
    currency: row.currency,
    price_basis: row.price_basis,
    ...(row.ends_at ? { ends_at: row.ends_at.toISOString() } : {}),
    condition: row.condition,
    ...(sourceCondition ? { source_condition: sourceCondition } : {}),
    category: row.category,
    ...(row.brand ? { brand: row.brand } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.location ? { location: row.location } : {}),
    ...(description.length > 0 ? { description: description.slice(0, EXTERNAL_DESCRIPTION_MAX).join("") } : {}),
    ...(description.length > EXTERNAL_DESCRIPTION_MAX ? { description_truncated: true as const } : {}),
    images: (row.images as string[]).filter((url) => url.startsWith("https://")).slice(0, EXTERNAL_IMAGES_MAX),
    status: row.status,
    observed_at: row.observed_at.toISOString(),
    page_url: externalGoUrl(row.id).replace("/go/", "/external/"),
    go_url: externalGoUrl(row.id),
    found_via: EXTERNAL_FOUND_VIA,
  };
}
