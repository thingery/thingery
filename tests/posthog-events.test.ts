// THI-4905 (opt-in PostHog server-side product events): pure-unit tests over
// src/posthog-events.ts, exercising the three acceptance criteria from the
// spec plus the THI-4902 fixed property contract:
//   1. env gate off (POSTHOG_API_KEY unset/empty) → zero third-party network
//      calls, trackers are silent no-ops;
//   2. event shape carries ONLY the contract properties — no email, IP,
//      titles, query text, or free text; distinct_id is the seller UUID;
//   3. capture failure (fetch throwing/rejecting) never throws out of a
//      track* call — fire-and-forget, same verdict pattern as
//      tests/tracking.test.ts bounded-latency cases.
// Network is intercepted via a stubbed global fetch (posthog-node falls back
// to the global when no `fetch` option is given), so no test touches a real
// PostHog endpoint.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureServerException,
  POSTHOG_DEFAULT_HOST,
  posthogEnabled,
  posthogPersonProfilesForTests,
  resetPosthogClientForTests,
  shutdownPosthog,
  trackListingCreated,
  trackOrderCreated,
  trackOrderPaid,
  trackUserSignedUp,
} from "../src/posthog-events.js";

const SELLER_ID = "11111111-2222-4333-8444-555555555555";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Contract property sets per event (THI-4902 — the Telegram alert template
 *  consumes exactly these keys). Anything else non-$ in `properties` is a
 *  privacy-contract violation. */
const CONTRACT_PROPERTIES: Record<string, string[]> = {
  user_signed_up: ["method"],
  listing_created: ["category", "source", "visible"],
  order_created: ["payment_mode", "price_cents"],
  order_paid: ["payment_mode", "price_cents"],
  // Context keys (route/status/job) are optional; commit is always present.
  $exception: ["commit"],
};

/** Keys a privacy audit treats as forbidden anywhere in a captured payload. */
const FORBIDDEN_PROPERTY_KEYS = [
  "email",
  "ip",
  "ip_address",
  "$ip",
  "title",
  "item_title",
  "description",
  "query",
  "display_name",
  "api_key",
  "session",
];

type CapturedInit = { method?: string; body?: string };

let fetchMock: ReturnType<typeof vi.fn>;

/** Parse every captured POST body into its batch events. Non-batch requests
 *  (none are expected — flags/remote config are never used here) are skipped
 *  defensively so a stray SDK housekeeping call can't crash the parser. */
function capturedEvents(): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const call of fetchMock.mock.calls) {
    const [, init] = call as [string, CapturedInit];
    if (init?.method !== "POST" || typeof init.body !== "string") continue;
    try {
      const parsed = JSON.parse(init.body) as { batch?: Array<Record<string, unknown>> };
      if (Array.isArray(parsed.batch)) events.push(...parsed.batch);
    } catch {
      // Not a batch payload — ignore (defensive; nothing else should fire).
    }
  }
  return events;
}

/** Wait until at least one capture request reached the stubbed fetch. */
async function flushed(): Promise<Array<Record<string, unknown>>> {
  await vi.waitFor(() => {
    if (fetchMock.mock.calls.length === 0) throw new Error("no capture request yet");
  });
  // Let any same-tick lane bookkeeping settle before parsing.
  await new Promise((resolve) => setImmediate(resolve));
  return capturedEvents();
}

function enableGate(env: Record<string, string> = { POSTHOG_API_KEY: "phc_test_key" }): void {
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  resetPosthogClientForTests();
}

/** Contract property keys only — $-prefixed keys are SDK internals
 *  ($lib, $lib_version, $is_server, $geoip_disable — the last proves no IP
 *  is attached). The privacy sweep separately asserts forbidden absence. */
function contractKeysOf(properties: Record<string, unknown>): string[] {
  return Object.keys(properties)
    .filter((key) => !key.startsWith("$"))
    .sort();
}

function okResponse(): Response {
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  delete process.env.POSTHOG_API_KEY;
  delete process.env.POSTHOG_HOST;
  resetPosthogClientForTests();
  fetchMock = vi.fn(async () => okResponse());
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.POSTHOG_API_KEY;
  delete process.env.POSTHOG_HOST;
  resetPosthogClientForTests();
});

describe("env gate off (default)", () => {
  it("makes zero third-party network calls — client never constructed", async () => {
    expect(posthogEnabled()).toBe(false);
    trackUserSignedUp(SELLER_ID, "password");
    trackListingCreated(SELLER_ID, "electronics", "mcp", true);
    trackOrderCreated(SELLER_ID, "stripe", 4200);
    trackOrderPaid(SELLER_ID, "off_platform", 4200);
    captureServerException(new Error("boom"));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats an empty POSTHOG_API_KEY as disabled", () => {
    enableGate({ POSTHOG_API_KEY: "" });
    expect(posthogEnabled()).toBe(false);
  });

  it("honors the gate for exception capture too", async () => {
    captureServerException(new Error("boom"));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("fixed property contract (THI-4902)", () => {
  it("user_signed_up: { method } only, distinct_id = seller UUID", async () => {
    enableGate();
    trackUserSignedUp(SELLER_ID, "password");
    const events = await flushed();
    expect(events).toHaveLength(1);
    const event = events[0] as { event: string; distinct_id: string; properties: Record<string, unknown> };
    expect(event.event).toBe("user_signed_up");
    expect(event.distinct_id).toBe(SELLER_ID);
    expect(contractKeysOf(event.properties)).toEqual(["method"]);
    expect(event.properties.method).toBe("password");
  });

  it("listing_created: { category, source, visible } only", async () => {
    enableGate();
    trackListingCreated(SELLER_ID, "electronics", "web", true);
    const events = await flushed();
    expect(events).toHaveLength(1);
    const event = events[0] as { event: string; properties: Record<string, unknown> };
    expect(event.event).toBe("listing_created");
    expect(contractKeysOf(event.properties)).toEqual(["category", "source", "visible"]);
    expect(event.properties.category).toBe("electronics");
    expect(event.properties.source).toBe("web");
    expect(event.properties.visible).toBe(true);
  });

  it("order_created and order_paid: { payment_mode, price_cents } only", async () => {
    enableGate();
    trackOrderCreated(SELLER_ID, "stripe", 4200);
    trackOrderPaid(SELLER_ID, "off_platform", 4200);
    const events = await flushed();
    expect(events.map((e) => (e as { event: string }).event).sort()).toEqual(["order_created", "order_paid"]);
    for (const event of events) {
      const props = (event as { properties: Record<string, unknown> }).properties;
      expect(contractKeysOf(props)).toEqual(["payment_mode", "price_cents"]);
      expect(props.payment_mode).toEqual(expect.stringMatching(/^(stripe|off_platform)$/));
      expect(props.price_cents).toBe(4200);
    }
  });

  it("$exception carries no seller identity and no request data", async () => {
    enableGate();
    captureServerException(new Error("boom"));
    const events = await flushed();
    const exceptionEvents = events.filter((e) => (e as { event: string }).event === "$exception");
    expect(exceptionEvents.length).toBeGreaterThan(0);
    for (const event of exceptionEvents) {
      const record = event as { distinct_id?: string };
      // Personless: the SDK's anonymous id, never the emitting seller's UUID.
      expect(record.distinct_id).not.toBe(SELLER_ID);
    }
  });

  it("$exception carries the code-defined context: commit, route pattern, status", async () => {
    enableGate();
    captureServerException(new Error("boom"), { route: "GET /api/internal/external-listings/:id", status: 500 });
    const events = await flushed();
    const exception = events.find((e) => (e as { event: string }).event === "$exception") as {
      properties: Record<string, unknown>;
    };
    expect(contractKeysOf(exception.properties)).toEqual(["commit", "route", "status"]);
    expect(exception.properties.route).toBe("GET /api/internal/external-listings/:id");
    expect(exception.properties.status).toBe(500);
    expect(typeof exception.properties.commit).toBe("string");
  });

  it("$exception from a background loop names the job", async () => {
    enableGate();
    captureServerException(new Error("boom"), { job: "notify-fanout" });
    const events = await flushed();
    const exception = events.find((e) => (e as { event: string }).event === "$exception") as {
      properties: Record<string, unknown>;
    };
    expect(contractKeysOf(exception.properties)).toEqual(["commit", "job"]);
    expect(exception.properties.job).toBe("notify-fanout");
  });

  it("$exception drops context that is not a code-defined pattern or enum value", async () => {
    enableGate();
    captureServerException(new Error("boom"), {
      route: "GET /api/items?q=my+email@example.com",
      status: 9000,
      job: "free text" as never,
    });
    const events = await flushed();
    const exception = events.find((e) => (e as { event: string }).event === "$exception") as {
      properties: Record<string, unknown>;
    };
    expect(contractKeysOf(exception.properties)).toEqual(["commit"]);
  });

  it("drops events with a non-UUID distinct_id (seller UUID only, never anything else)", async () => {
    enableGate();
    trackUserSignedUp("not-a-uuid", "password");
    trackListingCreated("", "electronics", "mcp", true);
    trackOrderPaid("11111111-2222-4333-8444-555555555555-extra", "stripe", 4200);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(capturedEvents()).toHaveLength(0);
  });

  it("drops unknown enum values (closed sets, fixed shapes stay fixed)", async () => {
    enableGate();
    // @ts-expect-error — bad enum, must be dropped by the runtime guard.
    trackUserSignedUp(SELLER_ID, "magic_link");
    // @ts-expect-error — bad enum, must be dropped by the runtime guard.
    trackListingCreated(SELLER_ID, "electronics", "kiosk", true);
    trackOrderCreated(SELLER_ID, "cod", 4200);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(capturedEvents()).toHaveLength(0);
  });

  it("clamps defensive bounds: category length, negative cents", async () => {
    enableGate();
    trackListingCreated(SELLER_ID, "x".repeat(500), "mcp", false);
    trackOrderCreated(SELLER_ID, "stripe", -5);
    const events = await flushed();
    expect(events).toHaveLength(2);
    const listing = events.find((e) => (e as { event: string }).event === "listing_created") as {
      properties: Record<string, unknown>;
    };
    expect((listing.properties.category as string).length).toBeLessThanOrEqual(64);
    const order = events.find((e) => (e as { event: string }).event === "order_created") as {
      properties: Record<string, unknown>;
    };
    expect(order.properties.price_cents).toBe(0);
  });
});

describe("privacy sweep over captured payloads", () => {
  it("no forbidden fields anywhere in the wire payload", async () => {
    enableGate();
    trackUserSignedUp(SELLER_ID, "oauth");
    trackListingCreated(SELLER_ID, "books", "import", false);
    trackOrderCreated(SELLER_ID, "off_platform", 900);
    trackOrderPaid(SELLER_ID, "stripe", 900);
    const events = await flushed();
    expect(events).toHaveLength(4);
    for (const event of events) {
      const record = event as {
        event: string;
        distinct_id: string;
        properties: Record<string, unknown>;
      };
      // distinct_id: the seller UUID and nothing else.
      expect(record.distinct_id).toBe(SELLER_ID);
      // Contract keys only ($-prefixed SDK internals like $lib excluded).
      const contractKeys = CONTRACT_PROPERTIES[record.event] ?? [];
      expect(contractKeysOf(record.properties)).toEqual([...contractKeys].sort());
      // No forbidden key under any casing, anywhere in the event.
      const serialized = JSON.stringify(record).toLowerCase();
      for (const forbidden of FORBIDDEN_PROPERTY_KEYS) {
        expect(serialized.includes(`"${forbidden}"`)).toBe(false);
      }
    }
  });
});

describe("host configuration", () => {
  it("defaults to the PostHog EU cloud host", async () => {
    enableGate();
    trackUserSignedUp(SELLER_ID, "password");
    await flushed();
    const [url] = fetchMock.mock.calls[0] as [string, CapturedInit];
    expect(url.startsWith(POSTHOG_DEFAULT_HOST)).toBe(true);
  });

  it("honors a POSTHOG_HOST override (self-hostable opt-in)", async () => {
    enableGate({ POSTHOG_API_KEY: "phc_test_key", POSTHOG_HOST: "https://ph.example.internal" });
    trackUserSignedUp(SELLER_ID, "password");
    await flushed();
    const [url] = fetchMock.mock.calls[0] as [string, CapturedInit];
    expect(url.startsWith("https://ph.example.internal")).toBe(true);
  });
});

describe("person processing (THI-5101)", () => {
  it("client is built with personProfiles 'never' — no junk persons for $exception anon ids", () => {
    enableGate();
    // Regression guard: the SDK default (identified_only) creates a person
    // profile per distinct_id, including the anonymous ids on $exception.
    expect(posthogPersonProfilesForTests()).toBe("never");
  });

  it("gate off: no client, no person-profile mode to assert", () => {
    expect(posthogPersonProfilesForTests()).toBeUndefined();
  });

  it("personProfiles 'never' leaves the event wire shape unchanged (contract still holds)", async () => {
    enableGate();
    trackUserSignedUp(SELLER_ID, "password");
    const events = await flushed();
    expect(events).toHaveLength(1);
    const event = events[0] as { event: string; distinct_id: string; properties: Record<string, unknown> };
    expect(event.event).toBe("user_signed_up");
    expect(event.distinct_id).toBe(SELLER_ID);
    expect(contractKeysOf(event.properties)).toEqual(["method"]);
  });
});

describe("shutdownPosthog drain (THI-5101 graceful shutdown)", () => {
  it("flushes queued events on shutdown — an in-flight POST at signal time is not lost", async () => {
    enableGate();
    // Slow endpoint: the event is queued/in flight when shutdown is called.
    fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return okResponse();
    });
    vi.stubGlobal("fetch", fetchMock);
    trackUserSignedUp(SELLER_ID, "password");
    await shutdownPosthog();
    const bodies = fetchMock.mock.calls
      .map((call) => (call[1] as CapturedInit | undefined)?.body)
      .filter((b): b is string => typeof b === "string");
    expect(bodies.some((b) => b.includes("user_signed_up"))).toBe(true);
  });

  it("is a silent no-op when the gate is off", async () => {
    await expect(shutdownPosthog()).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("capture failure never throws (fire-and-forget)", () => {
  it("a rejecting/throwing fetch surfaces nothing to the caller", async () => {
    enableGate();
    fetchMock = vi.fn(async () => {
      throw new Error("posthog is down");
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(() => trackUserSignedUp(SELLER_ID, "password")).not.toThrow();
    expect(() => trackListingCreated(SELLER_ID, "electronics", "mcp", true)).not.toThrow();
    expect(() => trackOrderCreated(SELLER_ID, "stripe", 4200)).not.toThrow();
    expect(() => trackOrderPaid(SELLER_ID, "off_platform", 4200)).not.toThrow();
    expect(() => captureServerException(new Error("boom"))).not.toThrow();
    // The failure lives entirely inside the SDK's background lane; give it a
    // moment to prove no synchronous/unhandled propagation breaks the run.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fetchMock).toHaveBeenCalled();
  });

  it("re-dispatching after a failure keeps working (no poisoned state)", async () => {
    enableGate();
    let failing = true;
    fetchMock = vi.fn(async () => {
      if (failing) throw new Error("still down");
      return okResponse();
    });
    vi.stubGlobal("fetch", fetchMock);
    trackOrderPaid(SELLER_ID, "stripe", 100);
    await new Promise((resolve) => setTimeout(resolve, 25));
    failing = false;
    trackOrderPaid(SELLER_ID, "stripe", 200);
    // The pre-recovery event may land on a retry backoff first — wait for the
    // post-recovery event specifically (batches may merge; filter, not count).
    await vi.waitFor(() => {
      const recovered = capturedEvents().some(
        (e) => (e as { properties: Record<string, unknown> }).properties?.price_cents === 200,
      );
      if (!recovered) throw new Error("recovery event not delivered yet");
    });
  });
});
