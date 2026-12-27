# Metrics: activation funnel, search success, listing funnel (THI-371/THI-394)

How Thingery measures adoption with **no new infrastructure**: structured stdout
JSON lines per MCP call — dispatch-time `tool_call` lines (THI-371, shipped in
`src/mcp-gate.ts`) and outcome-time `tool_result` lines (THI-394, shipped in
`src/analytics.ts`) — aggregated from Docker logs plus SQL over tables we
already have, by `scripts/daily-metrics.sh` (daily snapshot) and the weekly
metrics routine. Same JSON-line discipline as `src/security-events.ts`.

## Funnel metrics (THI-394) — activation / search success / listing funnel

The weekly funnel report tracks three numbers. All are computable from real
events via **`scripts/daily-metrics.sh`** (run on the VPS from `/opt/thingery`;
cron-daily per docs/deploy-vps.md §6b) or ad-hoc with the jq below.

**Organic-only by default (THI-1506):** every listings/sellers count
(`sql_*`, `liquidity.*`) and `activated_callers` excludes synthetic ops
fixtures — sellers matching the canonical predicate in
`scripts/synthetic-sellers.sql` (`ops+`-tagged accounts + test mail domains;
NULL-email sellers are legacy API-key-era accounts and stay organic).
The snapshot's `synthetic` strip (`sellers_total` / `items_open` /
`items_active`) reports exactly what was excluded, so raw = organic +
synthetic and fixture leaks surface in the daily cron output; identities via
`scripts/check-fixture-leaks.sh`. Definitions in
[ops-smoke-policy.md](ops-smoke-policy.md) "Audit".

**Standing first-party accounts are organic by construction:** production
accounts provisioned under the ops-smoke-policy production-space convention
(`firstparty-<purpose>@thingery.dev`) never match the canonical predicate —
the domain is company-owned, the predicate has no clause for it, and no
exemption entry is ever needed. The first-party feed account (migrated out
of fixture identity space on 2026-12-15) therefore counts in these numbers:
its successful sync calls count in `activated_callers` (one stable, bounded
caller), and its inventory counts in the organic `sql_*`/`liquidity.*`
metrics while the items remain `stored` (owner-private) — classification
affects counting, not visibility; visibility is the item state machine (ADR
0005). The `synthetic_exempt` counters read 0 in a healthy snapshot: the
exemption list behind them is expected to remain empty permanently.

| Metric | Definition | Source |
|---|---|---|
| `activated_callers` | Sellers with ≥ 1 **successful** (`ok:true`) tool call in window — first useful action; per-seller first-useful timestamps are derivable from the same lines | `tool_result` lines |
| `anon_useful_calls` | Successful anonymous calls (public reads) | `tool_result` lines |
| `searches` / `with_results` | Successful `search_items` calls; share returning ≥ 1 result (**query → results**) | `tool_result` `.results` |
| `click_through` | Searches followed ≤ 10 min later by a successful `get_item` from the same caller bucket (**query → click**) | `tool_result` lines |
| `log_attempts → created → visible` | Listing funnel from events: `create_listing` calls (any outcome) → `ok:true` → visible at create; `first_photo_publishes` = `add_item_image` ok with `visible:true` | `tool_result` lines |
| `sql_created / sql_published / sql_pending_photo` | Funnel truth from the items table (covers web-page photo uploads too, not just MCP) — **cite these in reports** | SQL |

**Daily snapshot:** `scripts/daily-metrics.sh` writes
`$THINGERY_METRICS_DIR/daily-YYYY-MM-DD.json` (default `/opt/thingery/metrics/`)
and prints a 4-line summary. Snapshots are the durable record — container logs
rotate; snapshots survive. Definitions live in the JSON itself
(`ctr_window_seconds` etc.).

**Known limitations (documented, accepted):**

- Anonymous callers share one coarse `"anon"` bucket — anonymous click-through
correlates the bucket, not an individual caller. Authenticated sellers
(sellerId) correlate exactly. Anonymous calls also cannot be classified
organic/synthetic (the log line carries no seller identity) — ops runs that
call anonymously inflate `anon_useful_calls`; keep smoke calls authenticated
(ops-smoke-policy rule 1) so the synthetic exclusion can see them.
- Synthetic-caller exclusion of `activated_callers` joins on the seller row
still existing: a fixture whose seller row was already hard-deleted counts as
organic in windows predating the deletion. SQL-truth metrics (`sql_*`,
`liquidity.*`) classify live rows and are exact; the `synthetic` strip is the
truth for the current state.
- `first_photo_publishes` counts every successful `add_item_image` whose item
is visible afterwards, including second photos of already-visible items; the
exact publish count is `sql_published`.
- `tool_result` measures tool execution, not buyer conversion; `create_order`
success is available in `by_tool` if needed later.

## Sharing attribution (THI-396)

Every successful public item-page render (`GET /item/:id`, 200 only) emits one
`page_view` line with the visit origin classified **at request time** —
canonical listing URLs are query-string-free (SEO/unfurl stability), so the
Referer header and `utm_*` params are the only origin signals and they cannot
be reconstructed later. The snapshot's `sharing` section and the 5th output
line of `scripts/daily-metrics.sh` carry:

| Metric | Definition | Source |
|---|---|---|
| `item_views` / `item_views_human` | All item-page renders; human = non-unfurler User-Agent | `page_view` lines |
| `unfurl_bot_views` | Card-unfurl fetches (facebookexternalhit, twitterbot, …) — share *evidence*, not visits | `page_view` `.bot` |
| `human_by_origin` | Human views by origin: `direct` (no/blocked referrer) / `internal` (own host) / `external` (referrer host = sharing platform) | `page_view` `.origin` |
| `top_ref_hosts` | Top 5 external referrer hosts among human views | `page_view` `.refHost` |
| `utm_tagged_views` | Human views carrying valid `utm_*` params (a sharer tagged the link) | `page_view` `.utm` |
| `share_attributable_views` | Human views with `external` origin **or** utm params — the "share-clicks" number for share-attribution reporting | `page_view` lines |

Owner self-views carry `owner:true` and can be filtered out (jq: `select(.owner != true)`).

### Privacy & retention

What is collected per tool call — and nothing else:

dispatch line: timestamp, tool name (registered names only), credential kind,
seller UUID-or-null. result line: timestamp, tool name, seller UUID-or-null,
ok boolean, duration ms, plus at most one results count (search) or two
booleans (created/visible). **Never collected in stdout:** tool arguments,
search query text, item titles/attributes, user content, IPs, tokens, error
messages. `src/analytics.ts` reads payload fields by fixed name only and
clamps them.

**One durable exception since THI-3117 (click-out tracking):** a successful
`search_items` also writes a `query` event row to the durable
`tracking_events` table (next section) storing the results count and up to
50 matched item UUIDs (`matched_item_ids`). Stdout lines still never carry
item ids; the durable event store is where matched item ids now persist.

page_view line (THI-396): timestamp, public listing UUID, owner boolean,
origin (`direct`/`internal`/`external`), optional external referrer **host
only** (never the full Referer URL — third-party referrer paths can identify
users), optional utm values (kept only when they match a conservative clamped
charset; anything else dropped), unfurler boolean from a fixed User-Agent
substring list. **Never collected for views:** full referrer URLs, arbitrary
query strings beyond the five utm params, viewer identity or IPs — not even
the owner flag resolves to a logged seller UUID.

Storage (THI-312, THI-1330, THI-1730): the app writes stdout to the **host
journal** — compose `logging: driver: journald`, `tag: thingery-app` — because
json-file is per-container and every deploy recreate starts an empty file
(wiping log-based metrics and forensics). Read it with `journalctl -t
thingery-app`; entries survive recreations and the journal vacuums itself at
`SystemMaxUse=200M` (/etc/systemd/journald.conf.d, docs/deploy-vps.md §7).
`db` and `caddy` keep the Docker `json-file` driver, rotation `max-size: 10m`,
`max-file: 3`. Raw lines are transient and are not part of offsite backups.
The daily snapshot files store aggregate counts only (no identifiers).
Retention of snapshots: manual/undefined — they are a handful of KB per day;
clean up when stale.

Durable tool-call rollups (THI-723, next section) join the daily snapshots as
the durable record: per-day counts plus first/last timestamps keyed by
pseudonymous seller UUID (or null) — the same fields the transient stdout
lines already carry, nothing more — under `$THINGERY_METRICS_DIR/rollups/`,
excluded from offsite backups like the snapshots. The posture is unchanged:
**no user-level data off the VPS**.

Availability-sync stores (THI-3122): `item_availability`, `shop_sync_state`,
`sync_runs`, `availability_events` carry shop/item UUIDs, timestamps, tier
numbers and HTTP/parse outcomes (counts, truncated fetch results) only —
no buyer data, no IPs, no request content, no credential-bearing URLs
(query strings are redacted at the source before anything is stored).
`sync_runs.details` is fixed-shape engine bookkeeping capped at 4 KB;
`availability_events.signal_detail` fixed-shape capped at 1 KB.
### Durable event store: `tracking_events` (THI-3117)

Pseudonymous event rows for the referral/attribution surface: `query` (a
search via the MCP tool or the web /browse), `impression` (item-detail page
render), `click_out` (successful `/go/{itemId}` redirect to the shop's
product page) and `click_out_404` (a `/go` click that failed closed). Stored
per event: UUIDs (event, item, seller, query), timestamps, the channel
(`web`/`mcp`/`api`), small fixed-shape counts (`results`,
`matched_item_ids` ≤ 50 on query events) and — for `click_out_404` only —
one of six fixed reason values. **Never stored:** IPs, user agents, query
text, item titles/attributes, request-supplied URLs, or any free-form
content — `details` is built only from per-type fixed shapes in
`src/tracking-events.ts` and schema CHECK guards make everything else
unrepresentable. This table is the one durable store of matched item ids;
the stdout privacy contract above is unchanged. Retention: kept indefinitely
at P1 (volume tiny); revisit retention/partitioning when P2 seller reports
need it. The sync engine (P7) consumes `click_out_404` rows via a documented
watermark query to force availability re-checks (spec §3.5).

## Weekly MCP tool-call counter (KPI §11, THI-2043)

The digest KPI "weekly MCP tool calls" — how many tool calls the deployed MCP
server actually served this week — is produced by `scripts/weekly-tool-calls.sh`
(VPS, from `/opt/thingery`): THI-371 `tool_call` dispatch lines grouped per
ISO week (Mon 00:00 UTC, UTC-explicit), total + per-tool breakdown.

- **Headline = `kpi_weekly_mcp_tool_calls` / `calls_organic`:** all tool calls
  EXCEPT ops-smoke/E2E fixture calls. Anonymous public reads (no credential)
  are real interest and count; they are also reported separately (`anon_calls`)
  because they cannot be classified organic/synthetic.
- **Fixture calls are separately tagged, not silently dropped:**
  `fixture_calls` + `by_tool_fixture` (sellers matching the canonical
  `scripts/synthetic-sellers.sql` predicate, docs/ops-smoke-policy.md
  "Audit"). `calls_organic + fixture_calls = calls_including_fixture`.
  Nonzero fixture calls mean ops runs executed in-window — keep smoke calls
  authenticated (ops-smoke-policy rule 1) or the exclusion cannot see them.
- **Reading it:** `scripts/weekly-tool-calls.sh` (rolling current week so far,
  cron-refreshed daily 00:20 UTC per deploy-vps.md §6b-2),
  `scripts/weekly-tool-calls.sh --last` (previous full ISO week). The durable
  record is the rolling snapshot `metrics/week-<ISOweek>.json`
  (`kpi_weekly_mcp_tool_calls`, `by_tool_organic`, `fixture_exclusion`).
- **`fixture_exclusion: disabled_db_unavailable`** in a snapshot means the DB
  was unreachable when it was generated: the organic headline then includes
  fixture calls — regenerate once the DB is back.

## Durable tool-call rollups (THI-723)

Raw `tool_call` / `tool_result` lines are transient: the Docker json-file log
is per-container (every deploy recreate starts an empty one) and the journal
vacuums. `scripts/metrics-rollup.sh` turns one UTC day of those lines — the
union of the `docker compose logs` window and any pre-deploy **drain files**
(`$THINGERY_METRICS_DIR/drains/pre-deploy-*.jsonl`, written by a deploy-time
hook right before a container recreate, often the only surviving copy of the
outgoing container's lines) — into a small durable JSONL file per day:

    $THINGERY_METRICS_DIR/rollups/tool-calls-YYYY-MM-DD.jsonl

with one line per (utc-day × type × tool × credential × sellerId-or-null):

```json
{"date":"2026-11-13","type":"tool_call","tool":"search_items","credential":"none","sellerId":null,"calls":22,"first_ts":"2026-11-13T00:19:31.120Z","last_ts":"2026-11-13T07:58:02.004Z"}
```

- `page_view` lines are **excluded** on purpose: the weekly set needs no
  per-view events, and exclusion keeps the listing UUID out of the durable
  record (privacy note above).
- `tool_result` lines carry no credential field, so their rollups report
  `"credential":null`.
- `first_ts` / `last_ts` keep millisecond precision, so per-seller first-use
  timestamps join exactly against grant/listing tables.
- **Consumers must ignore unknown fields** — the format evolves additively
  only.

Every file ends with a **coverage trailer** — explicit state, no silent gaps:

```json
{"date":"2026-11-13","coverage":"full","sources":["logs","drain"],"generated_at":"2026-11-14T00:20:03Z"}
```

`coverage` is `full` only when the union of the sources' capture windows
spans the entire UTC day: the log window runs from the running container's
start to now, a drain covers from its own (filename) timestamp to the next
drain's. Anything less — a deploy that skipped the drain hook, pruned drains,
manual restarts — is `partial` and **must surface in weekly reports**.
Replay mode has no capture metadata, so its proven span is the range of `ts`
values present in the replayed file: `full` only when events sit on both day
edges (00:00:00.000Z and 23:59:59.999Z).

**Re-run safe (idempotent):** regenerating a day atomically replaces that
day's file (write-temp + rename), and the input union is deduped by line
equality (`sort -u`), so a line present in both a drain and live logs counts
once. The flip side: re-running a day after its sources are gone rewrites
the file from whatever still exists — which is exactly what the trailer then
reports, so prune drains only after the rollup ran (the script prunes drains
older than 48 h itself, after reading them).

Modes (run on the metrics host from the compose stack directory; cron daily
00:20 UTC per deploy-vps.md §6b, right after the 00:10 snapshot — that one
cron line also does the drain prune):

```bash
scripts/metrics-rollup.sh                     # yesterday (UTC)
scripts/metrics-rollup.sh --date 2026-11-13   # recompute a given UTC day
scripts/metrics-rollup.sh --from-file FILE    # replay/test mode: no docker
```

`THINGERY_METRICS_DIR` (default `./metrics`) is the metrics root: rollups in
`rollups/`, drains read from `drains/`; `COMPOSE_FILE` selects the compose
file for the log read (default `docker-compose.prod.yml`). The weekly
activation funnel (definitions below) consumes the rollup files for closed
days plus the live-log tail for the current not-yet-rolled day; raw lines
are no longer load-bearing for it.

## Definitions (the weekly report)

Reported per ISO week (UTC), produced by the weekly metrics routine:

| Metric | Definition | Source |
|---|---|---|
| `installs_7d` / `installs_total` | OAuth grants created in the window / live grants ever (user × connected app) | `oauth_grants` |
| `activated_users_7d` | Distinct `sellerId`s (and/or anon IPs absent) with ≥ 1 `tool_call` line in the window | app journal (`journalctl -t thingery-app`) |
| `repeat_users_7d` | Distinct `sellerId`s with `tool_call` lines on ≥ 2 distinct UTC days in the window | app journal |
| `anon_calls_7d` | `tool_call` lines with `credential: "none"` (public reads — search-driven interest) | app journal |
| `calls_by_tool_7d` | `tool_call` count grouped by `tool` (which tools do agents actually reach for) | app journal |
| `first_call_latency` | Median hours from a seller's earliest `oauth_grants.created_at` to their first `tool_call` line | logs + SQL |
| `first_listing_within_7d` | Sellers whose first item was created ≤ 7d after their first `tool_call` | logs + SQL |
| `npm_downloads_7d` | `thingery` npm package downloads | public npm API |
| `glama_views_7d` | Glama server views/clicks | manual dashboard entry (see verdict) |

## Collecting the numbers

**1. Tool-call lines from the app** (host journal — survives deploy recreates,
7-day window; THI-1330/THI-1730). Note journalctl's relative `--since` needs
the leading dash (`-168h`; plain `168h` fails to parse), unlike docker's:

```bash
journalctl -t thingery-app -o cat --since "-168h" 2>/dev/null \
  | grep '"type":"tool_call"' > /tmp/tool_calls.jsonl
```

Deployments still on the json-file driver (no journald override yet) read the
per-container log instead — history resets on every recreate. Like every
`docker compose` command, this one aborts with the THI-5019 error unless
`APP_IMAGE_TAG` is set (see deploy-vps.md §5):

```bash
docker compose logs --since 168h app 2>/dev/null \
  | grep '"type":"tool_call"' > /tmp/tool_calls.jsonl
```

**2. Aggregates** (jq):

```bash
# activated / repeat / anon
jq -sr '
  { activated: ([.[] | select(.sellerId != null) | .sellerId] | unique | length),
    repeat:    ([.[] | select(.sellerId != null) | {s:.sellerId, d:(.ts[0:10])}] | unique | group_by(.s) | map(select(length >= 2)) | length),
    anon_calls: ([.[] | select(.credential == "none")] | length) }' /tmp/tool_calls.jsonl

# calls by tool
jq -sr 'group_by(.tool) | map({tool: .[0].tool, calls: length})' /tmp/tool_calls.jsonl
```

**3. Installs (SQL):**

```sql
SELECT count(*) FILTER (WHERE created_at > now() - interval '7 days') AS installs_7d,
       count(*) FILTER (WHERE revoked_at IS NULL)                    AS installs_total
FROM oauth_grants;
```

**4. npm downloads (public API):**

```bash
curl -s https://api.npmjs.org/downloads/point/last-week/thingery | jq .downloads
```

## Data-availability verdicts

- **Per-agent (grant-level) attribution at call time is not available without
  touching protected paths.** `authenticateRequest` resolves the seller, not
  the grant; token → grant → client attribution would require changes in
  `src/auth.ts` (protected). The funnel therefore reports **per-user**
  activation/repeat. For users with exactly one grant (the common case today)
  user ≡ agent; multi-grant users are counted once. Documented limitation,
  accepted for now.
- **No retroactive funnel exists.** `oauth_tokens.last_used_at` is throttled
  (10-min granularity), swept with expired tokens, and has no per-call
  history — history before this PR cannot be reconstructed. The funnel starts
  accumulating at deploy; no backfill.
- **Glama:** the server page exposes view/click analytics in its dashboard,
  but no public API for automated pulls → `glama_views_7d` is a **manual
  weekly entry** until an API appears.
- **Smithery / mcp.so:** not yet published → no analytics source yet; the row
  appears once listed.
- **stats.json: unchanged + one additive field (THI-3942).** It is a public,
  cached homepage asset with an aggregate-only, no-user-data design (THI-311).
  The funnel ratios above are operational metrics for the weekly report, not
  homepage content — keeping them out avoids a data-handling change (which
  would require an explicit product decision). `stats.json` continues to
  serve `items` / `agents` / `users` with unchanged semantics, plus `live`:
  browse/search-visible listings (the searchItems feed predicate), so the
  weekly board read reports real live supply instead of the `items` total
  (which still counts sold/reserved/suspended non-deleted rows by design).

## Log-line contract

One JSON object per line, stdout, ship path = Docker/Caddy log capture:

```json
{"ts":"2026-10-27T15:04:05.000Z","type":"tool_call","tool":"search_items","credential":"oauth","sellerId":"<uuid>|null"}
{"ts":"2026-10-27T15:04:05.030Z","type":"tool_result","tool":"search_items","sellerId":"<uuid>|null","ok":true,"ms":30,"results":3}
{"ts":"2026-11-04T10:02:00.000Z","type":"page_view","page":"item","itemId":"<uuid>","owner":false,"origin":"external","refHost":"web.whatsapp.com","utm":{"source":"wa","medium":"chat"},"bot":false}
```

- `tool_call` (THI-371): one per `tools/call` message at **dispatch** — the
  request passed every gate and reached the transport. `tool` is one of the
  21 registered names or the fixed `_unknown` slug — client-controlled
  strings are never logged raw.
- `tool_result` (THI-394): one per **executed** tool call after the handler
  ran — success, structured error (`ok:false`), or throw. `results`
  (search_items) and `created`/`visible` (create_listing, add_item_image)
  are read by fixed name from the handler's own JSON output and clamped
  (see `src/analytics.ts`).
- `page_view` (THI-396): one per successful public item-page render, emitted
  in `itemPage` (src/web-pages.ts) with the origin classified server-side in
  `classifyVisitOrigin` (src/analytics.ts). `refHost`/`utm` appear only when
  present; `owner` lets self-views be excluded from share metrics.
- `credential`: `api_key` | `oauth` | `session` | `none` (Authorization header prefix).
- `sellerId`: resolved seller UUID (security events already log this field)
  or `null` for anonymous public reads.
- No arguments, params, tokens, payloads or error text ever reach the log.

## Opt-in PostHog product events (THI-4905)

THI-4902 (owner-approved 2026-12-21) adds an **opt-in** server-side product
telemetry channel alongside the local security log. This amends the
"no user-level data off the VPS" posture **only for deployments that opt in**:
unset/empty `POSTHOG_API_KEY` (the default, and the shipped `.env.example`
state) keeps the byte-identical no-third-party-calls behavior — the PostHog
client is never constructed, so self-hosters are unaffected.

### Gate

| Env var | Meaning |
| --- | --- |
| `POSTHOG_API_KEY` | When set: events are captured to PostHog. When unset/empty (default): telemetry is fully disabled; **zero third-party network calls**. |
| `POSTHOG_HOST` | Optional. Defaults to `https://eu.i.posthog.com` (PostHog EU cloud). Change it to point at any self-hosted PostHog. |

Placeholder values only live in `.env.example`; real keys never enter the repo
(production value in the VPS `.env` only).

### Events and fixed property contract

Emitted from `src/posthog-events.ts` (fire-and-forget, bounded — same
discipline as `src/tracking-events.ts`: a PostHog outage can never break,
block, or slow a request; the client queue is capped and dispatch failures are
swallowed).

The property **names and shapes below are a contract** — the PostHog Telegram
alert template (THI-4902) consumes exactly these keys. New properties require a
reviewed spec and a `docs/metrics.md` update in the same PR (same rule
as `src/analytics.ts` fields).

| Event | Where emitted | Properties (exact) |
| --- | --- | --- |
| `user_signed_up` | seller creation (`createAccount`, src/auth.ts) | `method` ∈ password/oauth/chatgpt |
| `listing_created` | `createItem` success (src/items.ts) | `category` (registry key, ≤64 chars), `source` ∈ mcp/web/import (absent caller field = mcp), `visible` (feed-visible at create) |
| `order_created` | `createOrder` COMMIT (src/order-flow.ts) | `payment_mode` ∈ stripe/off_platform, `price_cents` (order item price) |
| `order_paid` | the two paid transitions to `sold` (#2 stripe_payment, #24 confirm_payment) at the single `applyTransition` point (src/orders.ts) | `payment_mode`, `price_cents` |

- **`distinct_id` is the seller UUID and nothing else.** Never email, IP,
  titles, query text, item ids, or any free text. A non-UUID id is dropped,
  not sent.
- Enum values outside the closed sets above are dropped, not sent (fixed
  shapes stay fixed).
- GeoIP is disabled and no IP is ever attached; request-context header linking
  is off (`captureTracingHeaders: false`).

### Optional exception capture

The `/api` terminal error middleware additionally calls `captureException`
(src/routes.ts) under the same env gate, for 500-class server faults only
(parser 4xxs are excluded). The background loops (notify fan-out, digest and
delivery, the report-review backfill, the sync tick) capture their sweep
failures the same way. The payload is the error object (message + stack,
PostHog-serialized) plus a fixed set of code-defined context properties, so an
alert can say where the fault happened:

| Property | When | Value |
| --- | --- | --- |
| `commit` | always | the build commit, as `/healthz` reports it |
| `route` | `/api` faults with a matched route | the route pattern as written in code, e.g. `GET /api/items/:id`, never the concrete URL |
| `status` | `/api` faults | the HTTP status sent (500) |
| `job` | background loop faults | ∈ notify-fanout/notify-digest/notify-delivery/report-review-backfill/sync |

`captureServerException` (src/posthog-events.ts) re-validates each value and
drops anything outside that shape. No request data (concrete URL, query, body,
IP, session) is ever attached.

**Hard norm (THI-5101): error messages and stacks shipped here must never
embed user-controlled values** — no request-derived input (body, query, path,
headers) and no user-generated content (titles, descriptions, emails, display
names). Internal identifiers (UUIDs, payment-intent ids, registry keys, enum
values) are fine. Errors reaching this path are built from fixed template
text plus internal ids only. This replaces the earlier softer wording ("never
intentionally user-identifying"): an error template that interpolates
user-controlled values is a bug to fix at the throw site, not a tradeoff.
Enforced by `tests/error-text-guard.test.ts` (CI greps error-message
templates for request-derived/user-content interpolation); the full policy
statement lives in docs/security.md §6.

### Person processing and shutdown

- `personProfiles: "never"` is pinned on the client (THI-5101): PostHog
  creates **no person profiles** for this integration — not for the seller
  UUIDs on product events, and not for the anonymous ids on `$exception`.
  Dashboards are event-based; nothing else changes. (Without this, the SDK
  default `identified_only` created a junk person per anonymous
  `$exception` id.)
- On SIGTERM/SIGINT the process drains in-flight telemetry via
  `shutdownPosthog()` (wired in src/process-safety.ts, THI-5101), capped at
  5 s so a degraded PostHog endpoint can never stall a container stop.

### Why a third-party processor is acceptable here

PostHog EU (EU cloud, DPA/GDPR posture) receives only: a random seller UUID,
closed-enum values, a category registry key, a boolean, integer cents, and
(opt-in gate permitting) server error text. Nothing that identifies a person,
nothing user-generated free text, nothing about item content. Deployments that
must not use a processor simply do not set the key.
