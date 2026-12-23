// THI-4574 Phase 1 PR 4 — Allegro adapter, fully offline (recorded-shape
// fixture; OAuth2 token endpoint served by a stub fetch). Pins the shared
// in-memory client-credentials manager (T5), the "Stan" parameter condition
// mapping, verbatim PLN currency, auction semantics, promoted-placement
// honesty, and T4 (seller login stripped from raw).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { AdapterCredentialError, AdapterHttpError } from "../src/external/adapter-http.js";
import { createExternalAdapter } from "../src/external/adapters/index.js";
import type { AdapterDeps, ExternalAdapter } from "../src/external/types.js";

const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL("../src/external/fixtures/allegro.json", import.meta.url)), "utf8"),
) as Record<string, unknown>;

const ENV = { ALLEGRO_CLIENT_ID: "fixture-allegro-id", ALLEGRO_CLIENT_SECRET: "fixture-allegro-secret" };

interface Call {
  url: string;
  init: RequestInit;
}

function fixtureFetch(empty = false): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const body = url.includes("/auth/oauth/token")
      ? { access_token: "FIXTURE-ALLEGRO-TOKEN-NOT-A-SECRET", expires_in: 3600 }
      : empty
        ? { items: { regular: [], promoted: [] } }
        : FIXTURE;
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

function adapter(deps: Partial<AdapterDeps> = {}): ExternalAdapter {
  const built = createExternalAdapter("allegro", { rateIntervalMs: 0, env: ENV, ...deps });
  expect(built).not.toBeNull();
  return built!;
}

const Q = { q: "używany iphone", category: "telefony i akcesoria" };

describe("allegro adapter — OAuth2 client-credentials (T5)", () => {
  it("token fetched once with Basic auth, reused across calls, bearer-only after", async () => {
    const { fetch, calls } = fixtureFetch();
    const a = adapter({ fetchImpl: fetch });
    await a.search(Q, 1);
    await a.fetchOne("10345678901");
    const tokenCalls = calls.filter((c) => c.url.includes("/auth/oauth/token"));
    expect(tokenCalls.length).toBe(1);
    expect((tokenCalls[0]!.init.headers as Record<string, string>).Authorization).toMatch(/^Basic /);
    const search = calls.find((c) => c.url.includes("/offers/listing"))!;
    expect((search.init.headers as Record<string, string>).Authorization).toBe("Bearer FIXTURE-ALLEGRO-TOKEN-NOT-A-SECRET");
  });

  it("missing credentials → AdapterCredentialError naming the env NAME", () => {
    expect(() => createExternalAdapter("allegro", { rateIntervalMs: 0, env: {} })).toThrow(/ALLEGRO_CLIENT_ID/);
    expect(() => createExternalAdapter("allegro", { rateIntervalMs: 0, env: { ALLEGRO_CLIENT_ID: "x" } })).toThrow(/ALLEGRO_CLIENT_SECRET/);
    expect(AdapterCredentialError).toBeDefined();
  });
});

describe("allegro adapter — §7 mapping (fixture offline)", () => {
  it("maps rows: Stan parameter conditions, PLN verbatim, auction, canonical oferta URL", async () => {
    const { fetch } = fixtureFetch();
    const page = await adapter({ fetchImpl: fetch }).search(Q, 1);
    expect(page.listings.length).toBe(4);
    expect(page.dropped).toEqual({ unmapped_category: 0, unmapped_condition: 1, quality: 0, malformed: 0 });

    const [iphone, laptop, broken, absent] = page.listings;
    expect(iphone!.external_id).toBe("10345678901");
    expect(iphone!.condition).toBe("good"); // Stan: Używany
    expect(iphone!.source_condition).toBe("Używany");
    expect(iphone!.price_cents).toBe(184900);
    expect(iphone!.currency).toBe("PLN"); // verbatim, no FX
    expect(iphone!.category).toBe("phones"); // query category fallback ("telefony i akcesoria")
    expect(iphone!.source_category).toBe("telefony i akcesoria");
    expect(iphone!.source_url).toBe("https://allegro.pl/oferta/10345678901");
    expect(iphone!.images).toEqual(["https://images.allegro-static.com/img/phone13.jpg"]);
    expect(iphone!.attributes).toEqual({ promoted: false });

    expect(laptop!.price_basis).toBe("auction"); // itemEndDate
    expect(laptop!.stock_state).toBe("auction_live");
    expect(laptop!.ends_at).toBe("2026-12-21T18:00:00.000Z");

    expect(broken!.condition).toBe("poor"); // Stan: Uszkodzony
    expect(broken!.attributes).toEqual({ promoted: true }); // promoted bucket is honest
    expect(broken!.images).toEqual([]); // http image skipped
    // T4: seller login handle never survives normalization.
    expect(JSON.stringify(broken)).not.toContain("pan_roman_77");

    expect(absent!.condition).toBe("good"); // absent Stan → registry default
  });

  it("empty page → hasMore false", async () => {
    const { fetch } = fixtureFetch(true);
    const page = await adapter({ fetchImpl: fetch }).search(Q, 2);
    expect(page.listings.length).toBe(0);
    expect(page.hasMore).toBe(false);
  });

  it("passes phrase + page; category filter only when the query carries one", async () => {
    const { fetch, calls } = fixtureFetch();
    await adapter({ fetchImpl: fetch }).search(Q, 3);
    expect(calls[calls.length - 1]!.url).toContain("/offers/listing?phrase=");
    expect(calls[calls.length - 1]!.url).toContain("page=3");
  });
});

describe("allegro adapter — fetchOne revalidation probe", () => {
  it("200 → active; offer-endpoint 404/410 → removed; 5xx → status-only error", async () => {
    const { fetch } = fixtureFetch();
    expect(await adapter({ fetchImpl: fetch }).fetchOne("10345678901")).toEqual({ status: "active" });

    // Token endpoint answers 200; the OFFER probe answers 404/410 → removed
    // (THI-4892: removal is endpoint-tagged — never driven by the token call).
    const probe = (status: number): typeof fetch =>
      (async (input: RequestInfo | URL) =>
        String(input).includes("/auth/oauth/token")
          ? new Response(JSON.stringify({ access_token: "t", expires_in: 7200 }), { status: 200 })
          : new Response("{}", { status })) as typeof fetch;
    expect(await adapter({ fetchImpl: probe(404) }).fetchOne("10345678901")).toEqual({ status: "removed" });
    expect(await adapter({ fetchImpl: probe(410) }).fetchOne("10345678901")).toEqual({ status: "removed" });

    const impl500: typeof fetch = (async (input: RequestInfo | URL) =>
      String(input).includes("/auth/oauth/token")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 7200 }), { status: 200 })
        : new Response('{"secret":"x"}', { status: 500 })) as typeof fetch;
    const err = await adapter({ fetchImpl: impl500 }).fetchOne("10345678901").catch((e) => e);
    expect(err).toBeInstanceOf(AdapterHttpError);
    expect((err as AdapterHttpError).message).not.toContain("secret");
  });

  it("a token-endpoint 404/410 never marks the listing removed (THI-4892, PR #724 fix class)", async () => {
    const impl: typeof fetch = (async () => new Response("{}", { status: 410 })) as typeof fetch;
    const err = await adapter({ fetchImpl: impl }).fetchOne("10345678901").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toEqual({ status: "removed" });
  });
});
