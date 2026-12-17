#!/usr/bin/env bash
# Digest-pin integrity for the ghcr.io/thingery Docker Hub mirrors (THI-4467).
#
# ci.yml and Dockerfile consume ghcr.io/thingery/node:22-alpine and
# ghcr.io/thingery/pgvector:pg16 — org mirrors of library/node and
# pgvector/pgvector copied verbatim by mirror-sync.yml. The mirror tags are
# mutable (every upstream re-publish re-pushes them), and anyone with repo
# write could re-push a tampered tag. Consumption is therefore pinned BY
# DIGEST: CI always pulls the exact manifest the pins say, so a mutated
# mirror tag can never silently change what CI builds or tests.
#
# The pinned digest is the UPSTREAM linux/amd64 manifest digest (the mirror
# is an amd64-only verbatim copy — `docker pull` + `docker tag` + `docker
# push`, see mirror-sync.yml — so a healthy system satisfies
#   pinned == ghcr mirror tag == upstream linux/amd64 manifest).
#
# Modes:
#   check (default)  verify every mirror ref in Dockerfile + ci.yml is
#                    digest-pinned, consistent across files, and equal to the
#                    live ghcr mirror tag AND the current upstream
#                    linux/amd64 digest. Exit codes:
#                      0  converged (pin == mirror == upstream)
#                      1  drift: upstream re-published the tag and the mirror
#                         followed — pins are stale. mirror-sync.yml's
#                         drift-check job fails on this and opens the
#                         digest-update PR that re-pins consumption.
#                      2  unpinned or inconsistent mirror refs in the
#                         tracked files (pin hygiene broken — the daily
#                         drift-check goes red, and ci.yml's offline
#                         hygiene step (THI-4484) fails the PR that
#                         introduced the breakage)
#                      3  mirror anomaly: the ghcr tag matches neither the
#                         pins nor upstream (possible mirror tampering or a
#                         failed sync). NEVER auto-updated — needs eyes;
#                         the THI-4468 watchdog owns the escalation signal.
#                      4  operational failure (registry unreachable after
#                         retries)
#   hygiene          offline subset of check (THI-4484): only the exit-2
#                    conditions above — every mirror ref digest-pinned and
#                    consistent across files. No registry access, so CI can
#                    gate every PR on it (wired into ci.yml's verify job);
#                    exit codes 0 (hygiene ok) and 2 (hygiene broken) only.
#   --write          rewrite the pins to the current upstream linux/amd64
#                    digests. Refuses (exit 3) unless the ghcr mirror already
#                    serves exactly those manifests, so this only ever pins
#                    content the sync verified verbatim. Refuses (exit 2)
#                    when a consumer is missing or inconsistently pinned:
#                    --write re-pins existing consumption, it never adds a
#                    first pin or picks between conflicting ones.
#
# Upstream/mirror digest discovery is metadata-only (docker buildx
# imagetools inspect — no image pulls), with the same Docker Hub 429
# backoff pattern as mirror-sync.yml. Run from anywhere in the repo:
#   bash scripts/update-mirror-pins.sh check    # full three-way (network)
#   bash scripts/update-mirror-pins.sh hygiene  # offline pin-presence gate
#   bash scripts/update-mirror-pins.sh --write  # re-pin to upstream (network)
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# Files whose mirror refs must stay digest-pinned (single source of truth
# for what CI consumes; docker-compose.prod.yml builds the same Dockerfile).
FILES=(Dockerfile .github/workflows/ci.yml)

# upstream_ref|mirror_ref pairs — keep in sync with mirror-sync.yml's matrix.
PAIRS=(
  "docker.io/library/node:22-alpine|ghcr.io/thingery/node:22-alpine"
  "docker.io/pgvector/pgvector:pg16|ghcr.io/thingery/pgvector:pg16"
)

# retry_inspect REF — print `docker buildx imagetools inspect` output,
# retrying on failure (Docker Hub 429s are per-IP; retries land elsewhere).
retry_inspect() {
  local ref="$1" i out
  for i in 1 2 3 4 5 6 7 8; do
    if out=$(docker buildx imagetools inspect "$ref" 2>&1); then
      printf '%s\n' "$out"
      return 0
    fi
    echo "inspect $ref attempt $i failed (likely shared-IP rate limit); backing off" >&2
    sleep $((i * 5))
  done
  echo "inspect $ref failed after 8 attempts" >&2
  return 1
}

# upstream_amd64_digest REF — digest of REF's linux/amd64 child manifest
# (the exact manifest the mirror sync copies). Fails when the parse yields
# nothing (format regression — loud, not silent).
upstream_amd64_digest() {
  local d
  d=$(retry_inspect "$1" | awk '
    /^ +Name: +.+@sha256:[0-9a-f]{64}$/ { d = $NF; sub(/.*@/, "", d) }
    /^ +Platform: +linux\/amd64$/       { print d; exit }
  ')
  [[ "$d" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    echo "FAIL: could not parse linux/amd64 digest from upstream $1 (buildx output format changed?)" >&2
    return 1
  }
  printf '%s\n' "$d"
}

# mirror_digest REF — digest the ghcr tag currently serves.
mirror_digest() {
  local d
  d=$(retry_inspect "$1" | awk '/^Digest: +/ { print $2; exit }')
  [[ "$d" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    echo "FAIL: could not parse tag digest for $1" >&2
    return 1
  }
  printf '%s\n' "$d"
}

# escape_re S — literal-string escape for grep -E.
escape_re() { printf '%s' "$1" | sed -e 's/[][^.*+?(){}|\\$]/\\&/g'; }

# pinned_digests REF — distinct digests pinned for REF across FILES.
pinned_digests() {
  local ref esc
  esc=$(escape_re "$1")
  grep -hoE "${esc}@sha256:[0-9a-f]{64}" "${FILES[@]}" 2>/dev/null \
    | sed -e 's/.*@//' | sort -u || true
}

# bare_ref_count REF — occurrences of REF without a digest suffix (unpinned).
bare_ref_count() {
  local ref esc total pinned
  esc=$(escape_re "$1")
  total=$(grep -hoE "${esc}(@sha256:[0-9a-f]{64})?" "${FILES[@]}" 2>/dev/null | wc -l)
  pinned=$(grep -hoE "${esc}@sha256:[0-9a-f]{64}" "${FILES[@]}" 2>/dev/null | wc -l)
  echo $((total - pinned))
}

# rewrite_pins REF NEW_DIGEST — replace REF's pinned digest in FILES.
rewrite_pins() {
  local ref="$1" new="$2" esc f
  esc=$(escape_re "$1")
  for f in "${FILES[@]}"; do
    sed -i -E "s|${esc}@sha256:[0-9a-f]{64}|${ref}@${new}|g" "$f"
  done
}

# --- --write mode -------------------------------------------------------
# Re-pin to current upstream digests. Only proceeds when the ghcr mirror
# tag already serves exactly the upstream amd64 manifest (the sync verified
# the copy), so this never pins content the mirror doesn't serve.
if [[ "${1:-check}" == "--write" ]]; then
  changed=0
  for pair in "${PAIRS[@]}"; do
    up_ref=${pair%%|*}
    mirror_ref=${pair##*|}
    up=$(upstream_amd64_digest "$up_ref")
    mi=$(mirror_digest "$mirror_ref")
    if [[ "$mi" != "$up" ]]; then
      echo "FAIL: refusing to re-pin $mirror_ref — mirror serves $mi, upstream $up (sync first, then retry)" >&2
      exit 3
    fi
    mapfile -t pins < <(pinned_digests "$mirror_ref")
    if (( ${#pins[@]} == 0 )); then
      echo "FAIL: no digest pin for $mirror_ref in $(printf '%s ' "${FILES[@]}") — nothing written; --write re-pins existing consumption, it does not add a first pin (hygiene exit 2)" >&2
      exit 2
    fi
    if (( ${#pins[@]} > 1 )); then
      echo "FAIL: inconsistent pins for $mirror_ref (${pins[*]}) — nothing written; fix pin hygiene first, --write will not pick between pins" >&2
      exit 2
    fi
    if [[ "${pins[0]}" == "$up" ]]; then
      echo "ok: $mirror_ref already pinned to $up"
      continue
    fi
    rewrite_pins "$mirror_ref" "$up"
    echo "re-pinned $mirror_ref: ${pins[0]} -> $up"
    changed=$((changed + 1))
  done
  if (( changed == 0 )); then
    echo "pins already current; nothing to write"
  fi
  exit 0
fi

# --- hygiene mode (offline subset of check; THI-4484) ---------------------
# PR-gated in ci.yml's verify job: exit-2 conditions only (pin presence and
# consistency), no registry reads — a PR that breaks pin hygiene fails
# itself instead of waiting for the next daily drift-check to go red.
if [[ "${1:-check}" == "hygiene" ]]; then
  exit_code=0
  for pair in "${PAIRS[@]}"; do
    mirror_ref=${pair##*|}
    mapfile -t pins < <(pinned_digests "$mirror_ref")
    bare=$(bare_ref_count "$mirror_ref")
    if (( bare > 0 )); then
      echo "FAIL: $mirror_ref appears $bare time(s) WITHOUT a @sha256 digest pin ($(printf '%s ' "${FILES[@]}"))" >&2
      exit_code=2
    elif (( ${#pins[@]} == 0 )); then
      echo "FAIL: $mirror_ref not found in $(printf '%s ' "${FILES[@]}") — pin or remove the consumer" >&2
      exit_code=2
    elif (( ${#pins[@]} > 1 )); then
      echo "FAIL: inconsistent pins for $mirror_ref: ${pins[*]}" >&2
      exit_code=2
    else
      echo "ok: $mirror_ref pinned (${pins[0]})"
    fi
  done
  if (( exit_code == 0 )); then
    echo "mirror pin hygiene ok (digest VALUES are compared by check mode / drift-check)"
  fi
  exit "$exit_code"
fi

# --- check mode (default) ------------------------------------------------
exit_code=0
for pair in "${PAIRS[@]}"; do
  up_ref=${pair%%|*}
  mirror_ref=${pair##*|}
  echo "== $mirror_ref (upstream $up_ref)"

  if ! up=$(upstream_amd64_digest "$up_ref"); then
    echo "FAIL: upstream digest unavailable for $up_ref" >&2
    exit_code=4
    continue
  fi
  if ! mi=$(mirror_digest "$mirror_ref"); then
    echo "FAIL: mirror digest unavailable for $mirror_ref" >&2
    exit_code=4
    continue
  fi
  mapfile -t pins < <(pinned_digests "$mirror_ref")
  bare=$(bare_ref_count "$mirror_ref")

  if (( bare > 0 )); then
    echo "FAIL: $mirror_ref appears $bare time(s) WITHOUT a @sha256 digest pin ($(printf '%s ' "${FILES[@]}"))" >&2
    exit_code=2
    continue
  fi
  if (( ${#pins[@]} == 0 )); then
    echo "FAIL: $mirror_ref not found in $(printf '%s ' "${FILES[@]}") — pin or remove the consumer" >&2
    exit_code=2
    continue
  fi
  if (( ${#pins[@]} > 1 )); then
    echo "FAIL: inconsistent pins for $mirror_ref: ${pins[*]}" >&2
    exit_code=2
    continue
  fi
  p=${pins[0]}

  echo "   pin:     $p"
  echo "   mirror:  $mi"
  echo "   upstream:$up"

  if [[ "$p" == "$mi" && "$mi" == "$up" ]]; then
    echo "   ok: pin == mirror == upstream"
  elif [[ "$mi" == "$up" ]]; then
    echo "DRIFT: upstream re-published; mirror followed; pins stale ($p -> $up)" >&2
    [[ $exit_code -lt 1 ]] && exit_code=1
  else
    echo "ANOMALY: mirror tag matches neither pins nor upstream (pin $p, mirror $mi, upstream $up) — possible mirror tampering or failed sync; needs eyes, not an auto-update" >&2
    exit_code=3
  fi
done

if (( exit_code == 0 )); then
  echo "all mirror pins converged"
fi
exit "$exit_code"
