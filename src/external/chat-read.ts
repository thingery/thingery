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
// - F2 filter honesty: the caller skips this read entirely when the chat
//   search carries a condition or price filter — external rows have no
//   condition grade and no FX-normalized price, so a filtered search is
//   first-party-only (same rule as the web feed, spec §D4).
// - F5 rollout honesty: no flag on this read — rollback is image redeploy.
//   (The web-side `externalSurfaceEnabled` flag gates cards/feed only.)
//
// The read is one parameterized SELECT against the local `external_listings`
// table — the same data the guarded /internal/external-listings endpoint
// serves — capped at CHAT_EXTERNAL_LIMIT rows, so no upstream marketplace
// egress and no fan-out beyond the existing chat turn limits.

import { pool } from "../db.js";
import { categoryFilterNames, resolveCategory } from "../categories.js";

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

/** Web-visible set, identical to the internal endpoint's projection rule. */
const CHAT_EXTERNAL_VISIBLE = "status IN ('active', 'stale')";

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

/** One bounded external read for a chat search. Throws only on infrastructure
 *  failure; the caller degrades to first-party-only results (no `external` key). */
export async function searchExternalForChat(input: {
  q?: string;
  category?: string;
}): Promise<ChatExternalListing[]> {
  const where: string[] = [CHAT_EXTERNAL_VISIBLE];
  const params: unknown[] = [];
  const q = typeof input.q === "string" ? input.q.trim() : "";
  if (q) {
    // Same escaping as the guarded endpoint: the pattern never reaches SQL raw.
    const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    params.push(pattern);
    where.push(
      `(title ILIKE $${params.length} ESCAPE '\\' OR brand ILIKE $${params.length} ESCAPE '\\'
       OR model ILIKE $${params.length} ESCAPE '\\' OR description ILIKE $${params.length} ESCAPE '\\')`,
    );
  }
  const category = typeof input.category === "string" ? input.category.trim() : "";
  if (category) {
    // Unknown category degrades to no external rows (the model-facing search
    // still returns its internal results) — never a thrown error.
    const resolved = await resolveCategory(category);
    if (!resolved) return [];
    params.push(await categoryFilterNames(resolved.canonical));
    where.push(`category = ANY($${params.length})`);
  }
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
     ORDER BY observed_at DESC, id DESC
     LIMIT ${CHAT_EXTERNAL_LIMIT}`,
    params,
  );
  return rows.map((row) => ({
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
}
