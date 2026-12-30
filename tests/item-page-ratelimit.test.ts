// THI-3882 (from the THI-3880 review of PR #624, OWASP API #4): the public
// item page GET /item/:id is unauthenticated and costs a DB read per render
// (item + seller profile, plus the published-review list once THI-3837
// lands). This pins the per-IP limiter now wired in front of the route
// (orderPageLimiter posture, THI-1616): bucket exhausts at exactly
// itemPageLimiter.max requests per window, the 429 body is uniform and
// id-independent (no item-existence oracle — see orderRateLimitedBody F15
// property), and the no-store/same-origin/Retry-After headers ride the limit
// path. Regression: before this change the route had NO limiter — every
// request reached the handler (30 allowed / 5 limited below would have been
// 35 allowed / 0 limited).
// In-process only: getItem/sellerFromSession are spied, no Postgres needed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { Request, Response } from "express";
import * as items from "../src/items.js";
import * as auth from "../src/auth.js";
import type { ItemRow } from "../src/db.js";
import { itemPage, itemPageLimiter, itemPageRateLimit } from "../src/web-pages.js";
import { listenLocal } from "./listen-local.js";

const item: ItemRow = {
  id: "itm-thi3882",
  seller_id: "seller-thi3882",
  title: "Sony A6400 body + kit lens",
  description: "Well kept.",
  category: "cameras",
  condition: "used_good",
  brand: "Sony",
  price_cents: 52000,
  currency: "EUR",
  location: "Dublin",
  weight_grams: 403,
  dimensions_mm: "120x67x60",
  shipping_tier: "standard",
  shipping_price_cents: 500,
  images: ["https://cdn.example.com/a.jpg"],
  attributes: {},
  status: "active",
  photo_required: true,
  created_at: new Date("2026-10-01T00:00:00Z"),
};

describe("item-page rate limit (THI-3882)", () => {
  let server: Server;
  let baseUrl: string;
  let getItemSpy: ReturnType<typeof vi.spyOn>;
  let sessionSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    itemPageLimiter.reset();
    getItemSpy = vi.spyOn(items, "getItem").mockResolvedValue(item);
    sessionSpy = vi.spyOn(auth, "sellerFromSession").mockResolvedValue(null);
    const app = express();
    // Route order mirrors src/index.ts: limiter in front of the handler.
    app.get("/item/:id", itemPageRateLimit, itemPage);
    // Terminal error middleware like the real mount (never hit here — the
    // handler is fully mocked — but keeps the shape honest).
    server = await listenLocal(app);
    const address = server.address();
    if (typeof address === "object" && address) baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(() => {
    server.close();
    getItemSpy.mockRestore();
    sessionSpy.mockRestore();
  });

  it("rate-limits /item/:id per IP: handler runs at most itemPageLimiter.max times per window", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 35; i += 1) {
      const res = await fetch(`${baseUrl}/item/${item.id}`);
      statuses.push(res.status);
      await res.text(); // drain the body so the connection is reusable
    }
    // First itemPageLimiter.max requests pass through; the rest 429.
    const allowed = statuses.filter((s) => s === 200).length;
    const limited = statuses.filter((s) => s === 429).length;
    expect(allowed).toBe(30);
    expect(limited).toBe(5);
    // The amplification is capped: exactly the allowed requests reach the
    // item lookup (pre-change this would be 35).
    expect(getItemSpy).toHaveBeenCalledTimes(30);
  });

  it("429 body is uniform and id-independent — no oracle, headers kept", async () => {
    // Exhaust the bucket on a LIVE item id, then compare the limit path for
    // the live id vs a nonexistent id — byte-identical.
    for (let i = 0; i < 30; i += 1) {
      await (await fetch(`${baseUrl}/item/${item.id}`)).text();
    }
    const known = await fetch(`${baseUrl}/item/${item.id}`);
    const unknown = await fetch(`${baseUrl}/item/00000000-0000-4000-8000-000000000000`);
    expect(known.status).toBe(429);
    expect(unknown.status).toBe(429);
    for (const res of [known, unknown]) {
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("same-origin");
      expect(res.headers.get("retry-after")).toBe("60");
    }
    const knownBody = await known.text();
    const unknownBody = await unknown.text();
    expect(knownBody).toBe(unknownBody); // no known/unknown fork on 429
    expect(knownBody).toContain("Too many requests");
    // Neither the rendered item (would confirm the item exists) nor the
    // not-found line (would deny it) — and never any item data.
    expect(knownBody).not.toContain("Sony A6400");
    expect(knownBody).not.toContain("Not found");
    expect(knownBody).not.toContain("This item does not exist");
    // A bucket reset revives the route: the next request renders again
    // (proves the 429s came from the limiter, not the handler).
    itemPageLimiter.reset();
    const revived = await fetch(`${baseUrl}/item/${item.id}`);
    expect(revived.status).toBe(200);
    await revived.text();
  });

  it("distinct IPs get independent buckets (per-IP, not global)", async () => {
    // Burn one bucket to the edge, then verify a different source IP is not
    // starved by it — the limiter keys on req.ip.
    const reqOf = (ip: string) =>
      ({
        params: { id: item.id },
        ip,
        protocol: "https",
        get: () => "thingery.test",
      }) as unknown as Request;
    const resOf = () => {
      const res = {
        status: vi.fn(() => res),
        set: vi.fn(),
        send: vi.fn(),
      } as unknown as Response;
      return res;
    };
    const next = vi.fn();
    for (let i = 0; i < 30; i += 1) {
      itemPageRateLimit(reqOf("10.0.0.1"), resOf(), next);
    }
    expect(next).toHaveBeenCalledTimes(30);
    next.mockClear();
    // 31st from the same IP is limited...
    itemPageRateLimit(reqOf("10.0.0.1"), resOf(), next);
    expect(next).not.toHaveBeenCalled();
    // ...but a fresh IP passes.
    itemPageRateLimit(reqOf("10.0.0.2"), resOf(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
