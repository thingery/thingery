// Label-void service (spec docs/specs/label-void-refund.md rev 10, D0–D3;
// THI-4122 PR3). The single enforcement point for voiding a provider-bought
// label: MCP `void_label`, web chat `void_label`, admin route (D5, PR5), the
// carrier-webhook hook (D4, PR4) and sweep rule 13 (PR4) compose on these
// primitives — never on private copies. Shippo-only in v1 (D1); EasyPost and
// manual-tracking labels refuse `provider_unsupported` (R8) / stay untouched.
//
// Guards run in spec order; every refusal is an OrderFlowError with a stable
// code: invalid_transition, label_scanned, refund_already_requested,
// provider_unsupported, void_rate_limited, not_found. The state machine is
// the sole scan oracle (R4): a live tracker poll only shrinks the webhook
// latency window — order_events are never consulted.

import { pool } from "./db.js";
import { envInt, orderFlowConfig } from "./config.js";
import { applyTransition, type OrderRow } from "./orders.js";
import { OrderFlowError } from "./order-flow.js";
import { getShippingProvider } from "./shipping/registry.js";
import { resolveLabelProvider } from "./fulfillment.js";
import { shippoTrackHasScanEvidence } from "./shippo.js";
import { planAccountNotification } from "./notify/items.js";
import { planOperatorAlert } from "./notify/operator.js";
import type { LabelRefund } from "./shipping/provider.js";

/** D3b/R3: a claimable refund slot is retried at most MAX_REFUND_ATTEMPTS
 *  times; the final failure strands it as an operator alert (rule 13, PR4). */
export const MAX_REFUND_ATTEMPTS = 3;

/** D3d: per-account void attempts per UTC day, in-process (§8 accepted:
 *  resets on restart; the state machine, not the limiter, is the authority).
 *  THI-4095 rationale: the buyer-side void on own-purchase orders is the
 *  harassment vector — bound it. The bound is read per call so tests can
 *  lower it via LABEL_VOID_DAILY_LIMIT. */
export const VOID_DAILY_LIMIT_DEFAULT = 10;
const voidAttempts = new Map<string, { day: string; count: number }>();

function voidRateLimited(accountId: string): boolean {
  const limit = envInt("LABEL_VOID_DAILY_LIMIT", VOID_DAILY_LIMIT_DEFAULT);
  const day = new Date().toISOString().slice(0, 10); // UTC day key
  const cur = voidAttempts.get(accountId);
  if (!cur || cur.day !== day) {
    voidAttempts.set(accountId, { day, count: 1 });
    return false;
  }
  cur.count += 1;
  return cur.count > limit;
}

/** Test isolation: clears the in-process void limiter (§8 scope). */
export function __resetVoidLimiterForTests(): void {
  voidAttempts.clear();
}

export type LabelVoidActorType = "buyer" | "seller" | "admin"; // admin → D5 (PR5)

interface LabelRefundEntry {
  status: string;
  source: string;
  claimed_at: string;
  attempts: number;
  refund_id?: string | null;
  updated_at?: string;
}

interface LabelHistory {
  refunds?: Record<string, LabelRefundEntry>;
  voided?: Record<string, unknown>[];
}

export interface LabelVoidResult {
  order: OrderRow;
  /** The refund POST outcome — or the still-open `claiming` entry on a
   *  degraded/failed POST. Visible, never silently dropped; rule 13
   *  reconciles open claims. */
  refund: { refund_id?: string | null; status: string };
}

export interface ClaimedRefundSlot {
  entry: LabelRefundEntry;
  /** The full post-claim label_history — the transition sets must archive
   *  from THIS snapshot, not from an earlier read (the claim is the freshest
   *  committed registry state). */
  history: LabelHistory;
}

/** R3+R7 normative CAS: claim the refunds[tid] slot for this order BEFORE the
 *  POST — one conditional UPDATE, winner-take-all, attempts computed from the
 *  row pre-image, no DB lock held across the provider call. 0 rows updated =
 *  lost race or non-claimable entry → null (caller refuses
 *  refund_already_requested). */
export async function claimRefundSlot(
  orderId: string,
  transactionId: string,
  source: string,
): Promise<ClaimedRefundSlot | null> {
  const { rows } = await pool.query<{ label_history: LabelHistory }>(
    // NOTE: PG16 jsonb_set does NOT descend into a missing parent, so the
    // 'refunds' map is materialized first (two-step nest), then the child is
    // written — attempts come from the row pre-image (spec D3b SQL).
    `UPDATE orders SET label_history = jsonb_set(
         COALESCE(label_history, '{}'::jsonb), '{refunds}',
         jsonb_set(COALESCE(label_history->'refunds', '{}'::jsonb), ARRAY[$2::text],
           jsonb_build_object(
             'status', 'claiming', 'source', $3::text,
             'claimed_at', to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'attempts', COALESCE((label_history->'refunds'->$2->>'attempts')::int, 0) + 1),
           true),
       true)
       WHERE id = $1
         AND (label_history->'refunds'->$2 IS NULL
              OR (label_history->'refunds'->$2->>'status' IN ('rejected', 'unknown')
                  AND (label_history->'refunds'->$2->>'attempts')::int < $4))
       RETURNING label_history`,
    [orderId, transactionId, source, MAX_REFUND_ATTEMPTS],
  );
  // The WHERE clause IS the claim predicate (absent, or rejected/unknown
  // with attempts left); a winning row returns its fresh `claiming` entry.
  if (rows.length === 0) return null;
  const history = rows[0].label_history ?? {};
  const entry = history.refunds?.[transactionId];
  if (!entry) return null;
  return { entry, history };
}

/** Settle-guard status classes (THI-5261 F3 residue): every registry writer
 *  is status-guarded, and the settle is no exception. POST settles own a
 *  fresh `claiming` entry (default); the rule-13 poll arm advances a
 *  `queued`/`pending` entry on a terminal carrier verdict — hence
 *  settle-only-from-NON-terminal. A terminal entry (`accepted`, `rejected`,
 *  `unknown`) is never settled-over: under a genuine concurrent retry
 *  (multi-instance scale-out), the strand loser's `unknown` + terminal alert
 *  must stay durable instead of being resurrected by a late winner's
 *  settle. A missing entry also refuses (NULL = ANY → no match): the claim
 *  always creates it before any POST, so absence means a lost race. */
export const NON_TERMINAL_REFUND_STATUSES = ["claiming", "queued", "pending"] as const;

/** R3 settle: merge the POST outcome into the claimed entry (atomic concat,
 *  preserves source/claimed_at/attempts; refund_id only written when the
 *  provider returned one). Wire error / degraded null → status stays
 *  `claiming` with updated_at refreshed — crash-recoverable by rule 13.
 *  CAS (THI-5261 F3 residue): the UPDATE applies ONLY when the entry's
 *  current status is in `allowFrom` (default: `claiming`); returns whether
 *  it applied — false = the entry moved or is terminal, the patch is
 *  discarded (reconcile-never-recreate), and the caller must not raise
 *  follow-on alerts from a lost race. */
export async function settleRefundEntry(
  orderId: string,
  transactionId: string,
  refund: LabelRefund | null,
  allowFrom: readonly string[] = ["claiming"],
): Promise<boolean> {
  const patch: Record<string, unknown> = {
    status: refund?.status ?? "claiming",
    updated_at: new Date().toISOString(),
  };
  if (refund) patch.refund_id = refund.refundId;
  // Two-step nest for the same PG16 jsonb_set parent-creation quirk as the
  // claim above: materialize the refunds map, then merge the patch in. The
  // WHERE clause IS the settle predicate — a concurrent strand/terminal
  // move between this writer's claim/POST and its settle wins.
  const { rowCount } = await pool.query(
    `UPDATE orders SET label_history = jsonb_set(
         jsonb_set(COALESCE(label_history, '{}'::jsonb), '{refunds}',
                   COALESCE(label_history->'refunds', '{}'::jsonb), true),
         ARRAY['refunds', $2::text],
         COALESCE(label_history->'refunds'->$2, '{}'::jsonb) || $3::jsonb, true)
       WHERE id = $1
         AND label_history->'refunds'->$2->>'status' = ANY($4::text[])`,
    [orderId, transactionId, JSON.stringify(patch), allowFrom],
  );
  return (rowCount ?? 0) > 0;
}

/** §5 derived refund status for get_order — seller-only, keyed on the CURRENT
 *  label's registry entry (R7). Post-void the snapshot is NULL (R1) → "none"
 *  (the entry belongs to a superseded label; audit reads label_history).
 *  `claiming` is internal — surfaced as pending (an attempt is in flight). */
export function deriveRefundStatus(order: OrderRow, viewerId: string): "none" | string {
  if (viewerId !== order.seller_id) return "none";
  const tid = (order.label_purchase as { transaction_id?: string } | null)?.transaction_id;
  if (!tid) return "none";
  const entry = (order.label_history as LabelHistory | null)?.refunds?.[tid];
  if (!entry) return "none";
  return entry.status === "claiming" ? "pending" : entry.status;
}

/** Void one provider-bought label (guards 1–4 in spec order) and move the
 *  order label_issued → sold (#5c, trigger label_voided): carrier/tracking/
 *  tracker/label_url cleared, label_purchase NULLed (R1), the full superseded
 *  snapshot + its registry record archived into label_history.voided[] inside
 *  the transition sets (atomic with the status change). The refund is claimed
 *  (CAS) before the POST and settled after it; a wire error leaves the claim
 *  open for rule 13. The buyer/seller role is derived from the row (the
 *  caller is just an account); `asAdmin` is the D5 admin bypass (PR5). */
export async function voidLabel(
  orderId: string,
  accountId: string,
  opts: { asAdmin?: boolean } = {},
): Promise<LabelVoidResult> {

  // D3d rate limit — per-account, per UTC day, counts attempts.
  const limit = envInt("LABEL_VOID_DAILY_LIMIT", VOID_DAILY_LIMIT_DEFAULT);
  if (voidRateLimited(accountId)) {
    throw new OrderFlowError(
      "void_rate_limited",
      `void_label: daily limit reached (${limit} per account). Try again later.`,
    );
  }

  // Guard 1 — party scope, derived from the row. Unknown or foreign order
  // → not_found (no leak). Admin callers (D5) skip ownership but share every
  // other guard through this same function body.
  const current = (await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
  if (!current) throw new OrderFlowError("not_found", "Order not found.");
  let actorType: LabelVoidActorType;
  if (opts.asAdmin) {
    actorType = "admin";
  } else if (current.seller_id === accountId) {
    actorType = "seller";
  } else if (current.buyer_id === accountId) {
    actorType = "buyer";
  } else {
    throw new OrderFlowError("not_found", "Order not found.");
  }

  // #5c only applies from label_issued — anything else is refused by the
  // state machine (invalid_transition), including orders already voided.
  if (current.status !== "label_issued") {
    throw new OrderFlowError(
      "invalid_transition",
      `void_label: order is ${current.status}, not label_issued — there is no live platform-bought label to void.`,
    );
  }

  // Guard 2 — provider classification, R8 null gate FIRST (zero provider
  // calls on manual-tracking or post-void rows), then lazy classification.
  if (current.label_purchase === null) {
    throw new OrderFlowError(
      "provider_unsupported",
      "void_label: this label was not bought through the platform — it cannot be voided here.",
    );
  }
  if ((await resolveLabelProvider(current)) !== "shippo") {
    throw new OrderFlowError(
      "provider_unsupported",
      "void_label: label voids are Shippo-only in this deployment — this label's provider does not support refunds.",
    );
  }
  // Re-read: lazy resolution may have just written transaction_id + provider.
  const order = (await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [orderId])).rows[0];
  const snapshot = order.label_purchase as { transaction_id?: string } | null;
  if (!snapshot?.transaction_id) {
    throw new OrderFlowError(
      "provider_unsupported",
      "void_label: the label's provider transaction could not be identified — it cannot be refunded.",
    );
  }

  // Guard 3 — scan guard (R4): the state machine already proves the order is
  // still label_issued. Best-effort live tracker poll on the CURRENT tracking
  // code only shrinks the webhook-latency window; any poll error proceeds
  // (the webhook / #10 remains the oracle; rule 13 catches late rejects).
  if (order.carrier && order.tracking_code) {
    let scanned: boolean | null = null;
    try {
      scanned = await shippoTrackHasScanEvidence(order.carrier, order.tracking_code);
    } catch {
      scanned = null; // degraded poll — proceed, webhook is the oracle
    }
    if (scanned) {
      throw new OrderFlowError(
        "label_scanned",
        "void_label: the carrier already scanned this label — postage was used and cannot be refunded.",
      );
    }
  }

  // Guard 4 — claim-before-POST (R3+R7). Loser → refund_already_requested;
  // no lock is held across the provider call below.
  const claim = await claimRefundSlot(order.id, snapshot.transaction_id, actorType);
  if (!claim) {
    throw new OrderFlowError(
      "refund_already_requested",
      "void_label: a refund for this label is already requested or exhausted its retry budget.",
    );
  }
  // The archive + #5c sets build on the post-claim registry snapshot (the
  // claim is the freshest committed state; the pre-claim read above predates
  // the claim INSERT and must not be reused).
  const prior = claim.history;

  // R1 — #5c transition: clear the label columns, NULL label_purchase, and
  // archive the superseded snapshot + its registry record into voided[] in
  // the same sets (atomic with the status change). refunds[] is preserved for
  // rule-13 reconciliation and audit. The dedupe key is transaction-qualified
  // so void→re-buy→void (R7 loop) never collides.
  const superseded = {
    ...snapshot,
    voided_at: new Date().toISOString(),
    voided_by: accountId,
    refund: claim.entry,
  };
  let next: OrderRow;
  try {
    next = await applyTransition({
      orderId,
      trigger: "label_voided",
      actor: { type: actorType, id: accountId },
      reason: "label voided — refund claimed",
      dedupeKey: `label_void:${orderId}:${snapshot.transaction_id}`,
      payload: { transaction_id: snapshot.transaction_id, carrier: order.carrier, cost_cents: (snapshot as { cost_cents?: number }).cost_cents ?? null },
      sets: {
        carrier: null, tracking_code: null, tracker_id: null, label_url: null,
        label_purchase: null,
        label_history: { ...prior, voided: [...(prior.voided ?? []), superseded] },
      },
    });
  } catch {
    // A #10/#11/#9c raced between claim and transition: the void did not
    // happen, so no refund is POSTed. The open `claiming` entry is visible
    // and rule 13 reconciles it (REJECTED → alert). Not a silent drop.
    throw new OrderFlowError(
      "invalid_transition",
      "void_label: the order changed state concurrently — nothing was voided; the refund claim will be reconciled.",
    );
  }

  // POST the refund (claim already committed; no DB lock held) and settle.
  const provider = getShippingProvider(orderFlowConfig());
  let refund: LabelRefund | null = null;
  if (provider.id !== "shippo") {
    // Config drift (label classified Shippo, deployment switched providers):
    // keep the claim open — rule 13 reconciles once a Shippo key is present.
    await settleRefundEntry(orderId, snapshot.transaction_id, null);
  } else {
    try {
      refund = await provider.refundLabel(snapshot.transaction_id);
      await settleRefundEntry(orderId, snapshot.transaction_id, refund);
    } catch {
      refund = null; // wire error — entry stays claiming, visible, rule 13
      await settleRefundEntry(orderId, snapshot.transaction_id, null);
    }
  }

  // D3c — counterpart notification (deadlineWarning pattern + dedupe),
  // best-effort: a voided label means the sender must re-buy before shipping.
  const otherParty = actorType === "buyer" ? "seller" : "buyer";
  try {
    const email = (
      await pool.query<{ email: string | null }>("SELECT email FROM sellers WHERE id = $1", [
        otherParty === "seller" ? order.seller_id : order.buyer_id,
      ])
    ).rows[0]?.email ?? null;
    const title = (
      await pool.query<{ title: string | null }>("SELECT title FROM items WHERE id = $1", [order.item_id])
    ).rows[0]?.title ?? "your item";
    await planAccountNotification({
      recipientId: otherParty === "seller" ? order.seller_id : order.buyer_id,
      toEmail: email,
      eventType: `${otherParty}.label_voided`,
      role: otherParty,
      subject: "The shipping label on one of your orders was voided — Thingery",
      payload: {
        item_title: title,
        item_id: order.item_id,
        order_id: orderId,
        order_status: next.status,
      },
      dedupeKey: `notify:label_voided:${orderId}`,
    });
  } catch (err) {
    console.error(`[label-void] counterpart notification failed for order ${orderId} (non-fatal):`, err);
  }

  return {
    order: next,
    refund: { refund_id: refund?.refundId ?? null, status: refund?.status ?? "claiming" },
  };
}

// --- D4 (THI-4123 PR4): cancel/refund hook + rule-13 reconciliation -------
// The registry primitives above are the single namespace (R3/R7); these are
// the remaining entry points: the label_issued-exit hook (#11/#11b/#9c/#9d +
// the #6c follow-up, THI-4099) and the sweep's bounded recovery. Fail-visible
// (R7): the caller's committed transition is never blocked or rolled back —
// order_event + the rule-13 operator channel make unrecovered postage loud.

const pgTimestamp = `to_char(now() AT TIME ZONE 'utc','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

async function readRefundEntry(orderId: string, transactionId: string): Promise<LabelRefundEntry | null> {
  const { rows } = await pool.query<{ entry: LabelRefundEntry | null }>(
    "SELECT label_history->'refunds'->$2::text AS entry FROM orders WHERE id = $1",
    [orderId, transactionId],
  );
  return rows[0]?.entry ?? null;
}

/** Rule-13 channel: console floor + deduped operator alert
 *  (`label_refund_failed`, templates.ts registered). Best-effort — never
 *  throws into a cancel/confirm/sweep path over an alert. */
export async function labelRefundAlert(ref: string, subject: string, lines: string[]): Promise<void> {
  console.error(`[label-refund] ${subject} — ${lines.join(" | ")}`);
  await planOperatorAlert({
    kind: "label_refund_failed",
    ref,
    subject,
    payload: { title: subject, lines },
  }).catch(() => undefined);
}

/** D4/R7 fail-visible refusal record: order_event `label_refund_refused`
 *  (dedupe per order+label → at-most-once) + one rule-13 alert per
 *  (order, label). The cancel/confirm path always proceeds. */
export async function recordRefundRefusal(
  orderId: string,
  transactionId: string | null,
  reason: string,
  source: string,
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO order_events (order_id, event_type, actor_type, reason, payload, dedupe_key)
       VALUES ($1, 'label_refund_refused', 'system', $2, $3::jsonb, $4)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [orderId, `label refund refused: ${reason}`,
        JSON.stringify({ transaction_id: transactionId, source, reason }),
        `label_refund_refused:${orderId}:${transactionId ?? "none"}`],
    );
  } catch {
    // Event insert raced a lock/truncate — the alert below still fires.
  }
  await labelRefundAlert(
    `labelrefundrefused:${orderId}:${transactionId ?? "none"}`,
    `Label refund refused on order ${orderId} — postage may be unrecovered`,
    [`Order: ${orderId}`, `Transaction: ${transactionId ?? "unknown"}`, `Reason: ${reason}`, `Source: ${source}`,
      "Action: the order transition proceeded untouched; a live registry entry stays rule-13-reconcilable, a terminal one needs a manual carrier refund"],
  );
}

/** Terminal-failure alert (D3b point 4 / rule 13): REJECTED with the budget
 *  spent, or a claim stranded `unknown` — one `label_refund_rejected` event
 *  + one rule-13 alert per (order, label). The guarded `alerted_at` write
 *  (first writer wins) keeps the sweep's candidate set clean. */
export async function raiseRefundFailureAlert(
  orderId: string,
  transactionId: string,
  finalStatus: "rejected" | "unknown",
  attempts: number,
): Promise<void> {
  const marked = await pool.query(
    `UPDATE orders SET label_history = jsonb_set(COALESCE(label_history,'{}'::jsonb), ARRAY['refunds',$2::text],
       COALESCE(label_history->'refunds'->$2,'{}'::jsonb) || jsonb_build_object('alerted_at', ${pgTimestamp}), true)
     WHERE id = $1
       AND label_history->'refunds'->$2->>'status' IN ('rejected','unknown')
       AND (label_history->'refunds'->$2->>'alerted_at') IS NULL`,
    [orderId, transactionId],
  );
  if (marked.rowCount === 0) return; // already alerted (or entry moved) — at-most-once
  await pool.query(
    `INSERT INTO order_events (order_id, event_type, actor_type, reason, payload, dedupe_key)
     VALUES ($1, 'label_refund_rejected', 'system', $2, $3::jsonb, $4)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [orderId, `carrier refund not recovered (status ${finalStatus}, ${attempts} POST attempt(s))`,
      JSON.stringify({ transaction_id: transactionId, final_status: finalStatus, attempts, source: "rule13" }),
      `label_refund_rejected:${orderId}:${transactionId}`],
  );
  await labelRefundAlert(
    `labelrefund:${orderId}:${transactionId}`,
    `Carrier refund not recovered on order ${orderId}`,
    [`Order: ${orderId}`, `Transaction: ${transactionId}`, `Final status: ${finalStatus} after ${attempts} POST attempt(s)`,
      "Action: reconcile with the carrier manually — the claim predicate refuses further POSTs (MAX_REFUND_ATTEMPTS spent)"],
  );
}

/** Rule 13: strand a recovery-exhausted claim as `unknown` — the refund may
 *  or may not exist at the carrier: never auto-advance, never recreate. */
export async function strandRefundUnknown(orderId: string, transactionId: string, attempts: number): Promise<void> {
  await pool.query(
    `UPDATE orders SET label_history = jsonb_set(COALESCE(label_history,'{}'::jsonb), ARRAY['refunds',$2::text],
       COALESCE(label_history->'refunds'->$2,'{}'::jsonb) || jsonb_build_object('status','unknown','updated_at', ${pgTimestamp}), true)
     WHERE id = $1 AND label_history->'refunds'->$2->>'status' = 'claiming'
       AND (label_history->'refunds'->$2->>'attempts')::int >= $3`,
    [orderId, transactionId, MAX_REFUND_ATTEMPTS],
  );
  await raiseRefundFailureAlert(orderId, transactionId, "unknown", attempts);
}

/** Rule 13 (THI-5250 F1): strand an UNPOLLABLE queued/pending entry — a
 *  degraded provider settle left it non-terminal with NO refund_id, so it
 *  can be neither verified (nothing to poll) nor safely re-POSTed (double-
 *  refund risk) at the carrier. The recovery-exhausted guard above never
 *  matches these entries, so without this transition they would sit
 *  unalerted in the rule-13 candidate set forever (Fail Securely). Status-
 *  guarded UPDATE (reconcile-never-recreate), then the usual guarded
 *  terminal alert — same strand-then-alert shape as strandRefundUnknown. */
export async function strandUnpollableRefund(orderId: string, transactionId: string, attempts: number): Promise<void> {
  await pool.query(
    `UPDATE orders SET label_history = jsonb_set(COALESCE(label_history,'{}'::jsonb), ARRAY['refunds',$2::text],
       COALESCE(label_history->'refunds'->$2,'{}'::jsonb) || jsonb_build_object('status','unknown','updated_at', ${pgTimestamp}), true)
     WHERE id = $1 AND label_history->'refunds'->$2->>'status' IN ('queued','pending')`,
    [orderId, transactionId],
  );
  await raiseRefundFailureAlert(orderId, transactionId, "unknown", attempts);
}

/** POST one claimed entry and settle its outcome — shared by claimAndRefund
 *  (D4 hook) and retryRefundEntry (rule 13). No DB lock held across the call
 *  (house rule); wire error → stays `claiming` (crash-recoverable, rule 13);
 *  config drift keeps the claim open until a Shippo key exists again. A
 *  REJECTED settle with the budget spent raises the terminal alert. */
async function postAndSettle(
  orderId: string,
  transactionId: string,
  attempts: number,
): Promise<{ status: string; refund_id: string | null }> {
  const provider = getShippingProvider(orderFlowConfig());
  let refund: LabelRefund | null = null;
  if (provider.id === "shippo" && provider.isConfigured()) {
    try {
      refund = await provider.refundLabel(transactionId);
    } catch {
      refund = null; // wire error — entry stays claiming, rule 13 recovers
    }
  }
  // The settle is status-CAS'd (THI-5261 F3 residue): refused = a concurrent
  // writer stranded/advanced the entry while this POST was in flight — the
  // strand (and its terminal alert) is durable, so this loser must NOT
  // raise the rejected alert from its lost race; rule 13's safety net
  // (alerted_at guard + candidate set) still owns unalerted terminals.
  const applied = await settleRefundEntry(orderId, transactionId, refund);
  const status = refund?.status ?? "claiming";
  if (applied && status === "rejected" && attempts >= MAX_REFUND_ATTEMPTS) {
    await raiseRefundFailureAlert(orderId, transactionId, "rejected", attempts);
  }
  return { status, refund_id: refund?.refundId ?? null };
}

/** D3b shared entry point — claim (CAS) → POST → settle for the CURRENT
 *  label's tid; the D4 hook and #6c call this, D3 void keeps its reviewed
 *  claim→transition→POST interleaving. Returns null when the claim is not
 *  granted — a fail-visible refusal (R7), never a blocker of the caller. */
export async function claimAndRefund(
  order: OrderRow,
  source: string,
): Promise<{ transaction_id: string; refund_id: string | null; status: string } | null> {
  const tid = (order.label_purchase as { transaction_id?: string } | null)?.transaction_id;
  if (!tid) return null;
  const claim = await claimRefundSlot(order.id, tid, source);
  if (!claim) return null;
  return { transaction_id: tid, ...(await postAndSettle(order.id, tid, claim.entry.attempts)) };
}

/** Rule 13 recovery: one bounded re-POST keyed by the entry's OWN tid —
 *  works for SUPERSEDED labels too (R7: an orphaned prior-label record
 *  stays recoverable). `claiming` = crash recovery: bump attempts under a
 *  status + attempts guard (THI-5250 F3: the SQL-level attempts predicate
 *  makes concurrent bumps single-winner — no overshoot past
 *  MAX_REFUND_ATTEMPTS, no double POST), then POST; budget spent → strand
 *  `unknown` + alert.
 *  `rejected` under cap = fresh CAS claim, then POST. Returns the new
 *  status, or null when the entry moved / the guard refused (next pass). */
export async function retryRefundEntry(
  orderId: string,
  transactionId: string,
  source: string,
): Promise<{ status: string; refund_id: string | null } | null> {
  const entry = await readRefundEntry(orderId, transactionId);
  if (!entry) return null;
  if (entry.status === "claiming") {
    if (entry.attempts >= MAX_REFUND_ATTEMPTS) {
      await strandRefundUnknown(orderId, transactionId, entry.attempts);
      return { status: "unknown", refund_id: entry.refund_id ?? null };
    }
    const bump = await pool.query(
      `UPDATE orders SET label_history = jsonb_set(COALESCE(label_history,'{}'::jsonb), ARRAY['refunds',$2::text],
         COALESCE(label_history->'refunds'->$2,'{}'::jsonb) || jsonb_build_object(
           'attempts', (label_history->'refunds'->$2->>'attempts')::int + 1,
           'updated_at', ${pgTimestamp}), true)
       WHERE id = $1 AND label_history->'refunds'->$2->>'status' = 'claiming'
         AND (label_history->'refunds'->$2->>'attempts')::int < $3`,
      [orderId, transactionId, MAX_REFUND_ATTEMPTS],
    );
    if (bump.rowCount === 0) return null; // raced a concurrent settle — next pass
  } else if (entry.status === "rejected") {
    if (entry.attempts >= MAX_REFUND_ATTEMPTS) return null; // terminal — never a 4th POST
    const claim = await claimRefundSlot(orderId, transactionId, source); // CAS: rejected+under-cap → granted
    if (!claim) return null;
  } else {
    return null; // queued/pending advance by polling (sweep rule 13), not re-POSTing
  }
  return await postAndSettle(orderId, transactionId, entry.attempts + 1);
}

/** D4 — cancel/refund hook: fire claimAndRefund best-effort on every
 *  label_issued exit to a refunding/cancelled state (#11/#11b, #9c/#9d) and
 *  on the #6c buyer early-confirm (§10 follow-up, THI-4099 — closes the
 *  unused-label leak). Guards mirror void 2+3: R8 null gate (manual-tracking
 *  exit stays silent, zero provider calls), provider classification (legacy
 *  rows lazy-resolve exactly like void), and the best-effort scan poll (the
 *  state machine is the carrier oracle; a poll error proceeds). Refusal is
 *  fail-visible (R7): the caller's transition is never blocked or rolled
 *  back — `label_refund_refused` + the rule-13 channel instead. `source`
 *  labels the caller inside the registry record (R3 — source field, not a
 *  second namespace). */
export async function fireLabelRefundHook(order: OrderRow, source: string): Promise<void> {
  let tid: string | null = (order.label_purchase as { transaction_id?: string } | null)?.transaction_id ?? null;
  try {
    const snapshot = order.label_purchase as { provider?: string } | null;
    if (!snapshot) return; // R8 null gate — silent and correct: nothing to recover
    if (snapshot.provider !== "shippo" && (await resolveLabelProvider(order)) !== "shippo") {
      await recordRefundRefusal(order.id, tid, "provider_unsupported", source);
      return;
    }
    // Re-read once: lazy resolution (above) may have just cached the tid; the
    // claim must key on the committed snapshot, not the caller's stale copy.
    const current = (await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [order.id])).rows[0] ?? order;
    tid = (current.label_purchase as { transaction_id?: string } | null)?.transaction_id ?? null;
    if (!tid) {
      await recordRefundRefusal(order.id, null, "provider_unsupported", source);
      return;
    }
    if (current.carrier && current.tracking_code) {
      let scanned: boolean | null = null;
      try {
        scanned = await shippoTrackHasScanEvidence(current.carrier, current.tracking_code);
      } catch {
        scanned = null; // degraded poll — proceed; the webhook remains the oracle
      }
      if (scanned) {
        await recordRefundRefusal(order.id, tid, "label_scanned", source);
        return;
      }
    }
    const outcome = await claimAndRefund(current, source);
    if (!outcome) {
      // Claim not granted — e.g. a void in flight on the same label (its live
      // entry stays rule-13-reconcilable) or the retry budget is spent.
      await recordRefundRefusal(order.id, tid, "refund_already_requested", source);
    }
  } catch (err) {
    // The hook never throws into the caller's flow (cancel proceeds);
    // unexpected faults surface on the rule-13 channel instead.
    console.error(`[label-void] D4 hook failed for order ${order.id} (non-fatal):`, err);
    await recordRefundRefusal(order.id, tid, "hook_error", source).catch(() => undefined);
  }
}
