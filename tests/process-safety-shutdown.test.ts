// THI-5101: graceful-shutdown wiring (src/process-safety.ts). Before this
// change SIGTERM/SIGINT fell through to Node's default immediate exit and
// in-flight best-effort work (the PostHog POST in flight at signal time) was
// lost. These tests pin the contract: drain is awaited, exit is unconditional,
// the drain is hard-capped so a hung endpoint cannot stall a container stop,
// and installation is idempotent.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PostHog } from "posthog-node";
import {
  SHUTDOWN_DRAIN_TIMEOUT_MS,
  gracefulShutdown,
  installGracefulShutdown,
  onShutdownSignal,
} from "../src/process-safety.js";
import {
  posthogEnabled,
  resetPosthogClientForTests,
  trackUserSignedUp,
} from "../src/posthog-events.js";

const SELLER_ID = "11111111-2222-4333-8444-555555555555";

function enableGate(): void {
  process.env.POSTHOG_API_KEY = "phc_test_key";
  resetPosthogClientForTests();
}

/** Pull the batch events out of the stubbed fetch's captured POST bodies. */
function capturedBodies(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls
    .map((call) => (call[1] as { body?: string } | undefined)?.body)
    .filter((b): b is string => typeof b === "string");
}

describe("graceful shutdown (THI-5101)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    delete process.env.POSTHOG_API_KEY;
    delete process.env.POSTHOG_HOST;
    resetPosthogClientForTests();
    fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.POSTHOG_API_KEY;
    delete process.env.POSTHOG_HOST;
    resetPosthogClientForTests();
  });

  it("drains in-flight telemetry before exiting — the SIGTERM window no longer loses the event", async () => {
    enableGate();
    // Slow the endpoint so the event is genuinely in flight when the signal
    // "arrives": the old behavior (exit without draining) would drop it.
    fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    trackUserSignedUp(SELLER_ID, "password");
    expect(posthogEnabled()).toBe(true);

    const exit = vi.fn();
    await gracefulShutdown("SIGTERM", { exit });

    expect(exit).toHaveBeenCalledWith(0);
    // The queued event reached the wire before exit.
    const bodies = capturedBodies(fetchMock);
    expect(bodies.some((b) => b.includes("user_signed_up"))).toBe(true);
  });

  it("calls shutdownPosthog (SDK shutdown invoked exactly once during the drain)", async () => {
    enableGate();
    const shutdownSpy = vi.spyOn(PostHog.prototype, "shutdown").mockResolvedValue();
    const exit = vi.fn();
    await gracefulShutdown("SIGINT", { exit });
    expect(shutdownSpy).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    shutdownSpy.mockRestore();
  });

  it("a hung telemetry endpoint cannot stall the exit — drain is hard-capped", async () => {
    enableGate();
    const shutdownSpy = vi
      .spyOn(PostHog.prototype, "shutdown")
      .mockImplementation(() => new Promise<never>(() => {}));
    const exit = vi.fn();
    const started = Date.now();
    await gracefulShutdown("SIGTERM", { exit, drainTimeoutMs: 30 });
    expect(Date.now() - started).toBeLessThan(SHUTDOWN_DRAIN_TIMEOUT_MS);
    expect(exit).toHaveBeenCalledWith(0);
    shutdownSpy.mockRestore();
  });

  it("default drain cap is 5 s — under Docker's 10 s stop grace", () => {
    expect(SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(5_000);
  });

  it("exits even when the drain path itself throws (never turns a stop into a crash)", async () => {
    enableGate();
    const shutdownSpy = vi.spyOn(PostHog.prototype, "shutdown").mockRejectedValue(new Error("boom"));
    const exit = vi.fn();
    await expect(gracefulShutdown("SIGTERM", { exit })).resolves.toBeUndefined();
    expect(exit).toHaveBeenCalledWith(0);
    shutdownSpy.mockRestore();
  });

  it("installGracefulShutdown registers SIGTERM+SIGINT once, never stacking duplicates", () => {
    installGracefulShutdown();
    installGracefulShutdown();
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const ours = process.listeners(signal).filter((l) => l === onShutdownSignal);
      expect(ours).toHaveLength(1);
    }
    // Cleanup so the runner is not left with process-exit handlers.
    process.off("SIGTERM", onShutdownSignal);
    process.off("SIGINT", onShutdownSignal);
  });
});
