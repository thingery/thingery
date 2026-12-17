// Label refund transport tests (THI-4120; label-void spec D1 + §7 PR1 rows,
// parent THI-4088).
//
// Layers, mirroring the shippo suite shape:
//  1. Transport (src/shippo.ts): POST /refunds + GET /refunds/{id} wire
//     contract (body, auth, encoding), the status mapping (each status,
//     case-insensitivity, unrecognized/missing → `unknown`), the unreadable-
//     payload typed fault, degraded nulls (F1), error mapping, and the
//     LABEL_REFUND_TIMEOUT_MS deadline.
//  2. Adapter + seam (src/shipping/*): refundLabel passthrough on Shippo,
//     UnsupportedOperation + supportsLabelRefund=false on EasyPost (static
//     capability), and the registry's THI-2941 wrapper passing both typed
//     errors through while bounding raw throws.
// Test mode only: stubbed fetch at the seam — no live call is ever made.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getShippoRefund,
  refundShippoLabel,
  ShippoError,
} from "../src/shippo.js";
import { ShippoShippingProvider } from "../src/shipping/shippo-adapter.js";
import { EasyPostShippingProvider } from "../src/shipping/easypost-adapter.js";
import { orderFlowConfig } from "../src/config.js";
import { getShippingProvider } from "../src/shipping/registry.js";
import {
  normalizeProviderError,
  ProviderError,
  UnsupportedOperation,
  withBoundedProviderErrors,
} from "../src/shipping/provider.js";

const NAMES = [
  "SHIPPING_PROVIDER",
  "SHIPPO_API_KEY",
  "EASYPOST_API_KEY",
  "LABEL_REFUND_TIMEOUT_MS",
];

const saved = new Map<string, string | undefined>();
function setEnv(name: string, value: string | undefined): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  saved.clear();
  for (const n of NAMES) delete process.env[n];
});
afterEach(() => {
  for (const [n, v] of saved) {
    if (v === undefined) delete process.env[n];
    else process.env[n] = v;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
  auth: string | undefined;
}

/** Records every call and answers with `responder`. */
function stubFetch(responder: (call: FetchCall, index: number) => Response): { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const impl = (async (url: string | URL, init: RequestInit = {}) => {
    const call: FetchCall = {
      url: String(url),
      method: init.method ?? "GET",
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      auth: (init.headers as Record<string, string> | undefined)?.Authorization,
    };
    calls.push(call);
    return responder(call, calls.length - 1);
  }) as typeof fetch;
  vi.stubGlobal("fetch", impl);
  return { calls };
}

/** A fetch that never resolves but honors abort — mimics undici so the
 *  transport's deadline mechanism can be observed. */
function hangingFetch(): typeof fetch {
  return ((_url: unknown, init: RequestInit = {}) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })) as typeof fetch;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("refundShippoLabel / getShippoRefund — wire contract (label-void spec D1)", () => {
  beforeEach(() => {
    setEnv("SHIPPO_API_KEY", "shippo_test_key");
  });

  it("POST /refunds {transaction, async:false} with the ShippoToken header; maps the response", async () => {
    const { calls } = stubFetch(() =>
      jsonRes({ object_id: "ref_1", status: "QUEUED", transaction: "tx_123", object_owner: "x" }),
    );
    const refund = await refundShippoLabel("tx_123");
    expect(refund).toEqual({ refundId: "ref_1", status: "queued", transactionId: "tx_123" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.goshippo.com/refunds");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toEqual({ transaction: "tx_123", async: false });
    expect(calls[0].auth).toBe("ShippoToken shippo_test_key");
  });

  it("GET /refunds/{id} (encoded path, no body); maps the same shape", async () => {
    const { calls } = stubFetch(() =>
      jsonRes({ object_id: "ref_9", status: "ACCEPTED", transaction: "tx_1" }),
    );
    const refund = await getShippoRefund("ref_9");
    expect(refund).toEqual({ refundId: "ref_9", status: "accepted", transactionId: "tx_1" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.goshippo.com/refunds/ref_9");
    expect(calls[0].method).toBe("GET");
    expect(calls[0].body).toBeUndefined();
  });

  it("GET path is percent-encoded (opaque provider ids)", async () => {
    const { calls } = stubFetch(() => jsonRes({ object_id: "r", status: "QUEUED" }));
    await getShippoRefund("a/b c");
    expect(calls[0].url).toBe("https://api.goshippo.com/refunds/a%2Fb%20c");
  });
});

describe("refund status mapping — explicit state machine (label-void spec D1)", () => {
  beforeEach(() => {
    setEnv("SHIPPO_API_KEY", "shippo_test_key");
  });

  it("each known status maps 1:1 (wire casing UPPER)", async () => {
    const rows: Array<[string, string]> = [
      ["QUEUED", "queued"],
      ["PENDING", "pending"],
      ["ACCEPTED", "accepted"],
      ["REJECTED", "rejected"],
    ];
    for (const [wire, expected] of rows) {
      stubFetch(() => jsonRes({ object_id: "r", status: wire, transaction: "tx" }));
      expect(await refundShippoLabel("tx")).toEqual({ refundId: "r", status: expected, transactionId: "tx" });
      stubFetch(() => jsonRes({ object_id: "r", status: wire }));
      expect(await getShippoRefund("r")).toEqual({ refundId: "r", status: expected });
    }
  });

  it("case-insensitive (lower/mixed wire spellings map identically)", async () => {
    for (const spelling of ["queued", "Queued", "Rejected"]) {
      stubFetch(() => jsonRes({ object_id: "r", status: spelling }));
      const refund = await refundShippoLabel("tx");
      expect(["queued", "rejected"]).toContain(refund!.status);
    }
  });

  it("unrecognized status → the distinct `unknown` (never auto-advanced to a terminal)", async () => {
    for (const wire of ["SUCCESS", "ERROR", "WEIRD_STATE", ""]) {
      stubFetch(() => jsonRes({ object_id: "r", status: wire, transaction: "tx" }));
      expect(await refundShippoLabel("tx")).toEqual({ refundId: "r", status: "unknown", transactionId: "tx" });
    }
  });

  it("missing status → `unknown` (no info keeps the caller polling, not terminal)", async () => {
    stubFetch(() => jsonRes({ object_id: "r" }));
    expect(await refundShippoLabel("tx")).toEqual({ refundId: "r", status: "unknown" });
  });

  it("unreadable payload (no object_id) → typed ProviderError, status 0 (THI-2941)", async () => {
    stubFetch(() => jsonRes({ status: "QUEUED" }));
    const err = await refundShippoLabel("tx").catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(0);
    expect((err as Error).message).toContain("unreadable refund object");
    stubFetch(() => jsonRes({ message: "nope" }));
    const err2 = await getShippoRefund("r").catch((e) => e);
    expect(err2).toBeInstanceOf(ProviderError);
    expect((err2 as ProviderError).status).toBe(0);
  });

  it("non-2xx → ShippoError with the HTTP status + provider code; body text never leaks", async () => {
    stubFetch(() => jsonRes({ detail: "Transaction already refunded SECRETBITS" }, 400));
    const err = await refundShippoLabel("tx").catch((e) => e);
    expect(err).toBeInstanceOf(ShippoError);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ShippoError).status).toBe(400);
    expect((err as Error).message).not.toContain("SECRETBITS");
  });
});

describe("refund transport — degraded mode + deadline", () => {
  it("no SHIPPO_API_KEY → null, zero provider calls (F1 empty-is-unset)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await refundShippoLabel("tx")).toBeNull();
    expect(await getShippoRefund("ref_1")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("LABEL_REFUND_TIMEOUT_MS bounds the call — hanging provider rejects with AbortError", async () => {
    setEnv("SHIPPO_API_KEY", "shippo_test_key");
    setEnv("LABEL_REFUND_TIMEOUT_MS", "30");
    vi.stubGlobal("fetch", hangingFetch());
    await expect(refundShippoLabel("tx")).rejects.toMatchObject({ name: "AbortError" });
    await expect(getShippoRefund("r")).rejects.toMatchObject({ name: "AbortError" });
  });

  it("explicit opts.timeoutMs overrides the env default", async () => {
    setEnv("SHIPPO_API_KEY", "shippo_test_key");
    setEnv("LABEL_REFUND_TIMEOUT_MS", "60000");
    vi.stubGlobal("fetch", hangingFetch());
    const started = Date.now();
    await expect(
      refundShippoLabel("tx", { timeoutMs: 25, fetchImpl: hangingFetch() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("adapter layer — refundLabel + supportsLabelRefund (label-void spec D1)", () => {
  it("Shippo adapter: capability true, refundLabel passes the transport through", async () => {
    setEnv("SHIPPO_API_KEY", "shippo_test_key");
    stubFetch(() => jsonRes({ object_id: "ref_2", status: "PENDING", transaction: "tx_7" }));
    const provider = new ShippoShippingProvider();
    expect(provider.supportsLabelRefund).toBe(true);
    expect(await provider.refundLabel("tx_7")).toEqual({
      refundId: "ref_2",
      status: "pending",
      transactionId: "tx_7",
    });
  });

  it("Shippo adapter: unconfigured → null (degraded contract)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await new ShippoShippingProvider().refundLabel("tx")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("EasyPost adapter: capability false, refundLabel rejects UnsupportedOperation (static, key-independent)", async () => {
    const ez = new EasyPostShippingProvider();
    expect(ez.supportsLabelRefund).toBe(false);
    await expect(ez.refundLabel("tx")).rejects.toBeInstanceOf(UnsupportedOperation);
    await expect(ez.refundLabel("tx")).rejects.toMatchObject({
      name: "UnsupportedOperation",
      message: "easypost does not support label refunds",
    });
    setEnv("EASYPOST_API_KEY", "EZABC"); // configured changes nothing — capability is static
    await expect(ez.refundLabel("tx")).rejects.toBeInstanceOf(UnsupportedOperation);
  });

  it("registry seam: UnsupportedOperation passes through untouched; raw throws bound to `${id} refund_label failed`", async () => {
    setEnv("EASYPOST_API_KEY", "EZABC");
    setEnv("SHIPPING_PROVIDER", "easypost");
    const cfg = orderFlowConfig();
    const provider = getShippingProvider(cfg);
    expect(provider.supportsLabelRefund).toBe(false);
    await expect(provider.refundLabel("tx")).rejects.toBeInstanceOf(UnsupportedOperation);

    expect(normalizeProviderError("shippo", "refund_label", new UnsupportedOperation("x")).message).toBe("x");

    setEnv("SHIPPO_API_KEY", "shippo_test_key");
    setEnv("SHIPPING_PROVIDER", "shippo");
    const rawBoom = (): Promise<never> =>
      Promise.reject(new TypeError("fetch failed https://api.goshippo.com/refunds AUTH=shippo_test_key"));
    const sabotaged = Object.assign(new ShippoShippingProvider(), { refundLabel: rawBoom });
    const wrapped = withBoundedProviderErrors(sabotaged);
    const err = await wrapped.refundLabel("tx").catch((e) => e);
    expect((err as Error).message).toBe("shippo refund_label failed");
    expect((err as Error).message).not.toContain("AUTH=");
    expect((err as { cause?: unknown }).cause).toBeInstanceOf(TypeError);
  });
});
