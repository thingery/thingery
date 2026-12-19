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

/** OAuth2 client-credentials token source (eBay Browse, Allegro public
 *  data, Marktplaats free tier — T5): the token is fetched over https and
 *  held IN MEMORY ONLY with its expiry (refreshed ≥60 s before it lapses).
 *  Client credentials are sent either as the Basic header (default) or, per
 *  `credentialsInBody`, as client_id/client_secret form fields (Marktplaats
 *  documents the form-field flow). The token value and the credentials
 *  never leave this class except into that single token request and the
 *  Authorization headers returned below — never persisted, never logged,
 *  never serialized into an error (T5). */
export class ClientCredentialsTokenManager {
  private cached: { value: string; expiresAtMs: number } | null = null;
  constructor(
    private readonly opts: {
      source: string;
      tokenUrl: string;
      clientId: string;
      clientSecret: string;
      scope?: string;
      /** Send client_id/client_secret as form fields instead of the Basic
       *  header (Marktplaats documents the form-field flow, THI-4685). */
      credentialsInBody?: boolean;
      fetchImpl?: typeof fetch;
      rateGate?: RateGate;
    },
  ) {}
  async token(): Promise<string> {
    const now = Date.now();
    if (this.cached !== null && this.cached.expiresAtMs - 60_000 > now) return this.cached.value;
    const body = new URLSearchParams({ grant_type: "client_credentials" });
    if (this.opts.scope !== undefined) body.set("scope", this.opts.scope);
    if (this.opts.credentialsInBody === true) {
      // Form-field credentials (documented flow); never logged, never stored.
      body.set("client_id", this.opts.clientId);
      body.set("client_secret", this.opts.clientSecret);
    }
    if (this.opts.rateGate !== undefined) await this.opts.rateGate.pass();
    const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
    if (this.opts.credentialsInBody !== true) {
      // Basic id:secret over https only; never logged, never stored.
      headers.Authorization = `Basic ${btoa(`${this.opts.clientId}:${this.opts.clientSecret}`)}`;
    }
    const { body: tokenBody } = await fetchJson(
      this.opts.tokenUrl,
      {
        method: "POST",
        headers,
        body: body.toString(),
      },
      { source: this.opts.source, endpoint: "oauth2/token", fetchImpl: this.opts.fetchImpl },
    );
    const obj = asObject(tokenBody);
    const token = str(obj?.access_token);
    const expiresIn = typeof obj?.expires_in === "number" ? obj.expires_in : NaN;
    if (obj === null || token === undefined || !Number.isFinite(expiresIn)) {
      throw new AdapterHttpError(this.opts.source, "oauth2/token", 200, "bad_shape");
    }
    this.cached = { value: token, expiresAtMs: now + expiresIn * 1000 };
    return token;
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
