// THI-4574 Phase 1 PR 4 — Marktplaats adapter, fully offline (recorded-shape
// HAL fixture). THI-4685: discovery is GET /v1/search (embedded
// "mp:search-result", offset/limit paging, offset multiple of limit) and the
// tier is OAuth-gated upstream — the optional MARKTPLAATS_CLIENT_ID/SECRET
// pair fetches a client-credentials token (form-field credentials per the
// documented flow) and anon runs fail LOUD with 401, never silently empty.
// Pins: integer-cent priceModel.askingPrice parse (float-free), verbatim EUR
// (single-currency marketplace), absent-condition default, numeric
// categoryId → query-token provenance fallback (§7.3), canonical itemId URL
// on the registry host, §7.4 URL validation and drop counting, T4 seller
// stripping, T5 credential handling.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { AdapterCredentialError, AdapterHttpError } from "../src/external/adapter-http.js";
import { createExternalAdapter } from "../src/external/adapters/index.js";
import type { AdapterDeps, ExternalAdapter } from "../src/external/types.js";

const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL("../src/external/fixtures/marktplaats.json", import.meta.url)), "utf8"),
) as Record<string, unknown>;

interface Call {
  url: string;
  init: RequestInit;
}

function fixtureFetch(body: unknown = FIXTURE, status = 200): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

function adapter(deps: Partial<AdapterDeps> = {}): ExternalAdapter {
  const built = createExternalAdapter("marktplaats", { rateIntervalMs: 0, ...deps });
  expect(built).not.toBeNull();
  return built!;
}

const Q = { q: "iphone tweedehands", category: "telefonie" };

describe("marktplaats adapter — §7 mapping on /v1/search (fixture offline)", () => {
  it("maps mp:search-result rows: integer-cent prices, canonical itemId URL, absent condition → default", async () => {
    const { fetch } = fixtureFetch();
    const page = await adapter({ fetchImpl: fetch }).search(Q, 1);
    expect(page.listings.length).toBe(3); // rows 1, 3 (query fallback), 5 (no categoryId)
    expect(page.dropped).toEqual({ unmapped_category: 0, unmapped_condition: 0, quality: 1, malformed: 1 });

    const [ad, rescued, defaultCondition] = page.listings;
    expect(ad!.external_id).toBe("m2043998877");
    expect(ad!.price_cents).toBe(45000); // integer cents, never float math
    expect(ad!.currency).toBe("EUR"); // documented platform currency, verbatim (no FX)
    expect(ad!.condition).toBe("like_new"); // stated "zo goed als nieuw" through the §7.5 map
    expect(ad!.source_category).toBe("telefonie"); // query-token fallback (row categoryId is numeric)
    expect(ad!.category).toBe("phones");
    expect(ad!.source_url).toBe("https://www.marktplaats.nl/a/m2043998877.html"); // built canonical, registry host
    expect(ad!.location).toBeUndefined(); // /v1/search rows carry no location
    expect(ad!.stock_state).toBe("one_off");
    expect(ad!.images).toEqual([]); // API-only image relations — no public https URL
    expect(ad!.attributes).toEqual({});

    // Unmapped row categoryId rescued by the query-category fallback (§7.3).
    expect(rescued!.category).toBe("phones");
    expect(rescued!.source_category).toBe("telefonie");

    // No categoryId at all → query fallback; absent condition → registry default.
    expect(defaultCondition!.condition).toBe("good");
    expect(defaultCondition!.source_condition).toBeUndefined();
    expect(defaultCondition!.source_category).toBe("telefonie");

    // T4: the top-level seller object never reaches the stored raw snapshot.
    const raw = (await adapter({ fetchImpl: fixtureFetch().fetch }).search(Q, 1)).listings[0]!.raw;
    expect(raw.seller).toBeUndefined();
    expect(raw.itemId).toBe("m2043998877");
  });

  it("anonymous tier sends no credentials and queries /v1/search with offset/limit paging", async () => {
    const { fetch, calls } = fixtureFetch();
    const a = adapter({ fetchImpl: fetch });
    await a.search(Q, 1);
    expect(calls[0]!.url).toBe("https://api.marktplaats.nl/v1/search?query=iphone+tweedehands&offset=0&limit=25");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect((calls[0]!.init.headers as Record<string, string>).Accept).toBe("application/hal+json");

    // Page 2 → offset 25 (offset must be a multiple of limit upstream).
    calls.length = 0;
    await a.search(Q, 2);
    expect(calls[0]!.url).toBe("https://api.marktplaats.nl/v1/search?query=iphone+tweedehands&offset=25&limit=25");
  });

  it("anon run against the OAuth-gated endpoint fails LOUD (401), never silently empty", async () => {
    const impl401: typeof fetch = (async () => new Response('{"error":"unauthorized"}', { status: 401 })) as typeof fetch;
    const err = await adapter({ fetchImpl: impl401 }).search(Q, 1).catch((e) => e);
    expect(err).toBeInstanceOf(AdapterHttpError);
    expect((err as AdapterHttpError).status).toBe(401);
    expect((err as AdapterHttpError).endpoint).toBe("v1/search");
    expect((err as AdapterHttpError).message).not.toContain("unauthorized"); // status-only error contract (T5)
  });

  it("OAuth tier: form-field client-credentials token fetch, Bearer on search, token cached (T5)", async () => {
    const calls: Call[] = [];
    const impl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      if (String(input).includes("/accounts/oauth/token")) {
        return new Response(
          JSON.stringify({ access_token: "tok123", token_type: "bearer", expires_in: 3600, scope: "default" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(FIXTURE), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const a = adapter({ fetchImpl: impl, env: { MARKTPLAATS_CLIENT_ID: "cid", MARKTPLAATS_CLIENT_SECRET: "sekret" } });
    const page = await a.search(Q, 1);
    expect(page.listings.length).toBe(3);

    const tokenCall = calls.find((c) => c.url.includes("/accounts/oauth/token"))!;
    expect(tokenCall.url).toBe("https://auth.marktplaats.nl/accounts/oauth/token");
    const tokenHeaders = tokenCall.init.headers as Record<string, string>;
    expect(tokenHeaders.Authorization).toBeUndefined(); // form-field credentials, not Basic
    const tokenBody = String(tokenCall.init.body);
    expect(tokenBody).toContain("grant_type=client_credentials");
    expect(tokenBody).toContain("client_id=cid");
    expect(tokenBody).toContain("client_secret=sekret"); // value lives only in the token request (T5)

    const searchCall = calls.find((c) => c.url.includes("/v1/search"))!;
    expect((searchCall.init.headers as Record<string, string>).Authorization).toBe("Bearer tok123");

    await a.search(Q, 2);
    expect(calls.filter((c) => c.url.includes("/accounts/oauth/token")).length).toBe(1); // cached, refreshed ≥60s before expiry
  });

  it("half-configured credential pair fails closed naming the missing ENV NAME", () => {
    let message = "";
    try {
      adapter({ env: { MARKTPLAATS_CLIENT_ID: "cid" } });
    } catch (err) {
      expect(err).toBeInstanceOf(AdapterCredentialError);
      message = (err as Error).message;
    }
    expect(message).toContain("MARKTPLAATS_CLIENT_SECRET");
    expect(message).not.toContain("cid");
  });

  it("hasMore honors HAL _links.next, then totalCount page math, then full-page heuristic", async () => {
    expect((await adapter({ fetchImpl: fixtureFetch().fetch }).search(Q, 1)).hasMore).toBe(false); // 5 total < 25, no next

    const withNext = { ...FIXTURE, _links: { ...FIXTURE._links, next: { href: "/v1/search?query=iphone%20tweedehands&offset=25&limit=25" } } };
    expect((await adapter({ fetchImpl: fixtureFetch(withNext).fetch }).search(Q, 1)).hasMore).toBe(true);

    const moreTotal = { ...FIXTURE, totalCount: 55 };
    expect((await adapter({ fetchImpl: fixtureFetch(moreTotal).fetch }).search(Q, 1)).hasMore).toBe(true); // 25 < 55
  });
});

describe("marktplaats adapter — fetchOne revalidation probe", () => {
  it("200 → active; 404/410 → removed; 5xx → status-only error; Bearer sent when tokened", async () => {
    const { fetch, calls } = fixtureFetch({ id: "m2043998877", title: "x" });
    // Token endpoint stub shares the fixture fetch — service the oauth call first.
    const original = fetch;
    const impl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/accounts/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "tok123", expires_in: 3600 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return original(input, init);
    }) as typeof fetch;
    const tokened = adapter({ fetchImpl: impl, env: { MARKTPLAATS_CLIENT_ID: "cid", MARKTPLAATS_CLIENT_SECRET: "sekret" } });
    expect(await tokened.fetchOne("m2043998877")).toEqual({ status: "active" });
    expect(calls.some((c) => c.url.includes("/v1/advertisements/m2043998877"))).toBe(true);
    expect(calls.find((c) => c.url.includes("/v1/advertisements/"))!.init.headers as Record<string, string>).toMatchObject({ Authorization: "Bearer tok123" });

    const impl404: typeof fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
    // Anonymous tier: tokens is null, so the 404 can only come from the
    // advertisement probe itself → removed stays correct.
    expect(await adapter({ fetchImpl: impl404 }).fetchOne("m2043998877")).toEqual({ status: "removed" });
    const impl410: typeof fetch = (async () => new Response("{}", { status: 410 })) as typeof fetch;
    expect(await adapter({ fetchImpl: impl410 }).fetchOne("m2043998877")).toEqual({ status: "removed" });

    const impl500: typeof fetch = (async () => new Response('{"secret":"x"}', { status: 500 })) as typeof fetch;
    const err = await adapter({ fetchImpl: impl500 }).fetchOne("m2043998877").catch((e) => e);
    expect(err).toBeInstanceOf(AdapterHttpError);
    expect((err as AdapterHttpError).message).not.toContain("secret");
  });

  it("a token-endpoint 404/410 never marks the listing removed (THI-4892, PR #724 fix class)", async () => {
    const impl: typeof fetch = (async () => new Response("{}", { status: 410 })) as typeof fetch;
    const err = await adapter({ fetchImpl: impl, env: { MARKTPLAATS_CLIENT_ID: "cid", MARKTPLAATS_CLIENT_SECRET: "sekret" } })
      .fetchOne("m2043998877")
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toEqual({ status: "removed" });
  });
});
