#!/usr/bin/env bash
# check-fixture-leaks — sweep for synthetic ops fixtures that outlived their run (THI-1506).
#
# Read-only. Classifies sellers with the canonical synthetic predicate
# (scripts/synthetic-sellers.sql; docs/ops-smoke-policy.md "Audit") and lists
# each synthetic seller with its item counts, split by the standing-exemption
# list (scripts/synthetic-exemptions.txt, THI-4066): rows on that list are
# sanctioned standing fixtures — reported with status "exempt" and excluded
# from the leak verdict and from the scoped-cleanup worklist. Exemption never
# reclassifies a row as organic (docs/ops-smoke-policy.md).
# Exit codes:
#   0  clean — no non-deleted synthetic items outside the exemption list
#   1  LEAK — non-exempt synthetic sellers still own open (non-deleted) items;
#      the active ones are publicly browsable. Take down same-day
#      (ops-smoke-policy rule 2 / moderation runbook step 2), then file the
#      scoped purge (rule 4). Exempt rows never contribute to this exit code.
#   2  environment error (compose stack down, bad args, malformed
#      synthetic-exemptions.txt — fail closed, Security THI-4065 R1)
# Synthetic sellers with ZERO items are purge backlog, not a leak — they are
# reported but do not fail the sweep (policy: file, never silently delete).
#
# The daily `synthetic` strip in scripts/daily-metrics.sh surfaces the counts;
# this script is the identity-level follow-up for exactly those rows. The
# twice-daily prod guard's feed-account existence check reads this script's
# `exempted:` count (THI-4066): 0 while the list is non-empty means a
# standing fixture row was deleted.
#
# Usage (on the VPS from /opt/thingery, or any checkout with the stack up):
#   scripts/check-fixture-leaks.sh           # human-readable
#   scripts/check-fixture-leaks.sh --json    # JSON array of rows (status:
#                                            #   "synthetic" | "exempt")
# Same env knobs as daily-metrics.sh (COMPOSE_FILE, POSTGRES_USER, POSTGRES_DB).

set -euo pipefail

JSON=0
while [ $# -gt 0 ]; do
  case "$1" in
    --json) JSON=1; shift ;;
    *) echo "unknown arg: $1 (usage: $0 [--json])" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# THI-5019: the compose file hard-fails on an unpinned APP_IMAGE_TAG (:? guard),
# so resolve the pin (env -> pin file -> running container) before any compose
# call; aborts loudly when nothing resolves.
source "$SCRIPT_DIR/app-image-pin.inc.sh"
PRED="$(sed -e '/^--/d' -e '/^$/d' "$SCRIPT_DIR/synthetic-sellers.sql" | tr '\n' ' ')"

# --- standing exemptions (THI-4066, Security THI-4065 R1/R2) ------------------
# scripts/synthetic-exemptions.txt is DATA, not SQL — it is never spliced raw
# into a query. Every entry is strictly validated here; any malformed line
# aborts the sweep with exit 2 (fail closed, never skip-and-continue): a
# silently-ignored typo would drop a standing fixture back into the
# deletion-targetable bucket — the exact incident class this list exists to
# prevent. Classification itself happens in bash/awk below, so no exemption
# value ever reaches SQL from this script.
EXFILE="$SCRIPT_DIR/synthetic-exemptions.txt"
EXEMPT_EMAILS=()
if [ -f "$EXFILE" ]; then
  __lineno=0
  while IFS= read -r __line || [ -n "$__line" ]; do
    __lineno=$((__lineno + 1))
    __line="${__line%$'\r'}"
    case "$__line" in ''|'#'*) continue ;; esac
    if [ "${#__line}" -gt 254 ]; then
      echo "synthetic-exemptions.txt line $__lineno: longer than 254 chars" >&2; exit 2
    fi
    case "$__line" in
      *[[:space:]]*|*%*|*_*|*--*|*\'*|*\"*|*\\*|*';'*|*'$'*|*','*|*\`*)
        echo "synthetic-exemptions.txt line $__lineno: invalid character or shape (no wildcards/quotes/whitespace/inline comments)" >&2; exit 2 ;;
    esac
    if ! printf '%s' "$__line" | grep -Eq '^[A-Za-z0-9.+]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'; then
      echo "synthetic-exemptions.txt line $__lineno: not a strict exact email (local@domain.tld)" >&2; exit 2
    fi
    EXEMPT_EMAILS+=("$__line")
  done < "$EXFILE"
fi
# Comma-joined for jq (the validated charset cannot contain a comma).
EXEMPT_JOIN="$(IFS=, ; echo "${EXEMPT_EMAILS[*]-}")"

db_psql() {
  docker compose -f "${COMPOSE_FILE:-docker-compose.prod.yml}" exec -T db psql -X \
    -U "${POSTGRES_USER:-thingery}" -d "${POSTGRES_DB:-thingery}" -t -A "$@"
}

# One row per synthetic seller: id, email, created_at, open/active/total items.
# Data rows always carry 6 fields; the trailing awk drops any stray non-data
# line as defense in depth.
# -F$'\t' (ANSI-C quoting): psql's -F does no escape processing — a literal
# backslash-t would make every row single-field and the sweep would falsely
# report "clean" (review-bot finding on THI-1506).
ROWS=$(db_psql -F$'\t' -c "
  SELECT s.id, coalesce(s.email, '(NULL email)'), s.created_at,
         count(i.id) FILTER (WHERE i.status <> 'deleted') AS items_open,
         count(i.id) FILTER (WHERE i.status = 'active')  AS items_active,
         count(i.id) AS items_total
  FROM sellers s LEFT JOIN items i ON i.seller_id = s.id
  WHERE $PRED
  GROUP BY s.id, s.email, s.created_at
  ORDER BY items_open DESC, items_active DESC, items_total DESC, s.created_at" \
  | awk -F'\t' 'NF >= 6') || { echo "sweep failed: is the compose stack up?" >&2; exit 2; }

# Split classified rows: exempt (standing fixtures) vs deletion-targetable.
# awk re-reads the validated file (the fail-closed parse already ran above);
# EXEMPT_TEXT/SYNTH_TEXT keep the row lines, *_ROWS their counts.
AWK_EXEMPT='BEGIN{while((getline l < exfile) > 0){sub(/\r$/,"",l); if(l!="" && l!~/^#/) ex[l]=1} close(exfile)} NF >= 6 && ($2 in ex)'
AWK_SYNTH='BEGIN{while((getline l < exfile) > 0){sub(/\r$/,"",l); if(l!="" && l!~/^#/) ex[l]=1} close(exfile)} NF >= 6 && ($2 in ex){next} NF >= 6'
EXEMPT_TEXT=$(printf '%s\n' "$ROWS" | awk -F'\t' -v exfile="$EXFILE" "$AWK_EXEMPT")
SYNTH_TEXT=$(printf '%s\n' "$ROWS" | awk -F'\t' -v exfile="$EXFILE" "$AWK_SYNTH")
EXEMPT_ROWS=$(printf '%s\n' "$EXEMPT_TEXT" | grep -c . || true)
SYNTH_ROWS=$(printf '%s\n' "$SYNTH_TEXT" | grep -c . || true)

# Leak accounting uses non-exempt rows only (exempt rows are sanctioned).
OPEN=$(printf '%s\n' "$SYNTH_TEXT" | awk -F'\t' '$4 > 0' | grep -c . || true)
ACTIVE=$(printf '%s\n' "$SYNTH_TEXT" | awk -F'\t' '$5 > 0' | grep -c . || true)

# Dead-exemption alarm (Security THI-4065 R2): a non-empty list that matches
# zero live sellers means the exempted account changed its email or was
# deleted — the exemption silently stopped protecting. Warn loudly; the
# counts above already tell the rest of the story.
if [ "${#EXEMPT_EMAILS[@]}" -gt 0 ] && [ "$EXEMPT_ROWS" -eq 0 ]; then
  echo "WARNING: synthetic-exemptions.txt lists ${#EXEMPT_EMAILS[@]} entr(ies) but 0 live sellers match — dead exemption (email changed or account deleted?)" >&2
fi

if [ "$JSON" = 1 ]; then
  printf '%s\n' "$ROWS" | jq -Rr --arg ex "$EXEMPT_JOIN" 'select(length > 0) | split("\t") |
    (.[1] as $email | ($ex | split(",") | index($email)) as $hit |
    {seller_id: .[0], email: .[1], created_at: .[2],
     items_open: (.[3] | tonumber), items_active: (.[4] | tonumber),
     items_total: (.[5] | tonumber),
     status: (if $hit then "exempt" else "synthetic" end)})' | jq -s '.'
else
  echo "== synthetic fixture sweep (predicate: scripts/synthetic-sellers.sql) =="
  echo "synthetic sellers: $SYNTH_ROWS | exempted: $EXEMPT_ROWS | with open items: $OPEN | with active items: $ACTIVE"
  if [ "$EXEMPT_ROWS" -gt 0 ]; then
    echo "-- exempt: standing fixtures (scripts/synthetic-exemptions.txt; never deletion targets) --"
    printf 'seller_id\topen\tactive\ttotal\temail\tcreated_at\n'
    printf '%s\n' "$EXEMPT_TEXT" | awk -F'\t' '{printf "%s\t%s\t%s\t%s\t%s\t%s\n", $1, $4, $5, $6, $2, $3}'
  fi
  if [ "$SYNTH_ROWS" -gt 0 ]; then
    echo "-- synthetic: deletion-targetable (sweep output is the cleanup worklist, rule 2/rule 4) --"
    printf 'seller_id\topen\tactive\ttotal\temail\tcreated_at\n'
    printf '%s\n' "$SYNTH_TEXT" | awk -F'\t' '{printf "%s\t%s\t%s\t%s\t%s\t%s\n", $1, $4, $5, $6, $2, $3}'
  fi
fi

if [ "$OPEN" -gt 0 ]; then
  echo "LEAK: $OPEN non-exempt synthetic seller(s) still own non-deleted items ($ACTIVE active)." >&2
  echo "Take down same-day (ops-smoke-policy rule 2), then file the scoped purge (rule 4)." >&2
  exit 1
fi

[ "$JSON" = 1 ] || echo "no non-deleted synthetic items outside the exemption list — clean"
exit 0
