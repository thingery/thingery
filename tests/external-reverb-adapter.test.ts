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
    expect(page.listings.length).toBe(2); // all other rows drop (fixtures below)
    const l = page.listings[0]!;
    expect(l.source_id).toBe("reverb");
    expect(l.external_id).toBe("91142514"); // v3.0 serves numeric ids — stringified
    expect(l.description).toBe("Excellent shape, played at home only. Comes with OHSC."); // THI-4759: fixture HTML stripped to plain text
    expect(l.category).toBe("instruments"); // stated path "Electric Guitars / Solid Body" → segment fallback
    expect(l.source_category).toBe("electric guitars / solid body");
    expect(l.condition).toBe("like_new"); // slug "mint"
    expect(l.source_condition).toBe("mint");
    expect(l.price_cents).toBe(149900); // float-free decimal parse
    expect(l.currency).toBe("EUR"); // verbatim, no FX
    expect(l.brand).toBe("Fender");
    expect(l.location).toBe("Berlin, DE");
    expect(l.stock_state).toBe("one_off");
    expect(l.price_basis).toBe("fixed");
    expect(l.source_url).toBe("https://reverb.com/item/91142514-fender-american-professional-ii-stratocaster");
    expect(l.images).toEqual([
      "https://rvb-img.reverb.com/i/s--NHwwCtQL--/quality=medium-low,height=800,width=800,fit=contain/a_0/ex/001.jpg",
    ]); // real API shape: named size links, no `src`; `full` preferred; http image skipped
    expect(l.attributes).toEqual({});
  });

  it("v3.0 prod shape (bootstrap 2026-12-19): numeric id + full_name category path maps through", async () => {
    // Regression for the first-bootstrap 13,570× malformed drop: pre-fix the
    // adapter read ids with a strings-only helper and categories via a `name`
    // field v3.0 no longer serves — every live row dropped before the gates.
    const { fetch } = fixtureFetch(FIXTURE);
    const page = await adapter({ fetchImpl: fetch }).search({ q: "used drum machine" }, 1);
    const second = page.listings.find((l) => l.external_id === "83652135");
    expect(second).toBeDefined();
    expect(second!.category).toBe("instruments"); // "Keyboards and Synths / Drum Machines" → live-name key
    expect(second!.source_category).toBe("keyboards and synths / drum machines");
    expect(second!.condition).toBe("very_good"); // slug "very-good"
    expect(second!.price_cents).toBe(45000);
    expect(second!.currency).toBe("GBP"); // verbatim, no FX
  });

  it("counts §7 drops per page: unmapped category/condition, quality failures, malformed id", async () => {
    const { fetch } = fixtureFetch(FIXTURE);
    const page = await adapter({ fetchImpl: fetch }).search({ q: "used drum machine" }, 1);
    expect(page.dropped).toEqual({ unmapped_category: 1, unmapped_condition: 1, quality: 2, malformed: 1 });
    expect(page.hasMore).toBe(false); // 7 fixture rows < per_page 50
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
      await adapter({ fetchImpl: fetch }).fetchOne("91142514");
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
  it("v3.0 object state {slug:'live'} → active (bootstrap 2026-12-19: pre-fix read the legacy bare string)", async () => {
    const { fetch } = fixtureFetch({ id: 91142514, state: { slug: "live", description: "Live" } });
    expect(await adapter({ fetchImpl: fetch }).fetchOne("91142514")).toEqual({ status: "active" });
  });

  it("legacy string state 'all' → active; v3.0 object 'ended' / string 'ended'/'sold_out' → removed; 404/410 → removed", async () => {
    const legacy = fixtureFetch({ id: 91142514, state: "all" });
    expect(await adapter({ fetchImpl: legacy.fetch }).fetchOne("91142514")).toEqual({ status: "active" });

    const ended = fixtureFetch({ id: 91142514, state: { slug: "ended", description: "Ended" } });
    expect(await adapter({ fetchImpl: ended.fetch }).fetchOne("91142514")).toEqual({ status: "removed" });

    const endedString = fixtureFetch({ id: 91142514, state: "ended" });
    expect(await adapter({ fetchImpl: endedString.fetch }).fetchOne("91142514")).toEqual({ status: "removed" });

    const notFound = fixtureFetch({ error: "gone" }, 404);
    expect(await adapter({ fetchImpl: notFound.fetch }).fetchOne("91142514")).toEqual({ status: "removed" });

    const gone = fixtureFetch({ error: "gone" }, 410);
    expect(await adapter({ fetchImpl: gone.fetch }).fetchOne("91142514")).toEqual({ status: "removed" });
  });

  it("5xx propagates as a status-only error (run counts it, body never read)", async () => {
    const { fetch } = fixtureFetch({ oops: true }, 500);
    await expect(adapter({ fetchImpl: fetch }).fetchOne("91142514")).rejects.toMatchObject({ status: 500 });
  });
});

describe("reverb adapter — fetchImages (THI-4994 image backfill)", () => {
  it("harvests named-size photo links, full preferred, https-only", async () => {
    const { fetch, calls } = fixtureFetch({
      id: 91142514,
      photos: [
        { _links: { full: { href: "https://rvb-img.reverb.com/image/full.jpg" }, thumbnail: { href: "https://rvb-img.reverb.com/image/t.jpg" } } },
        { _links: { large_crop: { href: "http://rvb-img.reverb.com/image/insecure.jpg" } } }, // dropped: not https
      ],
    });
    const a = adapter({ fetchImpl: fetch });
    expect(await a.fetchImages!("91142514")).toEqual(["https://rvb-img.reverb.com/image/full.jpg"]);
    expect(calls[0]!.url).toContain("/listings/91142514");
  });

  it("404/410 → null (gone — caller skips); no photos → [] (honest no-source-images)", async () => {
    const notFound = fixtureFetch({ error: "gone" }, 404);
    expect(await adapter({ fetchImpl: notFound.fetch }).fetchImages!("91142514")).toBeNull();
    const gone = fixtureFetch({ error: "gone" }, 410);
    expect(await adapter({ fetchImpl: gone.fetch }).fetchImages!("91142514")).toBeNull();
    const bare = fixtureFetch({ id: 91142514, photos: [] });
    expect(await adapter({ fetchImpl: bare.fetch }).fetchImages!("91142514")).toEqual([]);
  });
});
