// Shared anonymous page-bucket posture (THI-1616 → THI-3882 → THI-3888).
//
// Every unauthenticated page-like read with per-request DB cost is fronted
// by a per-IP token bucket with these exact parameters (OWASP API #4,
// Unrestricted Resource Consumption; named threats: scraping, hot-path
// amplification). One mechanism, many surfaces: each route keeps its OWN
// bucket instance (per-surface caps, the orderPageLimiter convention) and
// its own FIXED limit body (id-independent, no known/unknown fork — never
// an existence oracle), while this module owns the posture: bucket shape,
// allow→next / deny→429 flow, and the limit-path headers
// (Cache-Control: no-store, Referrer-Policy: same-origin, Retry-After: 60).
//
// Deliberately dependency-light (only express types + RateLimiter): the
// HTML page renderers (web-pages.ts) and the JSON read surfaces
// (home-search.ts, wanted-feed.ts) all sit on this helper without import
// cycles. Exported for tests (reset convention: each surface exports its
// limiter instance so tests can reset it).

import type { NextFunction, Request, RequestHandler, Response } from "express";
import { RateLimiter } from "./rate-limit.js";

/** Bucket capacity per IP per window — 30 req/min, the anonymous /mcp and
 *  /order/:id posture value. Pinned by tests; change deliberately, not
 *  silently. */
export const ANONYMOUS_PAGE_MAX = 30;

/** Refill window — 1 minute, continuous refill (RateLimiter semantics). */
export const ANONYMOUS_PAGE_WINDOW_MS = 60_000;

/** Retry-After hint on the limit path, in seconds. */
export const ANONYMOUS_PAGE_RETRY_AFTER_SECONDS = 60;

/** Fresh per-surface bucket with the posture parameters. One instance per
 *  route — buckets are never shared between surfaces, so a scraper working
 *  one page cannot starve the others and each keeps its own documented
 *  cap. */
export const anonymousPageBucket = (): RateLimiter =>
  new RateLimiter(ANONYMOUS_PAGE_MAX, ANONYMOUS_PAGE_WINDOW_MS);

/** Builds the limit middleware for one surface: `limiter.allow(req.ip)`
 *  mediates every request (Complete Mediation — the bucket fires BEFORE
 *  any lookup, so the 429 path never touches the DB and cannot fork on
 *  known/unknown ids); when the bucket is dry the response gets the
 *  posture headers and `sendLimitedBody` renders the surface's fixed,
 *  value-free body (HTML page shape or JSON error — caller's choice, kept
 *  identical for every id and every requester). */
export function anonymousPageRateLimit(
  limiter: RateLimiter,
  sendLimitedBody: (res: Response) => void,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (limiter.allow(req.ip ?? "unknown")) {
      next();
      return;
    }
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "same-origin");
    res.set("Retry-After", String(ANONYMOUS_PAGE_RETRY_AFTER_SECONDS));
    res.status(429);
    sendLimitedBody(res);
  };
}
