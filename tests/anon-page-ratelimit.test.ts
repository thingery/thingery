// THI-3888 (follow-up to THI-3882 / PR #630): the anonymous per-IP
// page-bucket posture extended to the remaining unauthenticated read
// surfaces with per-request DB cost — GET /wanted/:id (one getWanted read
// per render), GET /search.json (the SAME searchItems feed choke point as
// /browse, embedding rank + keyword fallback, no server-side cache), and
// GET /wanted/demand.json (one uncached aggregate GROUP BY per hit). Each
// now carries its own 30/min/IP bucket (anonymousPageBucket) behind the
// shared anon-page-limit middleware: fixed id/value-independent 429 body
// (no existence oracle — the F15 property), no-store / same-origin /
// Retry-After on the limit path (orderPageLimiter posture, THI-1616).
// Regression: before this change these routes had NO limiter — every
// request reached the handler (the 30-allowed / 5-limited assertions below
// would have been 35 allowed / 0 limited, and the handler call counts 35).
// In-process only: the data seams are spied, no Postgres needed
// (tests/item-page-ratelimit.test.ts pattern).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { Request, Response } from "express";
import * as feed from "../src/wanted-feed.js";
import type { WantedPublicVM } from "../src/wanted-feed.js";
import { pool } from "../src/db.js";
import * as items from "../src/items.js";
import {
  homeSearchHandler,
  homeSearchLimiter,
  homeSearchRateLimit,
} from "../src/home-search.js";
import { wantedDetailPage, wantedPageLimiter, wantedPageRateLimit } from "../src/web-pages.js";
import { wantedDemandLimiter, wantedDemandRateLimit } from "../src/wanted-feed.js";
import {
  orderPageLimiter,
  itemPageLimiter,
} from "../src/web-pages.js";
import {
  ANONYMOUS_PAGE_MAX,
  ANONYMOUS_PAGE_RETRY_AFTER_SECONDS,
  ANONYMOUS_PAGE_WINDOW_MS,
} from "../src/anon-page-limit.js";
import { RateLimiter } from "../src/rate-limit.js";
import { listenLocal } from "./listen-local.js";

const wanted: WantedPublicVM = {
  id: "22222222-2222-4222-8222-222222222201",
  title: "Nintendo Switch OLED",
  notes: "With dock and both Joy-Cons, small scratches fine.",
  category: "electronics",
  condition: "good",
  budget_min_cents: 15000,
  budget_max_cents: 20000,
  currency: "EUR",
  reference_images: [],
  created_at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
  expires_at: new Date(Date.now() + 25 * 24 * 60 * 60 * 1000).toISOString(),
  status: "active",
};

const searchRow = {
  id: "item-1",
  title: "Diplomat fountain pen",
  price_cents: 12000,
  currency: "EUR",
  condition: "good",
  category: "stationery",
  images: ["/img/pen.webp"],
  status: "active",
  score: 0,
};

const demandRow = { category: "electronics", count: 3, example_title: "Mixer" };

/** Shared fetch-loop harness: mounts one route with its limiter in front of
 *  the handler (route order mirrors src/index.ts) and returns a helper that
 *  GETs a path and reports status + drained body + selected headers. */
async function harness(
  mount: (app: express.Express) => void,
): Promise<{ get: (path: string) => Promise<{ status: number; body: string; contentType: string | null; cacheControl: string | null; referrerPolicy: string | null; retryAfter: string | null }>; close: () => void }> {
  const app = express();
  mount(app);
  const server = await listenLocal(app);
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("no address");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const get = async (path: string) => {
    const res = await fetch(`${baseUrl}${path}`);
    const out = {
      status: res.status,
      body: await res.text(), // drain so the connection is reusable
      contentType: res.headers.get("content-type"),
      cacheControl: res.headers.get("cache-control"),
      referrerPolicy: res.headers.get("referrer-policy"),
      retryAfter: res.headers.get("retry-after"),
    };
    return out;
  };
  return { get, close: () => server.close() };
}

const reqOf = (ip: string, params: Record<string, string> = {}, query: Record<string, unknown> = {}) =>
  ({ params, query, ip, protocol: "https", get: () => "thingery.test" }) as unknown as Request;
const resOf = () => {
  const res = {
    status: vi.fn(() => res),
    set: vi.fn(),
    send: vi.fn(),
    json: vi.fn(),
  } as unknown as Response;
  return res;
};

describe("anonymous page-bucket posture (THI-3888) — shared constants", () => {
  it("keeps the orderPageLimiter posture values: 30 req/min/IP, Retry-After 60", () => {
    expect(ANONYMOUS_PAGE_MAX).toBe(30);
    expect(ANONYMOUS_PAGE_WINDOW_MS).toBe(60_000);
    expect(ANONYMOUS_PAGE_RETRY_AFTER_SECONDS).toBe(60);
  });

  it("every anonymous read surface keeps its OWN bucket — never a shared pool", () => {
    // Byte-compatibility guard for the THI-1616/THI-3882 semantics: a
    // scraper working one surface must not starve the others, and the
    // pre-existing order/item buckets must stay separate.
    const limiters = [
      orderPageLimiter,
      itemPageLimiter,
      wantedPageLimiter,
      homeSearchLimiter,
      wantedDemandLimiter,
    ];
    expect(new Set(limiters).size).toBe(limiters.length);
    for (const limiter of limiters) expect(limiter).toBeInstanceOf(RateLimiter);
  });
});

describe("wanted-page rate limit (THI-3888) — GET /wanted/:id", () => {
  let h: Awaited<ReturnType<typeof harness>>;
  let getWantedSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    wantedPageLimiter.reset();
    getWantedSpy = vi.spyOn(feed, "getWanted").mockResolvedValue(wanted);
    h = await harness((app) => {
      app.get("/wanted/:id", wantedPageRateLimit, wantedDetailPage);
    });
  });

  afterEach(() => {
    h.close();
    getWantedSpy.mockRestore();
  });

  it("rate-limits /wanted/:id per IP: handler runs at most 30 times per window", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 35; i += 1) {
      statuses.push((await h.get(`/wanted/${wanted.id}`)).status);
    }
    expect(statuses.filter((s) => s === 200).length).toBe(30);
    expect(statuses.filter((s) => s === 429).length).toBe(5);
    // The amplification is capped: exactly the allowed requests reach the
    // getWanted read (pre-change this would be 35).
    expect(getWantedSpy).toHaveBeenCalledTimes(30);
  });

  it("429 body is uniform and id-independent — no oracle, headers kept", async () => {
    for (let i = 0; i < 30; i += 1) await h.get(`/wanted/${wanted.id}`);
    const known = await h.get(`/wanted/${wanted.id}`);
    const unknown = await h.get("/wanted/00000000-0000-4000-8000-000000000000");
    const malformed = await h.get("/wanted/not-a-uuid");
    for (const r of [known, unknown, malformed]) {
      expect(r.status).toBe(429);
      expect(r.cacheControl).toBe("no-store");
      expect(r.referrerPolicy).toBe("same-origin");
      expect(r.retryAfter).toBe("60");
    }
    // One shape for live, nonexistent, and malformed ids — the limit path
    // cannot become a wanted-existence oracle.
    expect(known.body).toBe(unknown.body);
    expect(known.body).toBe(malformed.body);
    expect(known.body).toContain("Too many requests");
    // Neither the rendered wanted (would confirm it exists) nor the
    // not-found line (would deny it) — and never any wanted data.
    expect(known.body).not.toContain("Nintendo Switch OLED");
    expect(known.body).not.toContain("Not found");
    expect(known.body).not.toContain("does not exist");
    // A bucket reset revives the route: the next request renders again
    // (proves the 429s came from the limiter, not the handler).
    wantedPageLimiter.reset();
    expect((await h.get(`/wanted/${wanted.id}`)).status).toBe(200);
  });

  it("distinct IPs get independent buckets (per-IP, not global)", () => {
    const next = vi.fn();
    for (let i = 0; i < 30; i += 1) wantedPageRateLimit(reqOf("10.1.0.1", { id: wanted.id }), resOf(), next);
    expect(next).toHaveBeenCalledTimes(30);
    next.mockClear();
    wantedPageRateLimit(reqOf("10.1.0.1", { id: wanted.id }), resOf(), next);
    expect(next).not.toHaveBeenCalled();
    wantedPageRateLimit(reqOf("10.1.0.2", { id: wanted.id }), resOf(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe("home-search rate limit (THI-3888) — GET /search.json", () => {
  let h: Awaited<ReturnType<typeof harness>>;
  let searchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    homeSearchLimiter.reset();
    searchSpy = vi.spyOn(items, "searchItems").mockResolvedValue([searchRow] as never);
    h = await harness((app) => {
      app.get("/search.json", homeSearchRateLimit, homeSearchHandler);
    });
  });

  afterEach(() => {
    h.close();
    searchSpy.mockRestore();
  });

  it("rate-limits /search.json per IP: the /browse choke point runs at most 30 times per window", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 35; i += 1) {
      statuses.push((await h.get("/search.json?q=pen")).status);
    }
    expect(statuses.filter((s) => s === 200).length).toBe(30);
    expect(statuses.filter((s) => s === 429).length).toBe(5);
    expect(searchSpy).toHaveBeenCalledTimes(30);
  });

  it("429 is a fixed JSON body — no q oracle (also for queries the handler would 400), headers kept", async () => {
    for (let i = 0; i < 30; i += 1) await h.get("/search.json?q=pen");
    const validQ = await h.get("/search.json?q=pen");
    const otherQ = await h.get("/search.json?q=zzzzzzz");
    const shortQ = await h.get("/search.json?q=a"); // would 400 if it reached the handler
    for (const r of [validQ, otherQ, shortQ]) {
      expect(r.status).toBe(429);
      expect(r.contentType).toContain("application/json");
      expect(r.cacheControl).toBe("no-store");
      expect(r.referrerPolicy).toBe("same-origin");
      expect(r.retryAfter).toBe("60");
    }
    // One shape for every q — live results, no-hit queries, and malformed
    // input are indistinguishable on the limit path (no query oracle).
    expect(validQ.body).toBe(otherQ.body);
    expect(validQ.body).toBe(shortQ.body);
    expect(JSON.parse(validQ.body)).toEqual({ error: "Too many requests. Try again later." });
    // Never any search data on the limit path.
    expect(validQ.body).not.toContain("Diplomat");
    // A bucket reset revives the route.
    homeSearchLimiter.reset();
    expect((await h.get("/search.json?q=pen")).status).toBe(200);
  });

  it("distinct IPs get independent buckets (per-IP, not global)", () => {
    const next = vi.fn();
    for (let i = 0; i < 30; i += 1) homeSearchRateLimit(reqOf("10.2.0.1"), resOf(), next);
    expect(next).toHaveBeenCalledTimes(30);
    next.mockClear();
    homeSearchRateLimit(reqOf("10.2.0.1"), resOf(), next);
    expect(next).not.toHaveBeenCalled();
    homeSearchRateLimit(reqOf("10.2.0.2"), resOf(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe("wanted-demand rate limit (THI-3888) — GET /wanted/demand.json", () => {
  let h: Awaited<ReturnType<typeof harness>>;
  let querySpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    wantedDemandLimiter.reset();
    // wantedDemandHandler → wantedDemandByCategory is an intra-module call
    // (no namespace seam to spy), so the test watches the DB seam itself:
    // one aggregate pool.query per allowed request (home-search.test.ts
    // pattern).
    querySpy = vi.spyOn(pool, "query").mockResolvedValue({ rows: [demandRow] } as never);
    h = await harness((app) => {
      app.get("/wanted/demand.json", wantedDemandRateLimit, feed.wantedDemandHandler);
    });
  });

  afterEach(() => {
    h.close();
    querySpy.mockRestore();
  });

  it("rate-limits /wanted/demand.json per IP: at most 30 aggregate reads per window", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 35; i += 1) {
      statuses.push((await h.get("/wanted/demand.json")).status);
    }
    expect(statuses.filter((s) => s === 200).length).toBe(30);
    expect(statuses.filter((s) => s === 429).length).toBe(5);
    // The amplification is capped: exactly the allowed requests reach the
    // aggregate query (pre-change this would be 35).
    expect(querySpy).toHaveBeenCalledTimes(30);
  });

  it("429 is a fixed JSON body — no data, no counts, headers kept", async () => {
    for (let i = 0; i < 30; i += 1) await h.get("/wanted/demand.json");
    const limited = await h.get("/wanted/demand.json");
    expect(limited.status).toBe(429);
    expect(limited.contentType).toContain("application/json");
    expect(limited.cacheControl).toBe("no-store");
    expect(limited.referrerPolicy).toBe("same-origin");
    expect(limited.retryAfter).toBe("60");
    expect(JSON.parse(limited.body)).toEqual({ error: "Too many requests. Try again later." });
    // Never any demand data on the limit path.
    expect(limited.body).not.toContain("electronics");
    expect(limited.body).not.toContain("Mixer");
    // A bucket reset revives the route.
    wantedDemandLimiter.reset();
    expect((await h.get("/wanted/demand.json")).status).toBe(200);
  });

  it("distinct IPs get independent buckets (per-IP, not global)", () => {
    const next = vi.fn();
    for (let i = 0; i < 30; i += 1) wantedDemandRateLimit(reqOf("10.3.0.1"), resOf(), next);
    expect(next).toHaveBeenCalledTimes(30);
    next.mockClear();
    wantedDemandRateLimit(reqOf("10.3.0.1"), resOf(), next);
    expect(next).not.toHaveBeenCalled();
    wantedDemandRateLimit(reqOf("10.3.0.2"), resOf(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
