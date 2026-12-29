// THI-4905 (opt-in PostHog server-side product events, owner-approved
// spec 2026-12-21): fire-and-forget emission of four product events — user_signed_up,
// listing_created, order_created, order_paid — to PostHog EU via posthog-node.
//
// Opt-in contract (docs/metrics.md): NOTHING leaves the process unless
// POSTHOG_API_KEY is set — with the key unset the client is never constructed
// and zero third-party network calls happen (self-hosters unaffected,
// acceptance criterion 2). POSTHOG_HOST defaults to the PostHog EU cloud host;
// a self-hoster who opts in can point it anywhere.
//
// Emission discipline mirrors src/tracking-events.ts (bounded best-effort,
// Security verdict THI-3146 pattern):
//   - Fire-and-forget: capture() only enqueues (posthog-node flushes on its
//     own background lane); a capture or flush failure can never break, block,
//     or fail the request that produced the event (every track* call site
//     stays synchronous and throw-free).
//   - Bounded: the SDK queue is capped (maxQueueSize; oldest event dropped)
//     and HTTP retries are capped (captureMaxRetries), so a PostHog outage
//     cannot grow memory unboundedly or add latency to any request path.
//   - Fixed shape: every event carries ONLY the properties named in the
//     THI-4902 property contract (the Telegram alert template consumes
//     exactly these keys — the contract pins the names; changing them is
//     a breaking data-collection change), built here by fixed name — never a passthrough of request
//     data. distinct_id is the seller UUID and nothing else: no email, IP,
//     titles, query text, or any free text ever reaches PostHog.
//
// Enum discipline: method/source/payment_mode values are validated here
// against the closed THI-4902 enums — an unknown value is dropped (fixed-shape
// states are unrepresentable outside them), mirroring the transition-table
// posture in src/orders.ts.
//
// Protected-path note: the call sites include protected files (src/auth.ts,
// src/routes.ts); those are covered by the THI-4905 spec and its Security
// review (THI-4906). This module itself is non-protected.

import { PostHog } from "posthog-node";
import { envValue } from "./config.js";
import { COMMIT } from "./version.js";

/** PostHog EU cloud — the opt-in default endpoint. */
export const POSTHOG_DEFAULT_HOST = "https://eu.i.posthog.com";

/** THI-4902 closed enums. Adding a value is a data-collection change: update
 *  docs/metrics.md in the same PR (same rule as src/analytics.ts fields). */
export type SignupMethod = "password" | "oauth" | "chatgpt";
export type ListingSource = "mcp" | "web" | "import";
export type PaymentMode = "stripe" | "off_platform";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNUP_METHODS: readonly SignupMethod[] = ["password", "oauth", "chatgpt"];
const LISTING_SOURCES: readonly ListingSource[] = ["mcp", "web", "import"];
const PAYMENT_MODES: readonly PaymentMode[] = ["stripe", "off_platform"];

/** Background loops that report their failures (closed enum: a free-text job
 *  name could carry anything, a closed one cannot). */
export type ServerJob =
  | "notify-fanout"
  | "notify-digest"
  | "notify-delivery"
  | "notify-push"
  | "report-review-backfill"
  | "sync";
const SERVER_JOBS: readonly ServerJob[] = [
  "notify-fanout",
  "notify-digest",
  "notify-delivery",
  "notify-push",
  "report-review-backfill",
  "sync",
];
const MAX_ROUTE_CHARS = 128;
/** A route PATTERN as written in code ("GET /api/items/:id"): method, then a
 *  path of literal segments and :params only. A concrete URL could carry ids
 *  or query text, so anything else is dropped. */
const ROUTE_PATTERN_RE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/[A-Za-z0-9_\-/:.]*$/;

/** Categories are registry keys (src/categories.ts) — bounded, but clamp
 *  defensively so a bad caller can never turn the fixed shape into free text. */
const MAX_CATEGORY_CHARS = 64;

/** Lazily-built singleton. undefined = not yet resolved; null = disabled
 *  (POSTHOG_API_KEY unset/empty — envValue treats "" as unset, config.ts F1). */
let client: PostHog | null | undefined;

function resolveClient(): PostHog | null {
  if (client !== undefined) return client;
  const apiKey = envValue("POSTHOG_API_KEY");
  client = apiKey
    ? new PostHog(apiKey, {
        host: envValue("POSTHOG_HOST") ?? POSTHOG_DEFAULT_HOST,
        // Alert latency (consumers react to these events): dispatch
        // each event immediately rather than batch-delaying it.
        flushAt: 1,
        // Bounded queue if the endpoint degrades: oldest dropped, never unbounded.
        maxQueueSize: 100,
        // Defense in depth: never read linking headers (no request context is
        // ever attached here) and never GeoIP (disableGeoip is the SDK default;
        // pinned explicitly — we do not send IPs at all).
        captureTracingHeaders: false,
        disableGeoip: true,
        // Payloads here are ~150 bytes of closed-enum JSON — compression buys
        // nothing and plain bodies keep the wire shape inspectable (tests assert
        // the exact contract below).
        captureCompression: "none",
        // THI-5101 person noise: the SDK default (identified_only) creates a
        // person profile for every distinct_id it sees — including the
        // anonymous ids on $exception events — which junks up the PostHog
        // workspace with persons this integration never uses (no identify(),
        // no person properties; dashboards are event-based). 'never' stops
        // profile creation at ingestion for ALL our events; capture payloads
        // are unchanged, so the fixed property contract above is unaffected.
        personProfiles: "never",
      })
    : null;
  return client;
}

/** True iff the opt-in env is set (exported for tests and diagnostics). */
export function posthogEnabled(): boolean {
  return resolveClient() !== null;
}

/** One enqueue attempt. Never throws, never awaits the network — the SDK lane
 *  owns retries and failure handling in the background. */
function captureSafe(
  event: string,
  distinctId: string,
  properties: Record<string, string | number | boolean>,
): void {
  const ph = resolveClient();
  if (!ph) return;
  try {
    ph.capture({ distinctId, event, properties });
  } catch {
    // Swallow: an event must never break the request that produced it.
  }
}

/** distinct_id is the seller UUID or nothing — a non-UUID id is never sent. */
function sellerDistinctId(sellerId: unknown): string | null {
  return typeof sellerId === "string" && UUID_RE.test(sellerId) ? sellerId : null;
}

function clampCategory(category: unknown): string {
  return typeof category === "string" ? category.slice(0, MAX_CATEGORY_CHARS) : "";
}

/** Non-negative integer cents, clamped (defensive, same posture as
 *  metricNumber in src/analytics.ts). */
function clampCents(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : 0;
}

function isSignupMethod(value: unknown): value is SignupMethod {
  return (SIGNUP_METHODS as readonly string[]).includes(value as string);
}

function isListingSource(value: unknown): value is ListingSource {
  return (LISTING_SOURCES as readonly string[]).includes(value as string);
}

function isPaymentMode(value: unknown): value is PaymentMode {
  return (PAYMENT_MODES as readonly string[]).includes(value as string);
}

/** user_signed_up — seller account creation (src/auth.ts createAccount).
 *  Properties: { method } — nothing else. */
export function trackUserSignedUp(sellerId: string, method: SignupMethod): void {
  const distinctId = sellerDistinctId(sellerId);
  if (!distinctId || !isSignupMethod(method)) return;
  captureSafe("user_signed_up", distinctId, { method });
}

/** listing_created — createItem success (src/items.ts).
 *  Properties: { category, source, visible } — nothing else. */
export function trackListingCreated(
  sellerId: string,
  category: string,
  source: ListingSource,
  visible: boolean,
): void {
  const distinctId = sellerDistinctId(sellerId);
  if (!distinctId || !isListingSource(source)) return;
  captureSafe("listing_created", distinctId, {
    category: clampCategory(category),
    source,
    visible,
  });
}

/** order_created — createOrder commit (src/order-flow.ts).
 *  Properties: { payment_mode, price_cents } — nothing else. */
export function trackOrderCreated(
  sellerId: string,
  paymentMode: string,
  priceCents: number,
): void {
  const distinctId = sellerDistinctId(sellerId);
  if (!distinctId || !isPaymentMode(paymentMode)) return;
  captureSafe("order_created", distinctId, {
    payment_mode: paymentMode,
    price_cents: clampCents(priceCents),
  });
}

/** order_paid — the two paid transitions to `sold` (#2 stripe_payment,
 *  #24 confirm_payment), emitted at the single transition point
 *  (src/orders.ts applyTransition). Properties: { payment_mode, price_cents }. */
export function trackOrderPaid(
  sellerId: string,
  paymentMode: string,
  priceCents: number,
): void {
  const distinctId = sellerDistinctId(sellerId);
  if (!distinctId || !isPaymentMode(paymentMode)) return;
  captureSafe("order_paid", distinctId, {
    payment_mode: paymentMode,
    price_cents: clampCents(priceCents),
  });
}

/** Where a server fault happened, so an alert can say more than the error
 *  message. Every field is code-defined, never request data: `route` is the
 *  matched Express pattern (not the URL), `job` a closed enum. */
export interface ServerExceptionContext {
  route?: string;
  status?: number;
  job?: ServerJob;
}

function exceptionProperties(context: ServerExceptionContext): Record<string, string | number> {
  const properties: Record<string, string | number> = { commit: COMMIT };
  if (
    typeof context.route === "string" &&
    context.route.length <= MAX_ROUTE_CHARS &&
    ROUTE_PATTERN_RE.test(context.route)
  ) {
    properties.route = context.route;
  }
  if (Number.isInteger(context.status) && (context.status as number) >= 100 && (context.status as number) <= 599) {
    properties.status = context.status as number;
  }
  if (context.job && SERVER_JOBS.includes(context.job)) properties.job = context.job;
  return properties;
}

/** $exception capture for server faults: the Express error middleware
 *  (src/routes.ts, /api scope, 500s only) and the background loops. Same env
 *  gate as the four product events. The error object is the payload (PostHog
 *  serializes message/stack) plus the code-defined context above; NO request
 *  data (URL, body, IP, session) is ever attached. Error text is operator
 *  diagnostics — the trade-off is documented in docs/metrics.md. */
export function captureServerException(err: unknown, context: ServerExceptionContext = {}): void {
  const ph = resolveClient();
  if (!ph) return;
  try {
    ph.captureException(err, { properties: exceptionProperties(context) });
  } catch {
    // Swallow: exception capture is diagnostics, never a failure path.
  }
}

/** Drain queued events (best-effort). Wired into the SIGTERM/SIGINT graceful
 *  shutdown in src/process-safety.ts (THI-5101): at flushAt: 1 events dispatch
 *  immediately, but an in-flight POST at signal time would otherwise be lost. */
export async function shutdownPosthog(): Promise<void> {
  const ph = resolveClient();
  if (!ph) return;
  try {
    await ph.shutdown();
  } catch {
    // Never let shutdown bookkeeping throw.
  }
}

/** Test/diagnostic seam: the person-processing mode the client was built with
 *  (THI-5101 'never' — no person profiles created in the PostHog workspace). */
export function posthogPersonProfilesForTests(): string | undefined {
  const ph = resolveClient();
  return (ph as unknown as { options?: { personProfiles?: string } } | null)?.options
    ?.personProfiles;
}

/** Test seam: forget the resolved client so env changes re-resolve. */
export function resetPosthogClientForTests(): void {
  client = undefined;
}
