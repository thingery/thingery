// THI-4574 Phase 1 PR 3 — eBay adapter, fully offline (recorded-shape
// fixture; OAuth2 token endpoint served by a stub fetch). Pins T5's
// OAuth2-in-memory posture (token cached, refreshed only on expiry, never
// persisted or echoed), T4's no-contact-fields rule (seller handles never
// survive normalization), and the §7 verbatim gates (conditionId mapping,
// query-category provenance, verbatim currency, auction detection).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { AdapterCredentialError, AdapterHttpError } from "../src/external/adapter-http.js";
import { createExternalAdapter } from "../src/external/adapters/index.js";
import type { AdapterDeps, ExternalAdapter } from "../src/external/types.js";

const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL("../src/external/fixtures/ebay.json", import.meta.url)), "utf8"),
) as Record<string, unknown>;

const ENV = { EBAY_CLIENT_ID: "fixture-client-id", EBAY_CLIENT_SECRET: "fixture-client-secret" };

interface Call {
  url: string;
  init: RequestInit;
}

/** Offline fetch: OAuth2 token endpoint + search/item endpoints from the
 *  fixture; records every call for header/URL assertions. Search responses
 *  route by the request's categoryIds when a per-category recording exists
 *  (FIXTURE.searchByCategory), so THI-4858 query shapes (consoles, EU
 *  marketplaces) exercise their own recorded rows without test-only marker
 *  fields polluting the recorded-shape payloads. */
function fixtureFetch(opts: { searchTotal?: number } = {}): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const byCategory = (FIXTURE.searchByCategory ?? {}) as Record<string, Record<string, unknown>>;
  const impl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    let body: unknown;
    let status = 200;
    if (url.includes("/identity/v1/oauth2/token")) {
      body = { access_token: FIXTURE.access_token_fixture, expires_in: FIXTURE.expires_in_fixture };
    } else if (url.includes("/item_summary/search")) {
      const cat = /categoryIds=(\d+)/.exec(url)?.[1];
      if (cat !== undefined && byCategory[cat] !== undefined) {
        body = structuredClone(byCategory[cat]!);
      } else {
        const search = structuredClone(FIXTURE.search) as Record<string, unknown>;
        if (opts.searchTotal !== undefined) search.total = opts.searchTotal;
        body = search;
      }
    } else if (url.includes("/buy/browse/v1/item/")) {
      body = FIXTURE.item_active;
    } else {
      status = 404;
      body = { error: "not found" };
    }
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

function adapter(deps: Partial<AdapterDeps> = {}): ExternalAdapter {
  const built = createExternalAdapter("ebay", { rateIntervalMs: 0, env: ENV, ...deps });
  expect(built).not.toBeNull();
  return built!;
}

const Q = { q: "used iphone", category: "20349" };

const searchCall = (calls: Call[]): Call => calls.find((c) => c.url.includes("/item_summary/search"))!;
const searchHeaders = (calls: Call[]): Record<string, string> => (searchCall(calls).init.headers ?? {}) as Record<string, string>;
const searchUrl = (calls: Call[]): string => searchCall(calls).url;

describe("ebay adapter — OAuth2 client-credentials (T5: in memory only)", () => {
  it("fetches the token once with Basic auth, then reuses it across calls", async () => {
    const { fetch, calls } = fixtureFetch();
    const a = adapter({ fetchImpl: fetch });
    await a.search(Q, 1);
    await a.search(Q, 2);
    const tokenCalls = calls.filter((c) => c.url.includes("/identity/v1/oauth2/token"));
    expect(tokenCalls.length).toBe(1); // cached for the second search
    const auth = (tokenCalls[0]!.init.headers as Record<string, string>).Authorization ?? "";
    expect(auth.startsWith("Basic ")).toBe(true);
    expect(auth).not.toContain("fixture-client-secret"); // base64 only, never raw in messages… header itself is base64 — assert it decodes
    const body = tokenCalls[0]!.init.body as string;
    expect(body).toContain("grant_type=client_credentials");
    expect(body).toContain(encodeURIComponent(`${"https://api.ebay.com"}/oauth/api_scope`));
    const searchCall = calls.find((c) => c.url.includes("/item_summary/search"))!;
    expect((searchCall.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FIXTURE.access_token_fixture}`);
  });

  it("missing credentials → AdapterCredentialError naming the env NAME (never a value)", () => {
    expect(() => createExternalAdapter("ebay", { rateIntervalMs: 0, env: {} })).toThrow(AdapterCredentialError);
    expect(() => createExternalAdapter("ebay", { rateIntervalMs: 0, env: {} })).toThrow(/EBAY_CLIENT_ID/);
    expect(() => createExternalAdapter("ebay", { rateIntervalMs: 0, env: { EBAY_CLIENT_ID: "x" } })).toThrow(/EBAY_CLIENT_SECRET/);
  });
});

describe("ebay adapter — §7 mapping (fixture offline)", () => {
  it("maps rows: v1|id extraction, conditionId → slug, verbatim currency, auctions, no seller fields", async () => {
    const { fetch } = fixtureFetch();
    const page = await adapter({ fetchImpl: fetch }).search(Q, 1);
    expect(page.listings.length).toBe(3);

    const [phone, auction, refurb] = page.listings;
    expect(phone!.external_id).toBe("123456789012");
    expect(phone!.category).toBe("phones"); // query category id → registry map
    expect(phone!.source_category).toBe("20349");
    expect(phone!.condition).toBe("good"); // conditionId 3000 (Used)
    expect(phone!.source_condition).toBe("3000");
    expect(phone!.price_cents).toBe(42999);
    expect(phone!.currency).toBe("EUR");
    expect(phone!.price_basis).toBe("fixed");
    expect(phone!.stock_state).toBe("one_off");
    expect(phone!.brand).toBe("Apple");
    // T4: seller contact fields (handles) never survive normalization.
    expect(JSON.stringify(phone)).not.toContain("trusted_seller_42");
    expect(JSON.stringify(phone)).not.toContain("feedbackPercentage");

    expect(auction!.price_basis).toBe("auction"); // itemEndDate present
    expect(auction!.stock_state).toBe("auction_live");
    expect(auction!.ends_at).toBe("2026-12-20T19:05:03.000Z");
    expect(auction!.currency).toBe("USD"); // verbatim — no FX anywhere
    expect(auction!.condition).toBe("very_good"); // 4000 Very Good
    expect(auction!.source_url).toBe("https://www.ebay.co.uk/itm/987654321098");
    // THI-4994: primary image first, additionalImages appended.
    expect(auction!.images).toEqual([
      "https://i.ebayimg.com/images/g/test2/s-l500.jpg",
      "https://i.ebayimg.com/images/g/nikon2/s-l1600.jpg",
    ]);

    expect(refurb!.condition).toBe("like_new"); // 2000 Certified Refurbished
    expect(refurb!.source_url).toBe("https://www.ebay.de/itm/555000111222");
    // THI-4994: EU marketplace shape — summary carries additionalImages but
    // NO primary `image`; harvest must not store `{}` (prod evidence:
    // 194 imageless ebay rows, 97% EBAY_FR/EBAY_ES/EBAY_DE, 2026-12-21).
    expect(refurb!.images).toEqual([
      "https://i.ebayimg.com/images/g/thinkpad1/s-l1600.jpg",
      "https://i.ebayimg.com/images/g/thinkpad2/s-l1600.jpg",
    ]);
  });

  it("harvests images https-only from image + additionalImages, capped at 10 (THI-4994)", async () => {
    const impl: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/identity/v1/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: FIXTURE.access_token_fixture, expires_in: FIXTURE.expires_in_fixture }), { status: 200 });
      }
      if (url.includes("/item_summary/search")) {
        const rows = [
          {
            itemId: "v1|900000000001|0",
            title: "Mixed image sources row",
            price: { value: "10.00", currency: "EUR" },
            conditionId: "3000",
            itemWebUrl: "https://www.ebay.de/itm/900000000001",
            image: { "imageUrl": "https://i.ebayimg.com/images/g/primary/s-l500.jpg" },
            additionalImages: [
              { "imageUrl": "http://i.ebayimg.com/images/g/insecure/s-l1600.jpg" }, // non-https → skipped
              { "imageUrl": "https://i.ebayimg.com/images/g/addl1/s-l1600.jpg" },
              { "imageUrl": "not a url" }, // unparseable → skipped
              { "imageUrl": "https://i.ebayimg.com/images/g/addl2/s-l1600.jpg" },
            ],
          },
          {
            itemId: "v1|900000000002|0",
            title: "Additional images cap at 10",
            price: { value: "20.00", currency: "EUR" },
            conditionId: "3000",
            itemWebUrl: "https://www.ebay.de/itm/900000000002",
            additionalImages: Array.from({ length: 14 }, (_, i) => ({
              "imageUrl": `https://i.ebayimg.com/images/g/cap${i}/s-l1600.jpg`,
            })),
          },
        ];
        return new Response(JSON.stringify({ total: 2, itemSummaries: rows }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const page = await adapter({ fetchImpl: impl }).search(Q, 1);
    expect(page.listings.length).toBe(2);
    const [mixed, capped] = page.listings;
    expect(mixed!.images).toEqual([
      "https://i.ebayimg.com/images/g/primary/s-l500.jpg",
      "https://i.ebayimg.com/images/g/addl1/s-l1600.jpg",
      "https://i.ebayimg.com/images/g/addl2/s-l1600.jpg",
    ]);
    expect(capped!.images.length).toBe(10); // cap_per_query harvest bound
    expect(capped!.images[0]).toBe("https://i.ebayimg.com/images/g/cap0/s-l1600.jpg");
  });

  it("counts §7 drops: unmapped condition, malformed id, non-https URL", async () => {
    const { fetch } = fixtureFetch();
    const page = await adapter({ fetchImpl: fetch }).search(Q, 1);
    expect(page.dropped).toEqual({ unmapped_category: 0, unmapped_condition: 1, quality: 1, malformed: 1 });
  });

  it("searches within the registry query's categoryIds and paginates by offset", async () => {
    const { fetch, calls } = fixtureFetch({ searchTotal: 100 });
    const a = adapter({ fetchImpl: fetch });
    const p2 = await a.search(Q, 2);
    const url = calls.find((c) => c.url.includes("/item_summary/search"))!.url;
    expect(url).toContain("categoryIds=20349");
    expect(url).toContain("offset=100");
    expect(url).toContain("limit=100");
    expect(p2.hasMore).toBe(false); // total 100, offset 100 → done
  });
});

describe("ebay adapter — THI-4858 marketplace scoping + expanded queries", () => {
  it("sends the per-query marketplace header (EBAY_US explicit, EBAY_IT for EU, none without a marketplace)", async () => {
    // US query pins its marketplace explicitly (no dependence on the
    // EBAY_US default).
    const us = fixtureFetch();
    await adapter({ fetchImpl: us.fetch }).search({ q: "used game console", category: "139971", marketplace: "EBAY_US" }, 1);
    expect(searchHeaders(us.calls)["X-EBAY-C-MARKETPLACE-ID"]).toBe("EBAY_US");

    // EU query rides its own marketplace.
    const it_ = fixtureFetch();
    await adapter({ fetchImpl: it_.fetch }).search({ q: "iphone usato", category: "9355", marketplace: "EBAY_IT" }, 1);
    expect(searchHeaders(it_.calls)["X-EBAY-C-MARKETPLACE-ID"]).toBe("EBAY_IT");

    // A registry entry with no marketplace field stays header-less (legacy
    // behavior preserved; Browse defaults to EBAY_US).
    const legacy = fixtureFetch();
    await adapter({ fetchImpl: legacy.fetch }).search(Q, 1);
    expect(searchHeaders(legacy.calls)["X-EBAY-C-MARKETPLACE-ID"]).toBeUndefined();
  });

  it("carries the loader-validated Browse filter for PT-via-EBAY_ES and sends the marketplace header with it", async () => {
    const { fetch, calls } = fixtureFetch();
    const pt = { q: "iphone usado", category: "9355", marketplace: "EBAY_ES", filter: "itemLocationCountry:PT" };
    const page = await adapter({ fetchImpl: fetch }).search(pt, 1);
    const url = new URL(searchUrl(calls));
    expect(url.searchParams.get("filter")).toBe("itemLocationCountry:PT");
    expect(url.searchParams.get("categoryIds")).toBe("9355");
    expect(searchHeaders(calls)["X-EBAY-C-MARKETPLACE-ID"]).toBe("EBAY_ES");
    expect(page.listings.length).toBeGreaterThan(0);
  });

  it("maps the new product families end-to-end via the query's fallback category (games/accessories/cameras)", async () => {
    const a = adapter({ fetchImpl: fixtureFetch().fetch });

    const consoles = await a.search({ q: "used game console", category: "139971", marketplace: "EBAY_US" }, 1);
    expect(consoles.listings.map((l) => l.category)).toEqual(["games", "games"]);
    expect(consoles.listings[0]!.source_category).toBe("139971"); // summary carries no categoryId — query fallback is the honest provenance
    expect(consoles.listings[0]!.condition).toBe("good");
    expect(consoles.listings[0]!.location).toBe("US"); // real summary shape: postalCode + country, no city
    expect(consoles.listings[0]!.attributes).toEqual({ marketplace: "EBAY_US" });

    const watches = await a.search({ q: "used wristwatch", category: "14324", marketplace: "EBAY_US" }, 1);
    expect(watches.listings[0]!.category).toBe("accessories");
    expect(watches.listings[0]!.attributes).toEqual({ marketplace: "EBAY_US" });

    const drones = await a.search({ q: "used drone", category: "181016", marketplace: "EBAY_US" }, 1);
    expect(drones.listings[0]!.category).toBe("cameras");
  });

  it("maps EU marketplace rows verbatim: EUR currency, country-only location, marketplace provenance", async () => {
    const a = adapter({ fetchImpl: fixtureFetch().fetch });
    const eu = await a.search({ q: "iphone usato", category: "9355", marketplace: "EBAY_IT" }, 1);
    expect(eu.listings.length).toBe(2);
    const italy = eu.listings[0]!;
    expect(italy.currency).toBe("EUR"); // §7 verbatim — no FX
    expect(italy.category).toBe("phones"); // shared 9355 → phones
    expect(italy.location).toBe("IT"); // countryCode absent → country field fallback
    expect(italy.attributes).toEqual({ marketplace: "EBAY_IT" });
    expect(italy.source_url).toBe("https://www.ebay.it/itm/290000000001");
    // PT row (same shared category id, PT-located under the EBAY_ES filter).
    const pt = eu.listings[1]!;
    expect(pt.location).toBe("PT");
    expect(pt.attributes).toEqual({ marketplace: "EBAY_IT" });

    const headphones = await a.search({ q: "kopfhörer gebraucht", category: "112529", marketplace: "EBAY_DE" }, 1);
    expect(headphones.listings[0]!.category).toBe("electronics");
    expect(headphones.listings[0]!.location).toBe("DE");
    expect(headphones.listings[0]!.attributes).toEqual({ marketplace: "EBAY_DE" });
  });

  it("fetchOne probes carry NO marketplace header (item ids are global; default marketplace resolves EU items — verified live THI-4858)", async () => {
    const { fetch, calls } = fixtureFetch();
    const a = adapter({ fetchImpl: fetch });
    await a.search({ q: "iphone usato", category: "9355", marketplace: "EBAY_IT" }, 1);
    await a.fetchOne("290000000001");
    const probe = calls.find((c) => c.url.includes("/buy/browse/v1/item/"))!;
    expect((probe.init.headers as Record<string, string>)["X-EBAY-C-MARKETPLACE-ID"]).toBeUndefined();
  });
});

/** Offline fetch for probes: a working token endpoint plus one canned
 *  response per item endpoint (status + body). */
function probeFetch(routes: {
  legacy: { status: number; body?: unknown };
  group?: { status: number; body?: unknown };
}): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    let route: { status: number; body?: unknown } = { status: 500 };
    if (url.includes("/identity/v1/oauth2/token")) {
      route = { status: 200, body: { access_token: FIXTURE.access_token_fixture, expires_in: FIXTURE.expires_in_fixture } };
    } else if (url.includes("/item/get_item_by_legacy_id")) {
      route = routes.legacy;
    } else if (url.includes("/item/get_items_by_item_group") && routes.group !== undefined) {
      route = routes.group;
    }
    return new Response(JSON.stringify(route.body ?? {}), { status: route.status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

const availability = (...statuses: string[]) => ({
  estimatedAvailabilities: statuses.map((s) => ({ estimatedAvailabilityStatus: s })),
});

describe("ebay adapter — fetchOne revalidation probe", () => {
  it("probes by legacy id (external_id is the bare number, which /item/{id} rejects with 404)", async () => {
    const { fetch, calls } = probeFetch({ legacy: { status: 200, body: availability("IN_STOCK") } });
    expect(await adapter({ fetchImpl: fetch }).fetchOne("123456789012")).toEqual({ status: "active" });
    const probe = calls.find((c) => c.url.includes("/buy/browse/v1/item/"))!;
    expect(probe.url).toBe("https://api.ebay.com/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=123456789012");
  });

  it("plain listing: OUT_OF_STOCK → removed; no availability data → active (never guess sold)", async () => {
    const sold = probeFetch({ legacy: { status: 200, body: availability("OUT_OF_STOCK") } });
    expect(await adapter({ fetchImpl: sold.fetch }).fetchOne("123456789012")).toEqual({ status: "removed" });
    const unknown = probeFetch({ legacy: { status: 200, body: {} } });
    expect(await adapter({ fetchImpl: unknown.fetch }).fetchOne("123456789012")).toEqual({ status: "active" });
  });

  it("404/410 from the item endpoint → removed", async () => {
    for (const status of [404, 410]) {
      const { fetch } = probeFetch({ legacy: { status } });
      expect(await adapter({ fetchImpl: fetch }).fetchOne("123456789012")).toEqual({ status: "removed" });
    }
  });

  it("multi-variation listing: legacy 400 → item group; active while any variation is in stock", async () => {
    const live = probeFetch({
      legacy: { status: 400 },
      group: { status: 200, body: { items: [availability("OUT_OF_STOCK"), availability("IN_STOCK")] } },
    });
    expect(await adapter({ fetchImpl: live.fetch }).fetchOne("287456637992")).toEqual({ status: "active" });
    expect(live.calls.some((c) => c.url.endsWith("/item/get_items_by_item_group?item_group_id=287456637992"))).toBe(true);

    const soldOut = probeFetch({
      legacy: { status: 400 },
      group: { status: 200, body: { items: [availability("OUT_OF_STOCK"), availability("OUT_OF_STOCK")] } },
    });
    expect(await adapter({ fetchImpl: soldOut.fetch }).fetchOne("287456637992")).toEqual({ status: "removed" });

    const gone = probeFetch({ legacy: { status: 400 }, group: { status: 404 } });
    expect(await adapter({ fetchImpl: gone.fetch }).fetchOne("287456637992")).toEqual({ status: "removed" });
  });

  it("apiCalls counts Browse requests (rejected ones too), never the token request", async () => {
    const a = adapter({ fetchImpl: probeFetch({ legacy: { status: 400 }, group: { status: 200, body: { items: [availability("IN_STOCK")] } } }).fetch });
    expect(a.apiCalls!()).toBe(0);
    await a.fetchOne("287456637992"); // legacy 400 + group fallback = 2 quota calls
    expect(a.apiCalls!()).toBe(2);
    const limited = adapter({ fetchImpl: probeFetch({ legacy: { status: 429 } }).fetch });
    await expect(limited.fetchOne("123456789012")).rejects.toBeInstanceOf(AdapterHttpError);
    expect(limited.apiCalls!()).toBe(1);
  });

  it("an empty item group is a shape error, not a removal", async () => {
    const { fetch } = probeFetch({ legacy: { status: 400 }, group: { status: 200, body: { items: [] } } });
    const err = await adapter({ fetchImpl: fetch }).fetchOne("287456637992").catch((e) => e);
    expect(err).toBeInstanceOf(AdapterHttpError);
    expect((err as AdapterHttpError).kind).toBe("bad_shape");
  });

  it("a token-endpoint 404/410 never marks the listing removed", async () => {
    const impl: typeof fetch = (async () => new Response("{}", { status: 410 })) as typeof fetch;
    const err = await adapter({ fetchImpl: impl }).fetchOne("123456789012").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toEqual({ status: "removed" });
  });

  it("5xx → status-only error (body never echoed)", async () => {
    const impl500: typeof fetch = (async (input: RequestInfo | URL) =>
      String(input).includes("/oauth2/token")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 7200 }), { status: 200 })
        : new Response('{"secret":"x"}', { status: 500 })) as typeof fetch;
    const err = await adapter({ fetchImpl: impl500 }).fetchOne("123456789012").catch((e) => e);
    expect(err).toBeInstanceOf(AdapterHttpError);
    expect((err as AdapterHttpError).status).toBe(500);
    expect((err as AdapterHttpError).message).not.toContain("secret");
  });
});

describe("ebay adapter — fetchImages (THI-4994 image backfill)", () => {
  /** Offline fetch with per-endpoint responses routed by URL substring. */
  function imagesFetch(
    routes: Record<string, { status: number; body: unknown }>,
  ): { fetch: typeof fetch; calls: Call[] } {
    const calls: Call[] = [];
    const impl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.includes("/identity/v1/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: FIXTURE.access_token_fixture, expires_in: FIXTURE.expires_in_fixture }), {
          status: 200,
        });
      }
      const hit = Object.entries(routes).find(([needle]) => url.includes(needle));
      if (hit === undefined) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify(hit[1].body), { status: hit[1].status });
    }) as typeof fetch;
    return { fetch: impl, calls };
  }

  it("harvests primary + additionalImages from the full item (https-only, cap 10)", async () => {
    const { fetch, calls } = imagesFetch({
      "get_item_by_legacy_id": {
        status: 200,
        body: {
          itemId: "v1|123456789011|0",
          image: { imageUrl: "https://i.ebayimg.com/images/g/primary/s-l1600.jpg" },
          additionalImages: [
            { imageUrl: "https://i.ebayimg.com/images/g/add1/s-l1600.jpg" },
            { imageUrl: "http://i.ebayimg.com/images/g/insecure/s-l1600.jpg" }, // dropped: not https
          ],
        },
      },
    });
    const a = adapter({ fetchImpl: fetch });
    expect(await a.fetchImages!("123456789011")).toEqual([
      "https://i.ebayimg.com/images/g/primary/s-l1600.jpg",
      "https://i.ebayimg.com/images/g/add1/s-l1600.jpg",
    ]);
    expect(calls.find((c) => c.url.includes("get_item_by_legacy_id"))?.url).toContain("legacy_item_id=123456789011");
  });

  it("EU gap shape: primary image absent, only additionalImages present → still returns them", async () => {
    const { fetch } = imagesFetch({
      "get_item_by_legacy_id": {
        status: 200,
        body: { itemId: "v1|123456789012|0", additionalImages: [{ imageUrl: "https://i.ebayimg.com/images/g/only/s-l1600.jpg" }] },
      },
    });
    expect(await adapter({ fetchImpl: fetch }).fetchImages!("123456789012")).toEqual([
      "https://i.ebayimg.com/images/g/only/s-l1600.jpg",
    ]);
  });

  it("404/410 → null (gone — caller skips; normal probe/TTL sweep retires)", async () => {
    const gone = imagesFetch({ "get_item_by_legacy_id": { status: 404, body: { error: "gone" } } });
    expect(await adapter({ fetchImpl: gone.fetch }).fetchImages!("123456789013")).toBeNull();
    const ended = imagesFetch({ "get_item_by_legacy_id": { status: 410, body: { error: "ended" } } });
    expect(await adapter({ fetchImpl: ended.fetch }).fetchImages!("123456789013")).toBeNull();
  });

  it("item exists but carries no image fields → [] (honest no-source-images)", async () => {
    const { fetch } = imagesFetch({ "get_item_by_legacy_id": { status: 200, body: { itemId: "v1|123456789014|0", title: "no photos" } } });
    expect(await adapter({ fetchImpl: fetch }).fetchImages!("123456789014")).toEqual([]);
  });

  it("multi-variation 400 falls back to the item group and merges variations (capped at 10)", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ imageUrl: `https://i.ebayimg.com/images/g/v${i}/s-l1600.jpg` }));
    const { fetch } = imagesFetch({
      "get_item_by_legacy_id": { status: 400, body: { error: "multi-variation" } },
      "get_items_by_item_group": { status: 200, body: { items: [{ image: { imageUrl: "https://i.ebayimg.com/images/g/var0/s-l1600.jpg" }, additionalImages: many }] } },
    });
    const urls = await adapter({ fetchImpl: fetch }).fetchImages!("123456789015");
    expect(urls).toHaveLength(10);
    expect(urls![0]).toBe("https://i.ebayimg.com/images/g/var0/s-l1600.jpg");
  });
});
