// THI-4574 Phase 1 — shared adapter plumbing (Security verdict THI-4575
// **T5** binds this file): plain fetch, zero new npm dependencies.
//
// Error contract (T5): failures NEVER carry response bodies or header
// values — AdapterHttpError carries the source key, the endpoint SHAPE and
// the HTTP status (or a network/timeout kind) only. Authorization headers
// and OAuth2 tokens are constructed here and never serialized into any
// message, log line, or stored detail. Credentials are read from VPS env
// via the registry's env NAMES (registry.json) — missing credentials throw
// AdapterCredentialError naming the env name, never a value.

/** HTTP failure with status-only fidelity (T5: errors log status, not
 *  bodies). `status` is null for network-level failures; `kind` is a fixed
 *  short token (timeout | network | bad_json | bad_shape | http). */
export class AdapterHttpError extends Error {
  constructor(
    readonly source: string,
    readonly endpoint: string,
    readonly status: number | null,
    readonly kind: "timeout" | "network" | "bad_json" | "bad_shape" | "http",
  ) {
    super(`[${source}] ${endpoint} failed (${kind}${status !== null ? ` HTTP ${status}` : ""})`);
    this.name = "AdapterHttpError";
  }
}

/** Missing/invalid credential. Message names the ENV NAME (safe to log) —
 *  never a value. */
export class AdapterCredentialError extends Error {
  constructor(source: string, envName: string) {
    super(`[${source}] missing or empty credential in env ${envName}`);
    this.name = "AdapterCredentialError";
  }
}

/** Polite per-source pacing (registry `rate_limit_rps`): one in-flight
 *  interval before each request. Adapters serialize their own calls (the
 *  cron runner runs one source at a time — spec §3). */
export class RateGate {
  private lastAt = 0;
  constructor(private readonly minIntervalMs: number) {}
  async pass(): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const wait = this.lastAt + this.minIntervalMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastAt = Date.now();
  }
}

/** JSON fetch with timeout + status-only errors. Headers are NEVER echoed:
 *  neither into errors nor into any thrown message (T5). */
export async function fetchJson(
  url: string,
  init: RequestInit,
  opts: { source: string; endpoint: string; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<{ status: number; body: unknown }> {
  const doFetch = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(url, { ...init, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
  } catch {
    throw new AdapterHttpError(opts.source, opts.endpoint, null, "network");
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new AdapterHttpError(opts.source, opts.endpoint, res.status, "bad_json");
  }
  if (!res.ok) throw new AdapterHttpError(opts.source, opts.endpoint, res.status, "http");
  return { status: res.status, body };
}

/** Narrow an unknown payload to a plain object (shape gate helper). */
export function asObject(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** String-or-nothing for optional source fields (never invents values). */
export function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
