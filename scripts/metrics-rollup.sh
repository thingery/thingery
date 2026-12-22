#!/bin/bash
# scripts/metrics-rollup.sh — durable daily tool-call rollups (THI-723).
#
# Docker logs are transient: the json-file driver is per-container and every
# deploy recreate starts an empty file. The weekly activation funnel
# (docs/metrics.md "Definitions") therefore reads these rollups instead of
# re-parsing raw lines: one small JSONL file per UTC day, regenerated
# idempotently from whatever sources still exist.
#
# For one UTC day the script reads the union of
#   (a) the app container's `docker compose logs` window, and
#   (b) pre-deploy drain files: $THINGERY_METRICS_DIR/drains/pre-deploy-*.jsonl,
#       written by a deploy-time drain hook right before a container recreate
#       (often the only surviving copy of the outgoing container's lines),
# extracts the THI-371 `tool_call` + THI-394 `tool_result` JSON lines whose
# emitter `ts` falls on that day, dedupes them by line equality, and writes
# one rollup line per (utc-day × type × tool × credential × sellerId):
#
#   {"date":"2026-11-13","type":"tool_call","tool":"search_items","credential":"none","sellerId":null,"calls":22,"first_ts":"2026-11-13T00:19:31.120Z","last_ts":"2026-11-13T07:58:02.004Z"}
#
# `page_view` lines (THI-396) are EXCLUDED on purpose: the weekly set has no
# per-view need and exclusion keeps the listing UUID out of the durable
# record. `tool_result` lines carry no credential field, so their rollups
# report `"credential":null`. first_ts/last_ts keep the emitter's
# millisecond ISO form so per-seller first-use timestamps join exactly.
# Consumers must ignore unknown fields (additive evolution only).
#
# Every file ends with a coverage trailer line:
#   {"date":"...","coverage":"full"|"partial","sources":[...],"generated_at":"..."}
# `full` iff the union of the sources' capture windows spans the entire UTC
# day — logs: from the running container's start to now; a drain named
# pre-deploy-<UTC-timestamp>.jsonl: from its timestamp to the next drain's
# timestamp (or day end). Anything less is `partial` and must surface in
# weekly reports — no silent gaps. Replay mode (--from-file) has no capture
# metadata, so its window is the span of `ts` values actually present: full
# only when events exist at both day edges (00:00:00.000 / 23:59:59.999).
#
# Re-run safe (idempotent): regenerating a day atomically replaces that
# day's file (write-temp + rename), and the input union is deduped by line
# equality (sort -u), so a line present in both a drain and live logs counts
# once. The flip side: re-running a day after its sources are gone (drains
# pruned, container recreated/rotated) rewrites the file from the surviving
# sources only — which is exactly what the coverage trailer reports. The
# script prunes drains older than 48 h itself, after reading them.
#
# Usage (on the metrics host, from the compose stack directory):
#   scripts/metrics-rollup.sh                      # yesterday (UTC) — cron entry
#   scripts/metrics-rollup.sh --date 2026-11-13    # recompute a given UTC day
#   scripts/metrics-rollup.sh --from-file FILE [--date YYYY-MM-DD]
#       # replay/test mode: read lines from FILE; no docker, no drains
#   scripts/metrics-rollup.sh --out DIR            # override output root
#
# Env:
#   THINGERY_METRICS_DIR  metrics root (default ./metrics). Rollups land in
#                         $THINGERY_METRICS_DIR/rollups/tool-calls-YYYY-MM-DD.jsonl;
#                         drains are read from $THINGERY_METRICS_DIR/drains/ and
#                         pruned (>48 h) after a successful run.
#   COMPOSE_FILE          compose file for `docker compose logs`
#                         (default docker-compose.prod.yml).
# Cron (daily 00:20 UTC, right after the 00:10 snapshot; install steps in
# docs/deploy-vps.md §6b — this one line also does the drain prune):
#   20 0 * * * deploy cd /path/to/compose && scripts/metrics-rollup.sh >> /var/log/thingery-metrics-rollup.log 2>&1
#
# Privacy: rollups are aggregate counts per pseudonymous seller UUID (or
# null) plus first/last timestamps — the same fields the transient stdout
# lines already carry, nothing more. page_view lines are never persisted
# here (docs/metrics.md "Privacy & retention").

set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
OUT_DIR="${THINGERY_METRICS_DIR:-./metrics}"
DRAIN_DIRNAME="drains"
ROLLUP_DIRNAME="rollups"
DRAIN_TTL_MIN=$((48 * 60)) # prune drain files older than 48 h

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  sed -n '/^# Usage/,/^# Env:/p' "$0" | sed 's/^# \{0,1\}//'
}

DAY=""
FROM_FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --date)      [ $# -ge 2 ] || { echo "--date needs YYYY-MM-DD" >&2; exit 2; }; DAY="$2"; shift 2 ;;
    --from-file) [ $# -ge 2 ] || { echo "--from-file needs a path" >&2; exit 2; }; FROM_FILE="$2"; shift 2 ;;
    --out)       [ $# -ge 2 ] || { echo "--out needs a directory" >&2; exit 2; }; OUT_DIR="$2"; shift 2 ;;
    -h|--help)   usage; exit 0 ;;
    *) echo "unknown arg: $1 (usage: $0 [--date YYYY-MM-DD] [--from-file FILE] [--out DIR])" >&2; exit 2 ;;
  esac
done

if [ -z "$DAY" ]; then
  DAY=$(date -u -d yesterday +%F) # default: yesterday, UTC
fi
# Round-trip check: rejects not-a-date, 2026-02-30, 202613, etc. (UTC only).
if ! [[ "$DAY" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] \
   || [ "$(date -u -d "$DAY 00:00:00 UTC" +%F 2>/dev/null || true)" != "$DAY" ]; then
  echo "--date must be a valid UTC day (YYYY-MM-DD): $DAY" >&2
  exit 2
fi

# Explicit UTC suffix on every naive-time parse (GNU date parses naive times
# in the host TZ, -u only affects output) — the repo's known TZ pitfall.
DAY_START=$(date -u -d "$DAY 00:00:00 UTC" +%s)
DAY_END=$((DAY_START + 86400))

TMP=$(mktemp -d)
TMP_OUT=""
trap 'rm -rf "$TMP" ${TMP_OUT:+"$TMP_OUT"}' EXIT

# --- Normalize raw app stdout lines to bare JSON event lines -----------------
# Strips an optional compose container prefix ("app-1  | ") and an optional
# Docker log timestamp, keeps only parseable JSON objects of the two event
# types whose emitter `ts` (always UTC, millisecond ISO) falls on $DAY.
# Bare fixture/replay lines pass through untouched. One hardened jq stage:
# non-object lines and shape surprises are dropped, never fatal.
normalize() {
  sed -E \
    -e 's/^[A-Za-z0-9_.-]+[[:space:]]+\|[[:space:]]+//' \
    -e 's/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z[[:space:]]+//' \
    | jq -Rrc --arg d "$DAY" '
        (fromjson? // empty | select(type == "object"))
        | select((.type == "tool_call" or .type == "tool_result")
            and ((.ts | type) == "string")
            and (.ts | startswith($d + "T")))'
}

# --- Capture windows (coverage) -----------------------------------------------
# Windows are "start end" epoch-second pairs, clamped to the day; the union
# must cover [DAY_START, DAY_END) for coverage=full.
: > "$TMP/windows"
add_window() { # start end; rc 0 iff a non-empty window was recorded
  local s=$1 e=$2
  if (( s < DAY_START )); then s=$DAY_START; fi
  if (( e > DAY_END )); then e=$DAY_END; fi
  if (( s < e )); then
    printf '%s %s\n' "$s" "$e" >> "$TMP/windows"
    return 0
  fi
  return 1
}

# Per-source normalized in-day line files (all feeds merge + dedupe later).
INPUT_FILES=()

if [ -n "$FROM_FILE" ]; then
  # --- Replay/test mode: one file, no docker, no drains -----------------------
  if [ ! -f "$FROM_FILE" ]; then
    echo "--from-file: no such file: $FROM_FILE" >&2
    exit 2
  fi
  normalize < "$FROM_FILE" > "$TMP/lines.file" || true
  INPUT_FILES+=("$TMP/lines.file")
  if [ -s "$TMP/lines.file" ]; then
    # No capture metadata exists for a replay: the proven span is the span of
    # ts values present. An event proves its own second (end = floor + 1s),
    # so full coverage needs events at both day edges.
    read -r min_ts max_ts < <(jq -rs '"\(map(.ts) | min) \(map(.ts) | max)"' "$TMP/lines.file")
    w_start=$(date -u -d "${min_ts:0:19}Z" +%s 2>/dev/null || true)
    w_end=$(date -u -d "${max_ts:0:19}Z" +%s 2>/dev/null || true)
    if [ -n "$w_start" ] && [ -n "$w_end" ] && (( w_start <= w_end )); then
      w_end=$((w_end + 1))
      add_window "$w_start" "$w_end"
    fi
  fi
else
  # --- Logs window: the running app container (json-file or journald-backed ---
  # THI-5019: the compose file hard-fails on an unpinned APP_IMAGE_TAG (:?
  # guard), so resolve the pin (env -> pin file -> running container) before
  # any compose call; aborts loudly when nothing resolves. Replay/test mode
  # (--from-file) makes no compose call and skips the resolution entirely, so
  # CI fixtures never need a pin.
  source "$SCRIPT_DIR/app-image-pin.inc.sh"
  # `docker compose logs` — the same bytes the transient copy holds, from the
  # container's start to now. StartedAt bounds what it can prove.
  started_at=""
  cid=$(docker compose -f "$COMPOSE_FILE" ps -q app 2>/dev/null || true)
  if [ -n "$cid" ]; then
    started_at=$(docker inspect --format '{{.State.StartedAt}}' "$cid" 2>/dev/null || true)
  fi
  if [ -z "$cid" ]; then
    echo "metrics-rollup: no running app container found; rolling up drains only" >&2
  fi
  : > "$TMP/lines.logs"
  if [ -n "$cid" ]; then
    docker compose -f "$COMPOSE_FILE" logs --no-log-prefix \
      --since "${DAY}T00:00:00Z" \
      --until "$(date -u -d "@$DAY_END" +%Y-%m-%dT%H:%M:%SZ)" app \
      > "$TMP/logs.raw" 2>/dev/null || true
    normalize < "$TMP/logs.raw" > "$TMP/lines.logs" || true
    INPUT_FILES+=("$TMP/lines.logs")
    if [ -n "$started_at" ]; then
      sa=$(date -u -d "${started_at:0:19}Z" +%s 2>/dev/null || true)
      if [ -n "$sa" ]; then
        w_end=$(date -u +%s)
        if (( w_end > DAY_END )); then w_end=$DAY_END; fi
        if (( sa < w_end )); then
          add_window "$sa" "$w_end"
          HAVE_LOGS_WINDOW=true
        fi
      fi
    fi
  fi

  # --- Drain files: pre-deploy captures of containers that are now gone -------
  # Named pre-deploy-<YYYYMMDDTHHMMSSZ>.jsonl by the drain hook. A drain's
  # capture window runs from its timestamp to the next drain's timestamp
  # (the next recreate), or the end of the day — even when it holds no
  # in-day lines (a quiet container still proves its window happened).
  : > "$TMP/lines.drains"
  shopt -s nullglob
  # unquoted literal glob = intentional (SC2206-safe form)
  drain_files=("$OUT_DIR/$DRAIN_DIRNAME/"pre-deploy-*.jsonl)
  shopt -u nullglob
  pairs=""
  for f in "${drain_files[@]}"; do
    stem=${f##*/}; stem=${stem#pre-deploy-}; stem=${stem%.jsonl}
    ts=""
    if [[ "$stem" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]; then
      iso="${stem:0:4}-${stem:4:2}-${stem:6:2}T${stem:9:2}:${stem:11:2}:${stem:13:2}Z"
      ts=$(date -u -d "$iso" +%s 2>/dev/null || true)
    fi
    if [ -n "$ts" ]; then
      pairs+="$ts"$'\t'"$f"$'\n'
    else
      echo "metrics-rollup: drain with unparsable timestamp in name, lines still counted: $f" >&2
      normalize < "$f" >> "$TMP/lines.drains" || true
    fi
  done
  if [ -n "$pairs" ]; then
    sorted=$(printf '%s' "$pairs" | LC_ALL=C sort -n)
    n=$(printf '%s\n' "$sorted" | wc -l)
    i=0
    while IFS=$'\t' read -r t f; do
      nxt=$DAY_END
      if (( i + 1 < n )); then
        nxt=$(printf '%s\n' "$sorted" | sed -n "$((i + 2))p" | cut -f1)
      fi
      add_window "$t" "$nxt" && HAVE_DRAIN_WINDOW=true
      normalize < "$f" >> "$TMP/lines.drains" || true
      i=$((i + 1))
    done <<< "$sorted"
  fi
  INPUT_FILES+=("$TMP/lines.drains")
fi

# --- Merge sources; dedupe by line equality ----------------------------------
# A line present in both a drain and live logs counts once (THI-723).
: > "$TMP/lines.all"
for lf in "${INPUT_FILES[@]}"; do
  cat "$lf" >> "$TMP/lines.all"
done
LC_ALL=C sort -u "$TMP/lines.all" > "$TMP/lines" || true
EVENTS=$(wc -l < "$TMP/lines")

# --- Aggregate: one line per (day × type × tool × credential × sellerId) -----
jq -cs --arg d "$DAY" '
  sort_by([.type, .tool, (.credential // null), (.sellerId // null)])
  | group_by([.type, .tool, (.credential // null), (.sellerId // null)])
  | map({ date: $d,
          type: .[0].type,
          tool: .[0].tool,
          credential: (.[0].credential // null),
          sellerId: (.[0].sellerId // null),
          calls: length,
          first_ts: (map(.ts) | min),
          last_ts:  (map(.ts) | max) })
  | .[]' "$TMP/lines" > "$TMP/body" || true
BUCKETS=$(wc -l < "$TMP/body")

# --- Coverage: does the union of capture windows span the whole day? ---------
COVERAGE=partial
if [ -s "$TMP/windows" ]; then
  cursor=$DAY_START
  gap=false
  while read -r w_s w_e; do
    if (( w_s > cursor )); then gap=true; break; fi
    if (( w_e > cursor )); then cursor=$w_e; fi
  done < <(LC_ALL=C sort -n "$TMP/windows")
  if ! $gap && (( cursor >= DAY_END )); then
    COVERAGE=full
  fi
fi

# --- sources array (consumers treat it as informational; additive only) ------
SRCS=()
if [ -n "$FROM_FILE" ]; then
  if [ -s "$TMP/lines.file" ]; then SRCS+=("file"); fi
else
  if [ "${HAVE_LOGS_WINDOW:-false}" = true ]; then SRCS+=("logs"); fi
  if [ "${HAVE_DRAIN_WINDOW:-false}" = true ] || [ -s "$TMP/lines.drains" ]; then SRCS+=("drain"); fi
fi
SOURCES_JSON=$(jq -cn '$ARGS.positional' --args ${SRCS[@]+"${SRCS[@]}"})

# --- Atomic write: temp file + rename in the same directory -------------------
mkdir -p "$OUT_DIR/$ROLLUP_DIRNAME"
OUT_FILE="$OUT_DIR/$ROLLUP_DIRNAME/tool-calls-$DAY.jsonl"
TMP_OUT=$(mktemp "$OUT_DIR/$ROLLUP_DIRNAME/.tool-calls-$DAY.jsonl.XXXXXX")
{
  cat "$TMP/body"
  jq -nc --arg d "$DAY" --arg cov "$COVERAGE" --argjson srcs "$SOURCES_JSON" \
    '{ date: $d, coverage: $cov, sources: $srcs, generated_at: (now | todateiso8601) }'
} > "$TMP_OUT"
chmod 644 "$TMP_OUT"
mv -f "$TMP_OUT" "$OUT_FILE"
TMP_OUT="" # moved into place; nothing left to clean

# --- Prune drains older than 48 h (normal mode, after reading them) ----------
if [ -z "$FROM_FILE" ] && [ -d "$OUT_DIR/$DRAIN_DIRNAME" ]; then
  find "$OUT_DIR/$DRAIN_DIRNAME" -name 'pre-deploy-*.jsonl' -type f \
    -mmin +"$DRAIN_TTL_MIN" -delete 2>/dev/null || true
fi

echo "== metrics-rollup: $DAY -> $OUT_FILE ($BUCKETS buckets / $EVENTS deduped events, coverage=$COVERAGE, sources=${SRCS[*]:-none}) =="
