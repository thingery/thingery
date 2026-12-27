// THI-54: process-level safety net for unhandled promise rejections.
// THI-5101: graceful-shutdown wiring — SIGTERM/SIGINT drain in-flight telemetry
// (shutdownPosthog) behind a hard timeout cap, then exit. See the shutdown
// block below.
//
// Every HTTP surface already converts its own async faults into responses:
// the /mcp gate has a full try/catch (THI-27), /api (THI-58) and /oauth
// (THI-42) wrap their handlers in asyncHandler with terminal error
// middleware, and the website pages are wrapped the same way (THI-54).
// What none of that can reach is everything else: a future route mounted
// without asyncHandler, a rejection inside a background timer (OAuth
// retention sweeps, order deadline sweeps), or any other code path outside
// request handling. On Node >= 15 an unhandled rejection terminates the
// process — /mcp, the website, /api and /healthz would all die together,
// and the in-memory rate limiters reset with the process, so they do not
// bound a crash loop either.
//
// Policy: log loudly, keep serving. This is a last-resort net, not an
// error strategy — anything landing here is a bug to fix at the source.
// uncaughtException is deliberately NOT swallowed: after a synchronous
// crash the process state is unknown, so dying and letting the container
// supervisor restart us stays the safe default.

/** The registered listener, exported separately for unit testing. */
export function logUnhandledRejection(reason: unknown): void {
  console.error("unhandledRejection (bug — nothing caught this; see THI-54):", reason);
}

/** Installs the net on the current process. Idempotent: calling it again
 *  (e.g. from tests) never stacks duplicate listeners. */
export function installProcessSafetyNet(): void {
  if (!process.listeners("unhandledRejection").includes(logUnhandledRejection)) {
    process.on("unhandledRejection", logUnhandledRejection);
  }
}

// --- THI-5101: graceful shutdown -------------------------------------------------
//
// Docker (`docker compose stop/down`) and process supervisors deliver
// SIGTERM; interactive runs get SIGINT. Without a handler, Node's default
// action exits immediately and whatever in-flight best-effort work exists is
// dropped — concretely: an in-flight PostHog POST at signal time (flushAt: 1
// means events dispatch immediately, so the window is one HTTP round-trip).
// The drain below is bounded: a degraded/hung PostHog endpoint must never
// stall a container stop, so the wait is capped and exit is unconditional.

/** Upper bound on the shutdown drain, milliseconds. Larger than any sane
 *  in-flight POST to the telemetry endpoint; smaller than Docker's default
 *  10 s stop grace, so the cap never turns a stop into a SIGKILL wait. */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;

/** Drain in-flight telemetry (best-effort, capped), then exit. The exit
 *  callback is injectable so tests never kill the runner. Never throws:
 *  shutdown bookkeeping must not turn a stop into a crash. */
export async function gracefulShutdown(
  signal: string,
  opts: { exit?: (code: number) => void; drainTimeoutMs?: number } = {},
): Promise<void> {
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const drainTimeoutMs = opts.drainTimeoutMs ?? SHUTDOWN_DRAIN_TIMEOUT_MS;
  try {
    // Lazy import: keeps the module graph acyclic (posthog-events imports no
    // lifecycle module) and lets tests of this file run without telemetry.
    const { shutdownPosthog } = await import("./posthog-events.js");
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      shutdownPosthog(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, drainTimeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
  } catch {
    // Swallow: the drain is best-effort; exit unconditionally.
  }
  exit(0);
}

/** The registered SIGTERM/SIGINT listener, exported separately for unit
 *  testing (same pattern as logUnhandledRejection above). */
export function onShutdownSignal(signal: NodeJS.Signals): void {
  void gracefulShutdown(String(signal));
}

/** Installs SIGTERM/SIGINT handlers on the current process. Idempotent:
 *  calling it again (e.g. from tests) never stacks duplicate listeners. */
export function installGracefulShutdown(): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    if (!process.listeners(signal).includes(onShutdownSignal)) {
      process.on(signal, onShutdownSignal);
    }
  }
}
