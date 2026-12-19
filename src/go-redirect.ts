// THI-3117 (click-out tracking & attribution, spec v2.1 §3.2): the
// `/go/{itemId}` referral redirect service. Sends a buyer/agent from
// thingery.dev to the shop's own product page with attribution parameters
// appended (`utm_source`, `utm_medium`, `utm_campaign={sellerId}`, `item_id`,
// `query_id`). Mounted at the app root in src/index.ts (non-protected file)
// before the static fallback — Caddy already falls unmapped paths through to
// the core, so no proxy change (fail-closed 404 today, redirect after this
// PR).
//
// THI-4574 Phase 1 (spec rev 2 §5, THI-4575 T2/F3): the SAME `/go/:id`
// endpoint gains an external-listing branch. Lookup order is ITEMS FIRST —
// the first-party path above is byte-for-byte unchanged — then
// external_listings. The external branch 302s `source_url` verbatim (no
// attribution params) only for `active|stale` rows and only when the URL
// passes the full THI-3146 discipline AT CLICK TIME (https-only, no
// userinfo, ≤2048 chars, exact WHATWG host equality against the registry's
// allow-listed domains — the write-time §7.4 gate is defense in depth,
// never a substitute). removed|blocked — or any registry/URL validation
// failure — answers 404 + `external_missing` (F3; non-availability: never
// feeds the first-party availability watermark). An id found in NEITHER
// table stays `item_missing` with both ids NULL — existing analytics
// meaning untouched. Success emits `external_click_out` (external_listing_id
// only — no item/query refs, F2). The target is never fetched, never
// stored, never logged (privacy contract; no SSRF surface).
//
// Fail-closed at every step; every failure emits a `click_out_404` event and
// answers 404 (spec §3.2 pipeline, reasons in the fixed schema enum):
//   1. id is not a UUID            → item_malformed_id   (no ids stored)
//   2. unknown id                  → item_missing        (no ids stored)
//      status ≠ active             → item_not_live       (never redirect)
//   3. seller has no profile.shop  → shop_not_onboarded  (referral opt-in IS
//      the presence of profile.shop — no self-serve onboarding in P1, so an
//      arbitrary account cannot weaponize /go)
//   4. attributes.external_url absent → no_external_url
//   5. target invalid              → external_url_invalid: https only, no
//      userinfo, ≤ 2048 chars, and EXACT parsed-origin equality with the
//      shop's registered `profile.shop.url` — both sides parsed with the
//      WHATWG URL parser (scheme https, host lowercased/punycode-normalized,
//      port included), NEVER a raw string compare: WHATWG normalization is
//      what defeats IDN/homograph and case tricks (Security verdict
//      THI-3146, constraint 1).
// A compromised or malicious seller account therefore cannot redirect to
// arbitrary hosts, and cross-shop attribution gaming is structurally
// impossible. Accepted residual (docs, PR 4): the shop's OWN open-redirect
// endpoint could be the final hop — that URL space belongs to the shop.
//
// Privacy: the target URL is never stored — only the event row's UUIDs (and
// the fixed reason on failures). Latency: the click_out event insert races a
// 1 s timeout (src/tracking-events.ts), so a degraded DB can add at most 1 s
// before the 302 — never the pool's 3 s statement_timeout.
//
// No SSRF surface: the core never fetches the target; it only 302s.

import type { Request, Response, NextFunction } from "express";
import { pool } from "./db.js";
import { RateLimiter } from "./rate-limit.js";
import { trackEvent, type ClickOut404Reason } from "./tracking-events.js";
import { getExternalSource } from "./external/registry.js";
import { validateSourceUrl } from "./external/quality-gate.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Per-IP click limiter: click-spam must not inflate attribution or hammer
 *  the DB (spec §3.2). Env-overridable, clamped to a sane band. */
function goRateLimitPerMin(): number {
  const raw = Number(process.env.GO_RATE_LIMIT_PER_MIN);
  if (!Number.isFinite(raw)) return 120;
  return Math.max(1, Math.min(10_000, Math.trunc(raw)));
}

/** Built lazily so GO_RATE_LIMIT_PER_MIN is read on first use (tests set it
 *  after module load; prod reads it once before serving traffic). */
let limiter: RateLimiter | null = null;
function rateLimiter(): RateLimiter {
  if (!limiter) limiter = new RateLimiter(goRateLimitPerMin(), 60_000);
  return limiter;
}
/** Test seam: drop the cached limiter so env changes take effect. */
export function resetGoLimiter(): void {
  limiter = null;
}

/** Limiter middleware: 429 (no-store) when the bucket is dry. */
export function goRateLimit(req: Request, res: Response, next: NextFunction): void {
  if (!rateLimiter().allow(`ip:${req.ip ?? "unknown"}`)) {
    res.set("Cache-Control", "no-store");
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  next();
}

/** Parse and validate the shop's registered origin. `profile.shop.url` is
 *  ORIGIN-ONLY by contract; this is BOTH the write-time validator used by the
 *  ops onboarding tooling (scripts/onboard-shop.ts) and the click-time gate
 *  here — one shape, one parser, fail-closed on both ends. Click-time
 *  validation stays the real gate: a malformed registered origin fails
 *  closed here. Returns the WHATWG-normalized origin, or null. */
export function shopOriginOf(shopUrl: string): string | null {
  if (typeof shopUrl !== "string" || shopUrl.length === 0 || shopUrl.length > 2048) return null;
  try {
    const parsed = new URL(shopUrl);
    // Origin-only shape: https, no userinfo, no path/query/hash beyond root.
    if (
      parsed.protocol !== "https:" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      (parsed.pathname !== "/" && parsed.pathname !== "") ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Validate a deep-link candidate (spec §3.2 step 5). Returns the parsed URL
 *  or null for ANY violation — callers fail closed with one fixed reason. */
export function validateExternalUrl(raw: unknown, shopUrl: string): URL | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return null;
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return null;
  }
  if (target.protocol !== "https:") return null;
  if (target.username !== "" || target.password !== "") return null;
  const shopOrigin = shopOriginOf(shopUrl);
  if (shopOrigin === null) return null;
  // Exact parsed-origin equality on both WHATWG-normalized origins — never
  // a raw string compare (THI-3146 constraint 1).
  if (target.origin !== shopOrigin) return null;
  return target;
}

/** The five attribution parameters, appended with priority over any
 *  same-named target params (existing params otherwise preserved). */
function applyAttribution(target: URL, sellerId: string, itemId: string, queryId: string | null): void {
  const params: Array<[string, string]> = [
    ["utm_source", "thingery.dev"],
    ["utm_medium", "referral"],
    ["utm_campaign", sellerId],
    ["item_id", itemId],
  ];
  if (queryId !== null) params.push(["query_id", queryId]);
  for (const [key, value] of params) {
    target.searchParams.delete(key);
    target.searchParams.set(key, value);
  }
}

/** Emit the fixed-shape 404 event for one failure reason. `item_malformed_id`
 *  and `item_missing` carry no ids (there is no items row / no UUID); the
 *  other reasons carry item+seller. Never throws. */
async function emitClickOut404(
  reason: ClickOut404Reason,
  ids: { itemId: string | null; sellerId: string | null; queryId: string | null },
): Promise<void> {
  await trackEvent({
    type: "click_out_404",
    reason,
    itemId: ids.itemId,
    sellerId: ids.sellerId,
    queryId: ids.queryId,
    channel: "web",
  });
}

/** THI-4574 §5 — the external-listing branch of `/go/:id`. Called ONLY when
 *  the id parsed as a UUID but no items row exists (item-first precedence).
 *  Returns true when the request was fully handled (redirect or 404); false
 *  when the id is unknown to BOTH tables (caller emits the unchanged
 *  `item_missing` 404 — F3: existing analytics meaning untouched).
 *
 *  Redirectability (T2): `active|stale` only; the stored source_url must
 *  pass the full THI-3146 discipline at CLICK TIME against the registry's
 *  allow-listed domains (exact WHATWG host — no subdomain wildcards). Any
 *  failure (removed/blocked/registry-less source/invalid URL) answers 404 +
 *  `external_missing` — one fixed reason for "this external offer cannot be
 *  redirected", and a non-availability signal for the watermark (F3). */
async function goExternalRedirect(
  res: Response,
  listingId: string,
  queryId: string | null,
): Promise<boolean> {
  const row = await pool.query<{ id: string; source_id: string; source_url: string; status: string }>(
    "SELECT id, source_id, source_url, status FROM external_listings WHERE id = $1",
    [listingId],
  );
  if (row.rows.length === 0) return false;
  const listing = row.rows[0];

  const failClosed = async (): Promise<void> => {
    // F3: external_missing carries item_id NULL, seller NULL (no first-party
    // parties involved); the schema keeps external_listing_id NULL on 404
    // rows — the reason class is the record.
    await emitClickOut404("external_missing", { itemId: null, sellerId: null, queryId });
    notFound(res);
  };

  // `active|stale` only (T2): removed/blocked never redirect. TTL-staled rows
  // stay redirectable until the remove TTL parks them (accepted residual).
  if (listing.status !== "active" && listing.status !== "stale") {
    await failClosed();
    return true;
  }

  // Click-time THI-3146 discipline against the registry allow-list. An
  // unknown source_id (registry pruned since ingest) fails closed too.
  const src = getExternalSource(listing.source_id);
  const target = src === null ? null : validateSourceUrl(src, listing.source_url);
  if (target === null) {
    await failClosed();
    return true;
  }

  // Success: `external_click_out` (external_listing_id only — F2), then a
  // plain 302 to the source URL VERBATIM — no attribution params in Phase 1,
  // target never stored/logged/fetched.
  await trackEvent({ type: "external_click_out", externalListingId: listing.id, channel: "web" });
  res.redirect(302, target);
  return true;
}

function notFound(res: Response): void {
  res.set("Cache-Control", "no-store");
  res.status(404).json({ error: "Not found." });
}

/** The `/go/:itemId` handler (spec §3.2). Fail-closed; every step bounded. */
export async function goRedirect(req: Request, res: Response): Promise<void> {
  res.set("Cache-Control", "no-store");
  // `query_id` is optional attribution: invalid values degrade attribution,
  // never the redirect (omitted — spec §3.2 step 6).
  const rawQueryId = typeof req.query.query_id === "string" ? req.query.query_id : "";
  const queryId = UUID_RE.test(rawQueryId) ? rawQueryId : null;

  try {
    // 1. Parse id.
    const rawId = typeof req.params.itemId === "string" ? req.params.itemId : "";
    if (!UUID_RE.test(rawId)) {
      await emitClickOut404("item_malformed_id", { itemId: null, sellerId: null, queryId });
      notFound(res);
      return;
    }

    // 2. Load item (one roundtrip: id, owner, status, deep link).
    const item = await pool.query<{ id: string; seller_id: string; status: string; attributes: Record<string, unknown> }>(
      `SELECT id, seller_id, status, attributes FROM items WHERE id = $1`,
      [rawId],
    );
    if (item.rows.length === 0) {
      // THI-4574 §5: item-first precedence — an id absent from `items` may
      // still be an external listing. The external branch fully handles
      // (302 or its own 404) or reports "unknown to both tables".
      if (await goExternalRedirect(res, rawId, queryId)) return;
      await emitClickOut404("item_missing", { itemId: null, sellerId: null, queryId });
      notFound(res);
      return;
    }
    const row = item.rows[0];
    if (row.status !== "active") {
      // pending/stored/reserved/sold/deleted/suspended never redirect.
      await emitClickOut404("item_not_live", { itemId: row.id, sellerId: row.seller_id, queryId });
      notFound(res);
      return;
    }

    // 3. Load shop config — presence of profile.shop IS the referral opt-in.
    const seller = await pool.query<{ shop: unknown }>(
      `SELECT profile->'shop' AS shop FROM sellers WHERE id = $1`,
      [row.seller_id],
    );
    const shop = seller.rows[0]?.shop;
    if (typeof shop !== "object" || shop === null) {
      await emitClickOut404("shop_not_onboarded", { itemId: row.id, sellerId: row.seller_id, queryId });
      notFound(res);
      return;
    }

    // 4. Resolve the deep link from the item's own attributes.
    const externalUrl = (row.attributes as { external_url?: unknown } | null)?.external_url;
    if (typeof externalUrl !== "string" || externalUrl.length === 0) {
      await emitClickOut404("no_external_url", { itemId: row.id, sellerId: row.seller_id, queryId });
      notFound(res);
      return;
    }

    // 5. Validate the target (parsed-origin equality, https, no userinfo, ≤2048).
    const target = validateExternalUrl(externalUrl, (shop as { url?: unknown }).url as string);
    if (target === null) {
      await emitClickOut404("external_url_invalid", { itemId: row.id, sellerId: row.seller_id, queryId });
      notFound(res);
      return;
    }

    // 6. Append attribution (our params win on name collision).
    applyAttribution(target, row.seller_id, row.id, queryId);

    // 7. Emit click_out (≤1 s bounded), then 302 — never cached anywhere.
    await trackEvent({
      type: "click_out",
      itemId: row.id,
      sellerId: row.seller_id,
      queryId,
      channel: "web",
    });
    res.redirect(302, target.toString());
  } catch (err) {
    // DB or handler fault: fail closed (404), never a 500 or an open redirect.
    // Event emission is best-effort upstream; nothing else to do here. Log
    // line is fixed-shape — no error text (DB errors can echo row values).
    void err;
    console.log(JSON.stringify({ ts: new Date().toISOString(), type: "tracking_event_error", event: "go_redirect" }));
    if (!res.headersSent) notFound(res);
  }
}
