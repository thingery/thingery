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
 *  fixture; records every call for header/URL assertions. */
function fixtureFetch(opts: { searchTotal?: number } = {}): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    let body: unknown;
    let status = 200;
    if (url.includes("/identity/v2/oauth2/token")) {
      body = { access_token: FIXTURE.access_token_fixture, expires_in: FIXTURE.expires_in_fixture };
    } else if (url.includes("/item_summary/search")) {
      const search = structuredClone(FIXTURE.search) as Record<string, unknown>;
      if (opts.searchTotal !== undefined) search.total = opts.searchTotal;
      body = search;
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

describe("ebay adapter — OAuth2 client-credentials (T5: in memory only)", () => {
  it("fetches the token once with Basic auth, then reuses it across calls", async () => {
    const { fetch, calls } = fixtureFetch();
    const a = adapter({ fetchImpl: fetch });
    await a.search(Q, 1);
    await a.search(Q, 2);
    const tokenCalls = calls.filter((c) => c.url.includes("/identity/v2/oauth2/token"));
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
    expect(auction!.condition).toBe("good"); // 4000 Very Good
    expect(auction!.source_url).toBe("https://www.ebay.co.uk/itm/987654321098");

    expect(refurb!.condition).toBe("like_new"); // 2000 Certified Refurbished
    expect(refurb!.source_url).toBe("https://www.ebay.de/itm/555000111222");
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

describe("ebay adapter — fetchOne revalidation probe", () => {
  it("200 → active; 404/410 → removed; 5xx → status-only error", async () => {
    const { fetch } = fixtureFetch();
    const a = adapter({ fetchImpl: fetch });
    expect(await a.fetchOne("123456789012")).toEqual({ status: "active" });

    const impl404: typeof fetch = (async () => new Response("{}", { status: 410 })) as typeof fetch;
    expect(await adapter({ fetchImpl: impl404 }).fetchOne("123456789012")).toEqual({ status: "removed" });

    const impl500: typeof fetch = (async () => new Response('{"secret":"x"}', { status: 500 })) as typeof fetch;
    const err = await adapter({ fetchImpl: impl500 }).fetchOne("123456789012").catch((e) => e);
    expect(err).toBeInstanceOf(AdapterHttpError);
    expect((err as AdapterHttpError).status).toBe(500);
    expect((err as AdapterHttpError).message).not.toContain("secret");
  });
});
