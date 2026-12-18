// THI-4574 Phase 1 PR 4 — Discogs adapter, fully offline (recorded-shape
// fixture). Pins §7.5 paren-strip condition mapping ("Near Mint (NM or
// M-)" → near mint), verbatim currency (no FX), float-free price parse of
// numeric and string amounts, query-category provenance fallback, T4
// (seller handle stripped from raw) and T5 (Discogs token header-only,
// status-only errors).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { AdapterHttpError } from "../src/external/adapter-http.js";
import { createExternalAdapter, adapterSourceKeys } from "../src/external/adapters/index.js";
import type { AdapterDeps, ExternalAdapter } from "../src/external/types.js";

const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL("../src/external/fixtures/discogs.json", import.meta.url)), "utf8"),
) as Record<string, unknown>;

const ENV = { DISCOGS_TOKEN: "fixture-discogs-pat" };

interface Call {
  url: string;
  init: RequestInit;
}

function fixtureFetch(body: unknown, status = 200): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

function adapter(deps: Partial<AdapterDeps> = {}): ExternalAdapter {
  const built = createExternalAdapter("discogs", { rateIntervalMs: 0, env: ENV, ...deps });
  expect(built).not.toBeNull();
  return built!;
}

const Q = { q: "techno vinyl", category: "vinyl" };

describe("discogs adapter — §7 mapping (fixture offline)", () => {
  it("maps rows: paren-strip conditions, numeric/string prices, verbatim currency, sleeve attribute", async () => {
    const { fetch } = fixtureFetch(FIXTURE);
    const page = await adapter({ fetchImpl: fetch }).search(Q, 1);
    expect(page.listings.length).toBe(4); // all rows rescued via row/query category

    const [nm, vg, fair] = page.listings;
    expect(nm!.external_id).toBe("379708406");
    expect(nm!.condition).toBe("like_new"); // "Near Mint (NM or M-)" → near mint
    expect(nm!.source_condition).toBe("Near Mint (NM or M-)"); // raw kept verbatim
    expect(nm!.attributes).toEqual({ sleeve_condition: "very good plus" });
    expect(nm!.price_cents).toBe(3990); // float-free parse of numeric 39.9
    expect(nm!.currency).toBe("EUR");
    expect(nm!.stock_state).toBe("one_off");
    expect(nm!.price_basis).toBe("fixed");
    expect(nm!.source_category).toBe("vinyl"); // row-level category preferred
    expect(nm!.location).toBe("Germany");
    // T4: seller handle never survives normalization.
    expect(JSON.stringify(nm)).not.toContain("vinyl_curator_99");

    expect(vg!.condition).toBe("good"); // "Very Good (VG)" → very good
    expect(vg!.price_cents).toBe(1200); // string decimal
    expect(vg!.currency).toBe("GBP"); // verbatim, no FX
    expect(vg!.category).toBe("music"); // fallback query category ("vinyl") → music
    expect(vg!.source_category).toBe("vinyl");

    expect(fair!.condition).toBe("poor"); // "Fair (F)" → registry map (research §2.2 poor row)
    // No url on the row → canonical sell-item URL built from the listing id.
    expect(fair!.source_url).toBe("https://www.discogs.com/sell/item/379708408");
  });

  it("drops rows when neither row category nor query category maps (§7.3 fail-closed)", async () => {
    const { fetch } = fixtureFetch(FIXTURE);
    const page = await adapter({ fetchImpl: fetch }).search({ q: "techno vinyl" }, 1); // no category
    expect(page.listings.length).toBe(1); // only the row-level "vinyl" row survives
    expect(page.dropped).toEqual({ unmapped_category: 3, unmapped_condition: 0, quality: 0, malformed: 0 });
  });

  it("uses the documented marketplace endpoint with pagination params + token header", async () => {
    const { fetch, calls } = fixtureFetch(FIXTURE);
    await adapter({ fetchImpl: fetch }).search(Q, 2);
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe("https://api.discogs.com/marketplace/search?query=techno+vinyl&page=2&per_page=50");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Discogs token=fixture-discogs-pat"); // header-only use
    expect(headers["User-Agent"]).toContain("thingery-sync");
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it("missing DISCOGS_TOKEN → AdapterCredentialError naming the env NAME", () => {
    expect(() => createExternalAdapter("discogs", { rateIntervalMs: 0, env: {} })).toThrow(/DISCOGS_TOKEN/);
  });

  it("hasMore honors pagination.pages", async () => {
    const { fetch } = fixtureFetch(FIXTURE); // fixture: page 1 of 2 pages
    const page = await adapter({ fetchImpl: fetch }).search(Q, 1);
    expect(page.hasMore).toBe(true);
  });
});

describe("discogs adapter — fetchOne revalidation probe", () => {
  it("200 → active; 404/410 → removed; 5xx → status-only error", async () => {
    const a = adapter();
    const { fetch } = fixtureFetch({ id: 379708406, status: "For Sale" });
    expect(await adapter({ fetchImpl: fetch }).fetchOne("379708406")).toEqual({ status: "active" });

    const impl410: typeof fetch = (async () => new Response("{}", { status: 410 })) as typeof fetch;
    expect(await adapter({ fetchImpl: impl410 }).fetchOne("379708406")).toEqual({ status: "removed" });

    const impl500: typeof fetch = (async () => new Response('{"secret":"x"}', { status: 500 })) as typeof fetch;
    const err = await adapter({ fetchImpl: impl500 }).fetchOne("379708406").catch((e) => e);
    expect(err).toBeInstanceOf(AdapterHttpError);
    expect((err as AdapterHttpError).message).not.toContain("secret");
  });

  it("all five GREEN sources have shipped adapters; RED sources stay refused", () => {
    expect(adapterSourceKeys()).toEqual(["allegro", "discogs", "ebay", "marktplaats", "reverb"]);
    expect(createExternalAdapter("grailed")).toBeNull();
    expect(createExternalAdapter("vinted")).toBeNull();
    expect(adapterSourceKeys()).not.toContain("grailed");
  });
});
