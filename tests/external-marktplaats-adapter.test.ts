// THI-4574 Phase 1 PR 4 — Marktplaats adapter, fully offline (recorded-shape
// HAL fixture). Pins: anonymous access (registry auth mode "none" — no
// credentials sent), integer-cent price parse (float-free), verbatim EUR,
// absent-condition default, query-category provenance fallback, HAL
// self-link URL validation and drop counting.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { AdapterHttpError } from "../src/external/adapter-http.js";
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

describe("marktplaats adapter — §7 mapping (fixture offline)", () => {
  it("maps rows: integer-cent prices, HAL self links, absent condition → default", async () => {
    const { fetch } = fixtureFetch();
    const page = await adapter({ fetchImpl: fetch }).search(Q, 1);
    expect(page.listings.length).toBe(3); // rows 1, 3 (query fallback), 5 (no category)
    expect(page.dropped).toEqual({ unmapped_category: 0, unmapped_condition: 0, quality: 1, malformed: 1 });

    const [ad, rescued, defaultCondition] = page.listings;
    expect(ad!.external_id).toBe("2043998877");
    expect(ad!.price_cents).toBe(45000); // integer cents, never float math
    expect(ad!.currency).toBe("EUR"); // verbatim
    expect(ad!.condition).toBe("like_new"); // "zo goed als nieuw"
    expect(ad!.source_category).toBe("telefonie"); // row-level category name
    expect(ad!.category).toBe("phones");
    expect(ad!.source_url).toBe("https://www.marktplaats.nl/a/telefoons/2043998877-iphone-13.html");
    expect(ad!.location).toBe("Utrecht, NL");
    expect(ad!.stock_state).toBe("one_off");
    expect(ad!.images).toEqual(["https://images.marktplaats.com/f1.jpg"]); // ftp image skipped
    expect(ad!.attributes).toEqual({});

    // Unmapped row category rescued by the query-category fallback (§7.3).
    expect(rescued!.category).toBe("phones");
    expect(rescued!.source_category).toBe("telefonie");

    // No category on the row at all → query fallback; absent condition → default.
    expect(defaultCondition!.condition).toBe("good");
    expect(defaultCondition!.source_condition).toBeUndefined();
    expect(defaultCondition!.source_category).toBe("telefonie");
  });

  it("anonymous tier sends no credentials (registry auth mode none)", async () => {
    const { fetch, calls } = fixtureFetch();
    await adapter({ fetchImpl: fetch }).search(Q, 1);
    expect(calls[0]!.url).toBe("https://api.marktplaats.nl/v1/advertisements?query=iphone+tweedehands&page=1&limit=25");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("hasMore honors HAL _links.next and page math", async () => {
    const { fetch } = fixtureFetch();
    expect((await adapter({ fetchImpl: fetch }).search(Q, 1)).hasMore).toBe(false); // 5 total < 25

    const paged = { ...FIXTURE, page: { number: 1, size: 25, totalPages: 3, totalElements: 55 } };
    expect((await adapter({ fetchImpl: fixtureFetch(paged).fetch }).search(Q, 1)).hasMore).toBe(true);
  });
});

describe("marktplaats adapter — fetchOne revalidation probe", () => {
  it("200 → active; 404/410 → removed; 5xx → status-only error", async () => {
    const { fetch } = fixtureFetch({ id: 2043998877, title: "x" });
    expect(await adapter({ fetchImpl: fetch }).fetchOne("2043998877")).toEqual({ status: "active" });

    const impl404: typeof fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
    expect(await adapter({ fetchImpl: impl404 }).fetchOne("2043998877")).toEqual({ status: "removed" });

    const impl500: typeof fetch = (async () => new Response('{"secret":"x"}', { status: 500 })) as typeof fetch;
    const err = await adapter({ fetchImpl: impl500 }).fetchOne("2043998877").catch((e) => e);
    expect(err).toBeInstanceOf(AdapterHttpError);
    expect((err as AdapterHttpError).message).not.toContain("secret");
  });
});
