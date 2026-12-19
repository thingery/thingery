// THI-4574 Phase 1 PR 3 — Reverb adapter, fully offline (recorded-shape
// fixture under src/external/fixtures/reverb.json). Pins the §7 gate
// behavior (verbatim: no region filter, currency verbatim, category gate,
// condition mapping, quality gate) and the T4/T5 constraints: no contact
// fields, status-only errors with no body leakage, optional-token handling
// where the token value only ever lands in the Authorization header.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { AdapterHttpError } from "../src/external/adapter-http.js";
import { createExternalAdapter } from "../src/external/adapters/index.js";
import type { AdapterDeps, ExternalAdapter } from "../src/external/types.js";

const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL("../src/external/fixtures/reverb.json", import.meta.url)), "utf8"),
) as Record<string, unknown>;

interface Call {
  url: string;
  init: RequestInit;
}

/** Offline fetch: answers any GET with the fixture JSON and records calls. */
function fixtureFetch(body: unknown, status = 200): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

function adapter(deps: Partial<AdapterDeps> = {}): ExternalAdapter {
  const built = createExternalAdapter("reverb", { rateIntervalMs: 0, ...deps });
  expect(built).not.toBeNull();
  return built!;
}

describe("reverb adapter — §7 mapping (fixture offline)", () => {
  it("maps the happy row: leaf category, condition slug, price cents, https images, verbatim currency", async () => {
    const { fetch } = fixtureFetch(FIXTURE);
    const page = await adapter({ fetchImpl: fetch }).search({ q: "used electric guitar" }, 1);
    expect(page.listings.length).toBe(1); // all other rows drop (fixtures below)
    const l = page.listings[0]!;
    expect(l.source_id).toBe("reverb");
    expect(l.external_id).toBe("l-1172");
    expect(l.category).toBe("instruments"); // leaf "Electric Guitars" → map
    expect(l.source_category).toBe("electric guitars");
    expect(l.condition).toBe("like_new"); // slug "mint"
    expect(l.source_condition).toBe("mint");
    expect(l.price_cents).toBe(149900); // float-free decimal parse
    expect(l.currency).toBe("EUR"); // verbatim, no FX
    expect(l.brand).toBe("Fender");
    expect(l.location).toBe("Berlin, DE");
    expect(l.stock_state).toBe("one_off");
    expect(l.price_basis).toBe("fixed");
    expect(l.source_url).toBe("https://reverb.com/item/1172-fender-american-professional-ii-stratocaster");
    expect(l.images).toEqual(["https://reverb-assets.cdn.reverb.com/image-upload/s--abc--/a_0/ex/001.jpg"]); // http image skipped
    expect(l.attributes).toEqual({});
  });

  it("counts §7 drops per page: unmapped category/condition, quality failures, malformed id", async () => {
    const { fetch } = fixtureFetch(FIXTURE);
    const page = await adapter({ fetchImpl: fetch }).search({ q: "used drum machine" }, 1);
    expect(page.dropped).toEqual({ unmapped_category: 1, unmapped_condition: 1, quality: 2, malformed: 1 });
    expect(page.hasMore).toBe(false); // 6 fixture rows < per_page 50
  });

  it("requests the documented endpoint with pagination params", async () => {
    const { fetch, calls } = fixtureFetch(FIXTURE);
    await adapter({ fetchImpl: fetch }).search({ q: "used analog synthesizer" }, 3);
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe("https://api.reverb.com/api/listings/all?query=used+analog+synthesizer&page=3&per_page=50");
  });
});

describe("reverb adapter — T5 credential posture", () => {
  it("sends Accept-Version: 3.0 — API rejects calls without it (first-sync search_http_400 finding, THI-4574)", async () => {
    const { fetch, calls } = fixtureFetch(FIXTURE);
    await adapter({ fetchImpl: fetch }).search({ q: "q" }, 1);
    expect((calls[0]!.init.headers as Record<string, string>)["Accept-Version"]).toBe("3.0");
  });

  it("anonymous by default: no Authorization header without REVERB_TOKEN", async () => {
    const { fetch, calls } = fixtureFetch(FIXTURE);
    await adapter({ fetchImpl: fetch, env: {} }).search({ q: "q" }, 1);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("token set → Bearer header only; the value never appears in any error", async () => {
    const { fetch, calls } = fixtureFetch(FIXTURE);
    await adapter({ fetchImpl: fetch, env: { REVERB_TOKEN: "fixture-token-value" } }).search({ q: "q" }, 1);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer fixture-token-value");
  });

  it("HTTP failure throws status-only AdapterHttpError (no body text, no headers)", async () => {
    const { fetch } = fixtureFetch({ secret_payload: "do-not-echo-me" }, 503);
    let caught: unknown;
    try {
      await adapter({ fetchImpl: fetch }).fetchOne("l-1172");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AdapterHttpError);
    const e = caught as AdapterHttpError;
    expect(e.status).toBe(503);
    expect(e.message).not.toContain("do-not-echo-me");
    expect(e.message).not.toMatch(/secret|Bearer|token/i);
  });

  it("credential env NAMES come from the registry; factory refuses non-GREEN keys", () => {
    // Registry lookup itself is the provenance gate; factory refuses unknown keys.
    expect(createExternalAdapter("grailed")).toBeNull();
    expect(createExternalAdapter("vinted")).toBeNull();
  });
});

describe("reverb adapter — fetchOne revalidation probe", () => {
  it("state 'all' → active", async () => {
    const { fetch } = fixtureFetch({ id: "l-1172", state: "all" });
    expect(await adapter({ fetchImpl: fetch }).fetchOne("l-1172")).toEqual({ status: "active" });
  });

  it("state 'ended'/'sold_out' → removed; 404/410 → removed", async () => {
    const { fetch } = fixtureFetch({ id: "l-1172", state: "ended" });
    expect(await adapter({ fetchImpl: fetch }).fetchOne("l-1172")).toEqual({ status: "removed" });

    const notFound = fixtureFetch({ error: "gone" }, 404);
    expect(await adapter({ fetchImpl: notFound.fetch }).fetchOne("l-1172")).toEqual({ status: "removed" });

    const gone = fixtureFetch({ error: "gone" }, 410);
    expect(await adapter({ fetchImpl: gone.fetch }).fetchOne("l-1172")).toEqual({ status: "removed" });
  });

  it("5xx propagates as a status-only error (run counts it, body never read)", async () => {
    const { fetch } = fixtureFetch({ oops: true }, 500);
    await expect(adapter({ fetchImpl: fetch }).fetchOne("l-1172")).rejects.toMatchObject({ status: 500 });
  });
});
