#!/usr/bin/env bash
# compose-prod.test.sh — THI-5019 guard matrix for docker-compose.prod.yml.
#
# Runs the real `docker compose ... config` (docker CLI with the compose
# plugin required) against the production compose file and asserts:
#   (a) unset APP_IMAGE_TAG    -> non-zero, message carries THI-5019 + APP_IMAGE_TAG
#   (b) APP_IMAGE_TAG=sha-local   -> resolves ghcr.io/thingery/thingery-app:sha-local
#   (c) APP_IMAGE_TAG=sha-abc123  -> resolves
#   (d) empty  APP_IMAGE_TAG=     -> non-zero (empty counts as unpinned)
#   (e) POSTGRES_PASSWORD:? guard still enforced
#   (f) resolved config contains NO INTERNAL_API_TOKEN (self-hoster contract:
#       the token lives only in the VPS-only platform web overlay)
#   (g) scripts/app-image-pin.inc.sh: env -> pin file -> running container ->
#       abort (exit 2, THI-5019 line), with docker stubbed so no real daemon
#       or stack is consulted
#
# CI: .github/workflows/ci.yml `compose-guard` job. Local: bash tests/compose-prod.test.sh
# shellcheck shell=bash disable=SC2016  # single-quoted bash -c below is intentional

set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL - $1"; }

# run_config: run `docker compose config` with the given env additions.
# Sets globals RC / OUT / ERR.
run_config() {
  OUT=$(env "$@" docker compose -f docker-compose.prod.yml config 2>/tmp/thi5019-stderr)
  RC=$?
  ERR=$(cat /tmp/thi5019-stderr)
}
cleanup() { rm -f /tmp/thi5019-stderr; }
trap cleanup EXIT

# --- (a) unset APP_IMAGE_TAG -> hard fail with THI-5019 message ---------------
# POSTGRES_PASSWORD is provided so the app image line is the FIRST interpolation
# failure (compose reports one error per run; db comes first in file order).
run_config POSTGRES_PASSWORD=probe
if [ "$RC" -ne 0 ]; then
  if printf '%s' "$ERR" | grep -q 'THI-5019' && printf '%s' "$ERR" | grep -q 'APP_IMAGE_TAG'; then
    pass "(a) unset APP_IMAGE_TAG -> non-zero + THI-5019 message"
  else
    fail "(a) unset APP_IMAGE_TAG: non-zero but message lacks THI-5019/APP_IMAGE_TAG: $ERR"
  fi
else
  fail "(a) unset APP_IMAGE_TAG resolved without error (guard missing)"
fi

# --- (b) sha-local resolves ----------------------------------------------------
run_config POSTGRES_PASSWORD=probe APP_IMAGE_TAG=sha-local
if [ "$RC" -eq 0 ] && printf '%s' "$OUT" | grep -q 'ghcr.io/thingery/thingery-app:sha-local'; then
  pass "(b) APP_IMAGE_TAG=sha-local resolves"
else
  fail "(b) APP_IMAGE_TAG=sha-local (rc=$RC)"
fi

# --- (c) explicit pin resolves -------------------------------------------------
run_config POSTGRES_PASSWORD=probe APP_IMAGE_TAG=sha-abc123
if [ "$RC" -eq 0 ] && printf '%s' "$OUT" | grep -q 'ghcr.io/thingery/thingery-app:sha-abc123'; then
  pass "(c) APP_IMAGE_TAG=sha-abc123 resolves"
else
  fail "(c) APP_IMAGE_TAG=sha-abc123 (rc=$RC)"
fi

# --- (d) empty APP_IMAGE_TAG counts as unpinned --------------------------------
run_config POSTGRES_PASSWORD=probe APP_IMAGE_TAG=
if [ "$RC" -ne 0 ] && printf '%s' "$ERR" | grep -q 'THI-5019'; then
  pass "(d) empty APP_IMAGE_TAG -> non-zero + THI-5019"
else
  fail "(d) empty APP_IMAGE_TAG (rc=$RC)"
fi

# --- (e) POSTGRES_PASSWORD:? guard still enforced ------------------------------
run_config APP_IMAGE_TAG=sha-abc123
if [ "$RC" -ne 0 ] && printf '%s' "$ERR" | grep -q 'POSTGRES_PASSWORD'; then
  pass "(e) POSTGRES_PASSWORD:? still enforced"
else
  fail "(e) POSTGRES_PASSWORD guard (rc=$RC): $ERR"
fi

# --- (f) no INTERNAL_API_TOKEN anywhere in the resolved config -----------------
run_config POSTGRES_PASSWORD=probe APP_IMAGE_TAG=sha-abc123
if [ "$RC" -eq 0 ] && ! printf '%s' "$OUT" | grep -q 'INTERNAL_API_TOKEN'; then
  pass "(f) no INTERNAL_API_TOKEN in resolved config (self-hoster contract)"
else
  fail "(f) INTERNAL_API_TOKEN leaked into public compose config (or config failed rc=$RC)"
fi

# --- (g) pin helper (scripts/app-image-pin.inc.sh), docker stubbed -------------
# shellcheck disable=SC2016  # single-quoted bash -c on purpose: APP_IMAGE_TAG must expand in the CHILD shell
STUB_DIR=$(mktemp -d)
cat > "$STUB_DIR/docker" <<'EOF'
#!/usr/bin/env bash
# Test stub: emulates `docker inspect thingery-app-1 --format '{{index .Config.Image}}'`.
if [ "${1:-}" = "inspect" ]; then
  if [ -n "${THI5019_STUB_CTR_IMAGE:-}" ]; then
    printf '%s\n' "$THI5019_STUB_CTR_IMAGE"
    exit 0
  fi
  exit 1 # no such container
fi
echo "stub: unexpected docker call: $*" >&2
exit 99
EOF
chmod +x "$STUB_DIR/docker"
PIN_ENV=(PATH="$STUB_DIR:$PATH" APP_IMAGE_TAG= THINGERY_APP_IMAGE_PIN_FILE="$STUB_DIR/absent-pin" THI5019_STUB_CTR_IMAGE=)

# (g1) nothing resolves -> exit 2 with the THI-5019 line
OUT=$(env "${PIN_ENV[@]}" bash -c 'source scripts/app-image-pin.inc.sh; echo "$APP_IMAGE_TAG"' 2>&1)
RC=$?
if [ "$RC" -eq 2 ] && printf '%s' "$OUT" | grep -q 'THI-5019: cannot resolve APP_IMAGE_TAG'; then
  pass "(g1) helper aborts exit 2 with THI-5019 line when nothing resolves"
else
  fail "(g1) helper abort (rc=$RC): $OUT"
fi

# (g2) env wins (docker stub must never even be consulted)
OUT=$(env "${PIN_ENV[@]}" APP_IMAGE_TAG=sha-envpin bash -c 'source scripts/app-image-pin.inc.sh; echo "$APP_IMAGE_TAG"' 2>&1)
RC=$?
if [ "$RC" -eq 0 ] && [ "$OUT" = "sha-envpin" ]; then
  pass "(g2) helper: env wins"
else
  fail "(g2) helper env-win (rc=$RC): $OUT"
fi

# (g3) pin file used when env empty (docker stub must not be consulted)
printf 'sha-filepin\n' > "$STUB_DIR/pin"
OUT=$(env "${PIN_ENV[@]}" THINGERY_APP_IMAGE_PIN_FILE="$STUB_DIR/pin" bash -c 'source scripts/app-image-pin.inc.sh; echo "$APP_IMAGE_TAG"' 2>&1)
RC=$?
if [ "$RC" -eq 0 ] && [ "$OUT" = "sha-filepin" ]; then
  pass "(g3) helper: pin file used"
else
  fail "(g3) helper pin-file (rc=$RC): $OUT"
fi

# (g4) running container fallback when env+file absent
OUT=$(env "${PIN_ENV[@]}" THI5019_STUB_CTR_IMAGE='ghcr.io/thingery/thingery-app:sha-ctrpin' bash -c 'source scripts/app-image-pin.inc.sh; echo "$APP_IMAGE_TAG"' 2>&1)
RC=$?
if [ "$RC" -eq 0 ] && [ "$OUT" = "sha-ctrpin" ]; then
  pass "(g4) helper: running container fallback"
else
  fail "(g4) helper container fallback (rc=$RC): $OUT"
fi

rm -rf "$STUB_DIR"

# --- syntax-check the adopters (sourcing must not break the scripts) ----------
for f in scripts/daily-metrics.sh scripts/metrics-rollup.sh scripts/weekly-tool-calls.sh scripts/check-fixture-leaks.sh; do
  if bash -n "$f"; then
    pass "bash -n $f"
  else
    fail "bash -n $f"
  fi
done

echo "-----"
echo "pass=$PASS fail=$FAIL"
[ "$FAIL" -eq 0 ]
