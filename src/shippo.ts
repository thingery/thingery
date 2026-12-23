// Shippo transport (spec docs/specs/shipping-provider-layer.md; THI-1247).
//
// All Shippo-specific wire behavior (auth, endpoints, error mapping, the
// webhook HMAC scheme, tracker-id synthesis) lives here so the adapter
// (src/shipping/shippo-adapter.ts) and the order flow stay provider-agnostic.
// Same client conventions as easypost.ts: fetch seam for tests, degraded mode
// with the key unset (functions return null and callers proceed unconfigured),
// and money as integer cents internally — the API's decimal strings never
// leak past parseRate.
//
// Shippo REST contract (official docs only; recorded in the spec, 2026-11-23):
// - Auth: `Authorization: ShippoToken <key>`. Test-mode keys are
//   `shippo_test_…` (test mode is free; all label features included).
// - POST /shipments (addresses + `parcels` list, `async: false`) → shipment with
//   quoted rates; rate = { object_id, provider, servicelevel {name},
//   amount (decimal string), currency, amount_local }.
// - address_from must carry the SENDER's email + phone for USPS purchases:
//   without them POST /transactions returns status ERROR,
//   `sender_info_missing` ("Seller email and phone number required for
//   USPS" — provider fact verified in test mode, 2026-11-27, THI-1827).
//   The contact arrives via ProviderShipmentInput.senderContact (service
//   layer resolves the seller's VERIFIED account email; a deployment
//   default fills gaps) and withSenderContact() merges it here — the
//   buyer's destination address never carries contact fields.
// - GET /rates/{object_id} → one rate, same shape as in the shipment.
// - POST /transactions { rate, async: false } → the bought label:
//   status "SUCCESS", label_url (https, signed and expiring — stored as data
//   at purchase) and tracking_number. `rate` comes back as the rate id only,
//   so carrier, service and cost are read from GET /rates before buying.
//   Outcome taxonomy (THI-1756): status "ERROR" is a synchronous refusal —
//   nothing was bought — and maps to ProviderError so the §5.3 snapshot
//   re-quote fallback engages; QUEUED/unknown statuses and malformed SUCCESS
//   payloads stay plain terminal Errors (outcome unknown or money possibly
//   spent — no re-quote, see buyShippoLabel).
// - POST /tracks { carrier, tracking_number, metadata } → a TrackingStatus
//   object; there is NO tracker object/id (unlike EasyPost trk_…), so the
//   adapter synthesizes one deterministically via shippoTrackerId().
// - POST /refunds { transaction, async: false } → the refund record for an
//   UNUSED label (Shippo + carrier policy decide — a scanned label comes
//   back REJECTED; the refund covers postage + per-label fee). Statuses
//   QUEUED → PENDING (≤14 days) → ACCEPTED/REJECTED; GET /refunds/{id}
//   polls the same record (sweep reconciliation, label-void spec D1/D4).
//   Unrecognized status maps to the distinct `unknown` — never auto-advanced
//   to a terminal (explicit state machine lens, label-void spec D1).
// - GET /v2/addresses/validate (address fields as query parameters) → the
//   validation analysis. The REQUEST carries only street/city/zip/country —
//   never the buyer's name, never free text (data minimisation, same
//   discipline as the Sendcloud wire contract). The raw response body is
//   returned unparsed: mapping to verification outcomes happens in the
//   adapter per the spec's 6-row table (src/shipping/shippo-adapter.ts).
// - Webhooks: Stripe-style timestamped HMAC — signature header
//   `t=<unix-ts>,v1=<hex>`, signed payload `<ts>.<raw body>`, HMAC-SHA256
//   hex, timing-safe compare. No timestamp freshness window is documented
//   (rely on the ingest route's dedupe + transition guard).
//
// Privacy invariants (same discipline as easypost.ts / sendcloud.ts): raw
// provider responses never travel past this module's callers unmapped — the
// returned shapes carry domain fields only, and errors carry HTTP status +
// provider enum code, never body text or address values.
//
// Test mode (THI-1247/1248 constraint): this transport makes no live calls in
// this PR — it ships behind SHIPPING_PROVIDER=shippo which no activation has
// set yet; the deployment key arrives via the operator's secure channel at
// the activation step, and every documented behavior is frozen by tests at
// the fetch seam.

import crypto from "node:crypto";
import { envInt, envValue } from "./config.js";
import {
  ProviderError,
  TerminalProviderError,
  type BoughtLabel,
  type LabelRefund,
  type LabelRefundStatus,
  type ProviderAddress,
  type ProviderShipmentInput,
  type ShipmentRate,
} from "./shipping/provider.js";

export interface ShippoOptions {
  apiKey?: string; // default: SHIPPO_API_KEY (empty = unset, F1)
  baseUrl?: string;
  fetchImpl?: typeof fetch; // test seam
  /** Abort the request after this many ms. Unset → no transport-level
   *  timeout; callers pass `signal` where a deadline is required (order-time
   *  quoting, address verification). */
  timeoutMs?: number;
}

/** Domain-shaped address (matches ShippingAddress / the tool layer's
 *  from_address) — mapped to Shippo's street1/zip wire format here so no
 *  other layer needs to know the provider's field names. */
export interface ShippoAddressInput {
  name: string;
  line1: string;
  line2?: string;
  city: string;
  postalCode: string;
  country: string; // ISO 3166-1 alpha-2
  phone?: string;
  /** Sender email (address_from only — USPS sender_info_missing,
   *  THI-1827). Never set on the buyer's destination. */
  email?: string;
}

/** One quoted rate from a Shippo shipment (money is a decimal string at the
 *  API; carried as integer cents internally — never float math). */
export interface ShippoRate {
  id: string; // rate object_id — required by /transactions
  carrier: string; // rate.provider, e.g. "DHL Germany", "USPS"
  service: string; // servicelevel.name, e.g. "Paket National"
  costCents: number;
  currency: string; // ISO 4217
}

/** Shippo shipment after create — rates quoted, nothing bought yet. */
export interface ShippoShipment {
  id: string; // shipment object_id
  rates: ShippoRate[];
}

/** The bought label — exactly what the adapter persists on the order
 *  (carrier/tracking/tracker_id/label_url + the label_purchase snapshot).
 *  trackerId is SYNTHESIZED (Shippo has no tracker object — see
 *  shippoTrackerId below); carrier comes from the transaction's rate echo. */
export interface ShippoBoughtLabel {
  shipmentId: string;
  rateId: string;
  carrier: string;
  service: string;
  costCents: number;
  currency: string;
  labelUrl: string; // https-only, checked below (F16)
  trackerId: string; // synthesized — webhook resolution key (F4)
  trackingCode: string;
  /** The transaction's object_id — the void/refund endpoint keys on it
   *  (label-void spec D2). Optional: a SUCCESS payload missing it is still a
   *  usable label; the snapshot omits the key and lazy resolution recovers
   *  the id from the tracking code later. */
  transactionId?: string;
}

export interface ShippoTrackerRef {
  id: string; // synthesized — structurally identical to TrackerRef
}

/** Non-2xx Shippo response, with the provider's error code when present.
 *  A ProviderError (src/shipping/provider.ts) so service layers catch
 *  provider faults generically. */
export class ShippoError extends ProviderError {
  constructor(what: string, status: number, code?: string) {
    super(
      code ? `shippo ${what} failed: HTTP ${status} (${code})` : `shippo ${what} failed: HTTP ${status}`,
      status,
      code,
    );
    this.name = "ShippoError";
  }
}

/** Deterministic tracker id for a (carrier, tracking code) pair:
 *  `shippo:` + first 32 hex chars of sha256(carrier + "|" + tracking_code).
 *  Shippo's /tracks has no tracker object and track_updated webhooks carry
 *  no tracker id, so this is computed at registration AND at webhook ingest
 *  — identical both sides, which keeps orders.tracker_id resolution (F4)
 *  working. The `shippo:` prefix cannot collide with EasyPost `trk_…` ids
 *  under the UNIQUE constraint. Pure; no network. */
export function shippoTrackerId(carrier: string, trackingCode: string): string {
  return `shippo:${crypto.createHash("sha256").update(`${carrier}|${trackingCode}`).digest("hex").slice(0, 32)}`;
}

/** Signature header for the documented HMAC scheme. Shippo's docs surface it
 *  as the CGI-style `HTTP_SHIPPO_AUTH_SIGNATURE`; express lowercases header
 *  names, so the wire constant is the lowercased equivalent. Provisioning
 *  confirms the exact casing before production activation (spec open
 *  question) — it is isolated here so a confirmed change is a one-line edit.
 *  Test mode does not use HMAC verification (see the spec's activation
 *  posture: token/allowlist are acceptable for test only). */
export const SHIPPO_SIG_HEADER = "shippo-auth-signature";

/**
 * Timing-safe HMAC-SHA256 (hex) compare per the documented scheme:
 * header `t=<unix-ts>,v1=<hex>`, signed payload `<ts>.<raw body>`. Catches
 * the length-mismatch throw — both digests and header are attacker-controlled
 * lengths. No freshness window (spec open question; the ingest route's dedupe
 * and the order transition guard absorb replays).
 */
export function verifyShippoSignature(raw: Buffer, header: string, secret: string): boolean {
  try {
    const parts = header.trim().split(",").map((p) => p.trim());
    const t = parts.find((p) => p.startsWith("t="))?.slice(2);
    const v1 = parts.find((p) => p.startsWith("v1="))?.slice(3);
    if (!t || !v1 || !/^\d+$/.test(t)) return false;
    const digest = crypto.createHmac("sha256", secret).update(`${t}.`).update(raw).digest("hex");
    const provided = Buffer.from(v1.toLowerCase(), "utf8");
    const expected = Buffer.from(digest, "utf8");
    return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
  } catch {
    return false;
  }
}

/** POSTs JSON to the Shippo API and maps error responses onto ShippoError
 *  (provider error body: { detail?: string } or a code field — only the
 *  enum-ish code is carried; never the body text). */
async function shippoPostJson(
  path: string,
  body: unknown,
  opts: ShippoOptions,
  what: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return shippoRequest("POST", path, body, opts, what, signal);
}

/** GETs from the Shippo API (query-string parameters, no body). */
async function shippoGetJson(
  path: string,
  params: Record<string, string>,
  opts: ShippoOptions,
  what: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const query = new URLSearchParams(params).toString();
  return shippoRequest("GET", `${path}?${query}`, undefined, opts, what, signal);
}

async function shippoRequest(
  method: "GET" | "POST",
  path: string,
  body: unknown,
  opts: ShippoOptions,
  what: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const url = `${opts.baseUrl ?? "https://api.goshippo.com"}${path}`;
  const apiKey = opts.apiKey ?? envValue("SHIPPO_API_KEY");
  if (apiKey === undefined) throw new Error("shippo not configured"); // callers check first
  // Optional deadline via an AbortController fired by setTimeout (unref'd so
  // a hanging provider call never pins the process open). A caller-supplied
  // `signal` is forwarded verbatim when no transport timeout is set.
  let timer: NodeJS.Timeout | undefined;
  const controller = opts.timeoutMs === undefined ? undefined : new AbortController();
  if (controller && opts.timeoutMs) {
    timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    timer.unref();
  }
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      method,
      headers: {
        Authorization: `ShippoToken ${apiKey}`,
        "Content-Type": "application/json",
      },
      ...(method === "POST" && body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(controller ? { signal: controller.signal } : signal ? { signal } : {}),
    });
    if (!res.ok) {
      let code: string | undefined;
      try {
        const errBody = (await res.json()) as { detail?: string; code?: string };
        code = typeof errBody?.code === "string" ? errBody.code : undefined;
      } catch {
        // non-JSON error body — the status alone is the signal
      }
      throw new ShippoError(what, res.status, code);
    }
    return (await res.json()) as Record<string, unknown>;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function toWireAddress(a: ShippoAddressInput): Record<string, unknown> {
  return {
    name: a.name,
    street1: a.line1,
    ...(a.line2 ? { street2: a.line2 } : {}),
    city: a.city,
    zip: a.postalCode,
    country: a.country,
    ...(a.phone ? { phone: a.phone } : {}),
    ...(a.email ? { email: a.email } : {}),
  };
}

/** Merges the sender-of-record contact onto a COPY of the from-address
 *  (THI-1827): the contact email fills address_from.email; the contact phone
 *  fills address_from.phone ONLY when the address carries none (a
 *  seller-supplied phone is more specific than the deployment default).
 *  Undefined fields are omitted, never sent as empty strings. Pure. */
export function withSenderContact(
  address: ShippoAddressInput,
  contact?: { email?: string; phone?: string },
): ShippoAddressInput {
  return {
    ...address,
    ...(contact?.email ? { email: contact.email } : {}),
    ...(!address.phone && contact?.phone ? { phone: contact.phone } : {}),
  };
}

/** True for pickup-point-only services: quotable to a home address but NOT
 *  purchasable without a pickup-point selection (provider evidence:
 *  Colissimo "Point Retrait" → "Pickup point ID invalid", THI-1827). This
 *  deployment has no pickup-point purchase flow, so such a rate can never
 *  legally transition quote → purchase — the adapter filters it at quote
 *  time rather than offering a rate that would fail the buyer's paid
 *  shipping line. Pure. */
export function isPickupPointOnlyRate(rate: ShippoRate): boolean {
  return /retrait|pickup/i.test(rate.service);
}

/** "10.45" (decimal string) → 1045 cents; rounds, never float-drifts. */
function costCents(amount: string): number | undefined {
  const n = Number(amount);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : undefined;
}

function parseRate(raw: unknown): ShippoRate | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.object_id === "string" ? r.object_id : undefined;
  const carrier = typeof r.provider === "string" ? r.provider : undefined;
  const servicelevel = r.servicelevel as Record<string, unknown> | undefined;
  const service = servicelevel && typeof servicelevel.name === "string" ? servicelevel.name : undefined;
  if (!id || !carrier || !service) return null;
  const cents = typeof r.amount === "string" ? costCents(r.amount) : undefined;
  const currency = typeof r.currency === "string" ? r.currency : undefined;
  if (cents === undefined || !currency) return null;
  return { id, carrier, service, costCents: cents, currency };
}

/** Shippo parcels take metric units natively: mass_unit "g", distance_unit
 *  "cm". Dimensions arrive in mm — divide by 10, rounded to keep payloads
 *  stable. Weight must be positive (the caller's schema already enforces it;
 *  this is the adapter's defensive repeat). */
function toWireParcel(input: ProviderShipmentInput): Record<string, unknown> {
  if (!(input.weightGrams > 0)) {
    throw new Error("shippo shipment failed: weight_grams must be positive");
  }
  const parcel: Record<string, unknown> = {
    weight: input.weightGrams,
    mass_unit: "g",
  };
  if (input.dimensionsMm) {
    const cm = (mm: number): number => Math.round((mm / 10) * 10) / 10;
    parcel.length = cm(input.dimensionsMm.length);
    parcel.width = cm(input.dimensionsMm.width);
    parcel.height = cm(input.dimensionsMm.height);
    parcel.distance_unit = "cm";
  }
  return parcel;
}

/**
 * Creates a shipment and returns its quoted rates (no purchase happens
 * here). Returns null in degraded mode (key unset). `signal` bounds the
 * HTTP call — order-time quoting passes AbortSignal.timeout(
 * SHIPPING_QUOTE_TIMEOUT_MS) so a hanging provider can never hold the
 * caller's transaction; a timeout rejects (callers treat it as flat-mode
 * fallback).
 */
export async function createShippoShipment(
  input: ProviderShipmentInput,
  opts: ShippoOptions = {},
  signal?: AbortSignal,
): Promise<ShippoShipment | null> {
  const apiKey = opts.apiKey ?? envValue("SHIPPO_API_KEY");
  if (apiKey === undefined) return null;

  const body = await shippoPostJson(
    "/shipments",
    {
      address_from: toWireAddress(input.fromAddress),
      address_to: toWireAddress(input.toAddress),
      parcels: [toWireParcel(input)],
      async: false, // synchronous: rates are in the response
    },
    opts,
    "shipment creation",
    signal,
  );
  const id = typeof body.object_id === "string" ? body.object_id : undefined;
  // THI-2941: typed fault (2xx with unusable payload — status 0); quote path, no money at stake.
  if (!id) throw new ProviderError("shippo shipment creation failed: no shipment id", 0);
  const rates = Array.isArray(body.rates)
    ? body.rates.map(parseRate).filter((r): r is ShippoRate => r !== null)
    : [];
  return { id, rates };
}

/**
 * Buys the label for a previously created shipment — the one call that
 * spends money (`POST /transactions`). Returns null in degraded mode (key
 * unset). Throw taxonomy (THI-1756, explicit transaction-outcome classes):
 * - ShippoError: an HTTP-level provider rejection (non-2xx) — the request
 *   itself failed, nothing was bought.
 * - ProviderError (code "transaction_error"): the transaction answered with
 *   status "ERROR". That is the provider synchronously refusing the purchase
 *   — the HTTP request succeeded and NOTHING was bought (the transaction is
 *   only a record of the refusal), so the §5.3 snapshot re-quote fallback in
 *   buyQuoteModeLabel may safely engage. Plain ProviderError, not ShippoError:
 *   no HTTP request failed, and ShippoError's template would fabricate an
 *   "HTTP {status}" prefix.
 * - plain Error: QUEUED or unrecognized status, or a SUCCESS payload that is
 *   malformed (missing label_url / tracking_number) or carries a non-https
 *   label_url. Here the outcome is unknown (async completion still possible)
 *   or money may already have been spent, so NO re-quote — a second buy risks
 *   a double purchase. These are exceptional for async:false and must
 *   surface, not be swallowed.
 */
export async function buyShippoLabel(
  shipmentId: string,
  rateId: string,
  opts: ShippoOptions = {},
): Promise<ShippoBoughtLabel | null> {
  const apiKey = opts.apiKey ?? envValue("SHIPPO_API_KEY");
  if (apiKey === undefined) return null;

  // Read the rate first: the transaction only echoes its id, and anything that
  // can fail must fail before money is spent.
  const rate = parseRate(
    await shippoRequest("GET", `/rates/${encodeURIComponent(rateId)}`, undefined, opts, "rate lookup"),
  );
  if (!rate)
    // THI-2941: typed fault — the rate read happens BEFORE any purchase, so
    // nothing was spent and §5.3 re-quote is safe (message unchanged).
    throw new ProviderError("shippo label purchase failed: unreadable rate, nothing bought", 0);

  const body = await shippoPostJson(
    "/transactions",
    { rate: rateId, async: false },
    opts,
    "label purchase",
  );

  const status = typeof body.status === "string" ? body.status : undefined;
  const labelUrl = typeof body.label_url === "string" && body.label_url.length > 0 ? body.label_url : undefined;
  const trackingCode =
    typeof body.tracking_number === "string" && body.tracking_number.length > 0 ? body.tracking_number : undefined;

  // Transaction-outcome taxonomy (THI-1756, see the docstring): status
  // "ERROR" = the provider refused synchronously, nothing was bought —
  // ProviderError so §5.3 re-quote engages (message preserved verbatim from
  // the plain-Error era; status 200 is the truthful HTTP outcome of the
  // POST /transactions call, which succeeded). Every other non-SUCCESS or
  // malformed payload stays a plain terminal Error with no re-quote:
  // outcome unknown or money possibly spent — never risk a double purchase.
  if (status === "ERROR") {
    throw new ProviderError("shippo label purchase failed: transaction status ERROR", 200, "transaction_error");
  }
  if (status !== "SUCCESS" || !labelUrl || !trackingCode) {
    // THI-2941: outcome UNKNOWN (money possibly spent) — TerminalProviderError,
    // never a ProviderError (double-purchase guard, see the taxonomy above).
    // `status` is provider-controlled body text: allowlist it to a short
    // plain token (real Shippo statuses are uppercase words — VALIDATED,
    // TRANSIT) so no arbitrary response text rides into a persisted/surfaced
    // message.
    const safeStatus = status && /^[A-Za-z0-9_. -]{1,32}$/.test(status) ? status : "unknown";
    throw new TerminalProviderError(
      status === "SUCCESS"
        ? "shippo label purchase failed: incomplete success payload"
        : `shippo label purchase failed: ${status ? `transaction status ${safeStatus}` : "incomplete success payload"}`,
    );
  }
  // https-only, same discipline as the stored label_url (F16): a non-https
  // label URL from the provider is refused rather than passed through.
  // Label WAS bought — outcome-known-but-unusable, still terminal (above).
  if (!/^https:\/\//i.test(labelUrl)) {
    throw new TerminalProviderError("shippo label purchase failed: label_url is not https");
  }
  return {
    shipmentId,
    rateId,
    carrier: rate.carrier,
    service: rate.service,
    costCents: rate.costCents,
    currency: rate.currency,
    labelUrl,
    trackerId: shippoTrackerId(rate.carrier, trackingCode),
    trackingCode,
    ...(typeof body.object_id === "string" && body.object_id.length > 0 ? { transactionId: body.object_id } : {}),
  };
}

/** Refund-call deadline (label-void spec D1, THI-4120): every refund
 *  provider call is bounded by LABEL_REFUND_TIMEOUT_MS (default 30 000) via
 *  the house deadline mechanism in shippoRequest — equivalent to
 *  AbortSignal.timeout (timer-fired AbortController, unref'd so a hanging
 *  provider call never pins the process). An explicit opts.timeoutMs wins.
 *  The caller (PR3 service) owns claim-before-POST idempotency; a deadline
 *  abort leaves its claim crash-recoverable — transport-only, no retry or
 *  idempotency logic here. */
export const LABEL_REFUND_TIMEOUT_DEFAULT_MS = 30_000;

function refundOpts(opts: ShippoOptions): ShippoOptions {
  return opts.timeoutMs !== undefined
    ? opts
    : { ...opts, timeoutMs: envInt("LABEL_REFUND_TIMEOUT_MS", LABEL_REFUND_TIMEOUT_DEFAULT_MS) };
}

/** Shippo refund statuses → normalized (label-void spec D1). Case-insensitive
 *  (wire casing is UPPER). ANYTHING unrecognized — and a missing status —
 *  maps to the distinct `unknown`: never a terminal, the caller keeps
 *  polling/reconciling (explicit state machine lens). */
const SHIPPO_REFUND_STATUS_MAP: Readonly<Record<string, LabelRefundStatus>> = Object.freeze({
  queued: "queued",
  pending: "pending",
  accepted: "accepted",
  rejected: "rejected",
});

/** Maps a Shippo refund object onto the domain shape (privacy invariant: the
 *  raw body never travels past the transport). Unreadable body (no
 *  object_id) is the THI-2941 typed fault — status 0, message is a server
 *  constant; the caller's claim stays crash-recoverable and the sweep
 *  re-POSTs within bounds (label-void spec D3b). */
function parseShippoRefund(body: Record<string, unknown>, what: string): LabelRefund {
  const refundId = typeof body.object_id === "string" ? body.object_id : undefined;
  if (!refundId) throw new ProviderError(`shippo ${what} failed: unreadable refund object`, 0);
  const raw = typeof body.status === "string" ? body.status.toLowerCase() : undefined;
  const status: LabelRefundStatus = (raw && SHIPPO_REFUND_STATUS_MAP[raw]) || "unknown";
  const transactionId = typeof body.transaction === "string" ? body.transaction : undefined;
  return { refundId, status, ...(transactionId ? { transactionId } : {}) };
}

/**
 * Refunds a previously bought label: `POST /refunds { transaction, async:
 * false }` (label-void spec D1, THI-4120). Only unused labels qualify —
 * Shippo/carrier policy decides; a scanned label comes back REJECTED, which
 * the caller records and the sweep alerts (fail-visible, never silent).
 * Returns null in degraded mode (key unset).
 *
 * Transport-only: no idempotency or claim logic here (the claim-before-POST
 * registry is the caller's, label-void spec D3b) and no DB locks — any throw
 * leaves the caller's claim in its crash-recoverable state. See
 * refundOpts for the deadline.
 */
export async function refundShippoLabel(
  transactionId: string,
  opts: ShippoOptions = {},
): Promise<LabelRefund | null> {
  const apiKey = opts.apiKey ?? envValue("SHIPPO_API_KEY");
  if (apiKey === undefined) return null;
  const body = await shippoPostJson(
    "/refunds",
    { transaction: transactionId, async: false },
    refundOpts(opts),
    "label refund",
  );
  return parseShippoRefund(body, "label refund");
}

/**
 * Label-void scan-guard live poll (spec D3 guard 3): GET
 * /tracks/{carrier}/{tracking_number} for the CURRENT tracking code, right
 * before a refund claim. True when the carrier reports evidence beyond
 * pre-transit (TRANSIT / DELIVERED / RETURNED / FAILURE — the package entered
 * the network, so postage is owed); false on PRE_TRANSIT/UNKNOWN; null in
 * degraded mode (key unset). Throws on transport faults — the caller treats
 * ANY throw as "no evidence": the state machine remains the scan oracle (R4)
 * and the webhook path stays authoritative; this poll only shrinks the
 * webhook-latency window. Never fabricates a status or touches order_events.
 */
export async function shippoTrackHasScanEvidence(
  carrier: string,
  trackingCode: string,
  opts: ShippoOptions = {},
): Promise<boolean | null> {
  const apiKey = opts.apiKey ?? envValue("SHIPPO_API_KEY");
  if (apiKey === undefined) return null;
  const body = await shippoRequest(
    "GET",
    `/tracks/${encodeURIComponent(carrier)}/${encodeURIComponent(trackingCode)}`,
    undefined,
    refundOpts(opts),
    "tracker poll",
  );
  // Only the normalized evidence flag leaves this module — the raw response
  // (address + carrier PII of the track object) never travels past here.
  const status = String(
    (body as { tracking_status?: { status?: unknown } }).tracking_status?.status ?? "",
  ).toLowerCase();
  return status === "transit" || status === "delivered" || status === "returned" || status === "failure";
}

/**
 * Polls a refund's current status: `GET /refunds/{id}` (label-void spec D1 —
 * sweep rule 13 reconciliation). Same mapping and deadline as
 * refundShippoLabel; null in degraded mode (key unset).
 */
export async function getShippoRefund(
  refundId: string,
  opts: ShippoOptions = {},
): Promise<LabelRefund | null> {
  const apiKey = opts.apiKey ?? envValue("SHIPPO_API_KEY");
  if (apiKey === undefined) return null;
  const body = await shippoRequest(
    "GET",
    `/refunds/${encodeURIComponent(refundId)}`,
    undefined,
    refundOpts(opts),
    "refund lookup",
  );
  return parseShippoRefund(body, "refund lookup");
}

/**
 * Registers an external (own-carrier) tracking code: `POST /tracks
 * {carrier, tracking_number, metadata}` — best-effort automation for codes
 * Shippo did not mint itself (Shippo auto-tracks labels bought through
 * Shippo). Requires an account-level webhook subscription to exist; the
 * response is a TrackingStatus object with NO tracker id, so the caller's
 * tracker id is the deterministic synthesis. metadata is Shippo's
 * provider-native correlation echo ("thingery:{order_id}"). Returns null in
 * degraded mode; throws on a non-2xx or a non-object response — callers
 * treat registration as best-effort (non-fatal).
 */
export async function createShippoTracker(
  carrier: string,
  trackingCode: string,
  metadata?: string,
  opts: ShippoOptions = {},
): Promise<ShippoTrackerRef | null> {
  const apiKey = opts.apiKey ?? envValue("SHIPPO_API_KEY");
  if (apiKey === undefined) return null;

  const body = await shippoPostJson(
    "/tracks",
    { carrier, tracking_number: trackingCode, ...(metadata ? { metadata } : {}) },
    opts,
    "tracker registration",
  );
  // The response is a TrackingStatus (carrier/tracking_number echo + status).
  // Only the object shape is asserted; nothing from it is stored (the id is
  // synthesized and the order already carries the code).
  if (typeof body !== "object" || body === null)
    // THI-2941: typed fault (2xx with unusable payload — status 0); best-effort
    // path, callers event-log err.message only.
    throw new ProviderError("shippo tracker registration failed: malformed response", 0);
  return { id: shippoTrackerId(carrier, trackingCode) };
}

/** The subset of address fields the validate endpoint accepts — typed fields
 *  only, never the name (see validateShippoAddressRaw). */
export type ShippoValidateInput = Pick<
  ShippoAddressInput,
  "line1" | "line2" | "city" | "postalCode" | "country"
>;

/**
 * GET /v2/addresses/validate — the RAW validation response, mapped nowhere:
 * the adapter owns the 6-row outcome mapping (spec table) so the wire shape
 * has exactly one interpreter. The query carries street/city/zip/country
 * ONLY, in the v2 field names — address_line_1/address_line_2/city_locality/
 * postal_code/country_code — never the name (data minimisation). The v2
 * endpoint 422s ("Field required") on the v1 spellings, so any regression
 * here fails every validation (failure-open not_checked downstream).
 * Recorded against the Shippo TEST API 2026-12-02. Throws on network/HTTP
 * problems; callers treat ANY throw as not_checked (failure-open).
 */
export async function validateShippoAddressRaw(
  input: ShippoValidateInput,
  opts: ShippoOptions = {},
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const params: Record<string, string> = {
    address_line_1: input.line1,
    city_locality: input.city,
    postal_code: input.postalCode,
    country_code: input.country,
  };
  if (input.line2) params.address_line_2 = input.line2;
  return shippoGetJson("/v2/addresses/validate", params, opts, "address validation", signal);
}

// ---------------------------------------------------------------------------
// Transaction lookup for legacy-snapshot lazy resolution (label-void spec D2)
// ---------------------------------------------------------------------------

/** Upper page bound for findShippoTransaction's account scan. The account's
 *  transaction list is paginated oldest-first; a legacy snapshot to resolve is
 *  recent by construction (bought_at within the order's life), so 3 pages of
 *  100 bound the scan while keeping the cost flat (≤3 list calls + ≤3 rate
 *  reads for tracking-matched candidates). */
export const MAX_TRANSACTION_SCAN_PAGES = 3;

/** One transaction from the account's list — only what carrier classification
 *  needs; raw provider response fields never leave this module. */
export interface ShippoTransactionRef {
  transactionId: string;
  trackingNumber: string;
  rateId: string;
}

function parseTransactionRef(raw: unknown): ShippoTransactionRef | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as Record<string, unknown>;
  const transactionId = typeof t.object_id === "string" ? t.object_id : undefined;
  const trackingNumber = typeof t.tracking_number === "string" ? t.tracking_number : undefined;
  const rateId = typeof t.rate === "string" ? t.rate : undefined;
  return transactionId && trackingNumber && rateId ? { transactionId, trackingNumber, rateId } : null;
}

/**
 * Scans the account's `GET /transactions` for the transaction that minted
 * `trackingCode` and classifies it by carrier — the lazy resolution of legacy
 * label_purchase snapshots that predate the `provider`/`transaction_id` keys
 * (label-void spec D2/R5). Exact tracking_code AND carrier match (the rate is
 * read per tracking-matched candidate, bounded at one read per candidate
 * page hit) so a re-used tracking code from another carrier cannot
 * misclassify. Returns the transaction id, or null on a bounded miss (the
 * caller negative-caches it). Throws on transport/HTTP errors — an error is
 * NOT a miss; the caller must not negative-cache an unresolved scan. List
 * params (`results`/`page`) are the wire-freeze surface at provisioning
 * (THI-1827 precedent). GET /transactions is account-scoped by the auth
 * token, so any hit IS the platform's own transaction (spec D3 guard 2).
 */
export async function findShippoTransaction(
  carrier: string,
  trackingCode: string,
  opts: ShippoOptions = {},
): Promise<string | null> {
  const apiKey = opts.apiKey ?? envValue("SHIPPO_API_KEY");
  if (apiKey === undefined) return null; // degraded mode — caller decides
  let rateReads = 0;
  for (let page = 1; page <= MAX_TRANSACTION_SCAN_PAGES; page++) {
    const body = await shippoGetJson(
      "/transactions",
      { results: "100", page: String(page) },
      opts,
      "transaction lookup",
    );
    const results = Array.isArray(body.results) ? body.results : [];
    for (const raw of results) {
      const ref = parseTransactionRef(raw);
      if (!ref || ref.trackingNumber !== trackingCode) continue;
      if (rateReads >= MAX_TRANSACTION_SCAN_PAGES) break; // bounded carrier checks
      rateReads++;
      const rate = parseRate(await shippoRequest("GET", `/rates/${encodeURIComponent(ref.rateId)}`, undefined, opts, "rate lookup"));
      if (rate?.carrier === carrier) return ref.transactionId;
    }
  }
  return null;
}
