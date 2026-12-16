#!/usr/bin/env bash
# Secret-scans the contents of a packed .mcpb bundle (THI-4229).
#
#   bash scripts/check-mcpb-secrets.sh <bundle.mcpb> [<bundle2.mcpb> ...]
#
# The bundle is published as a public GitHub release asset, so nothing
# credential-shaped may ride inside it: unpacks each artifact to a temp dir
# and greps for Thingery API keys, provider token prefixes, PEM private keys
# and credentialed database URLs.
#
# Fail closed (THI-4309): exit 0 only when the scan actually ran and found
# nothing. 1 = a pattern matched, a grep scan error occurred, or the bundle
# could not be unpacked — a scan that could not complete is treated as dirty,
# never as clean. The packed bundle contains exactly the staged files
# (manifest.json, mcp-proxy.mjs, icon.png — see scripts/pack-mcpb.mjs), but
# this scans whatever actually shipped, and binary members (the icon) are
# scanned as text (-a) rather than skipped (-I): a secret smuggled into bytes
# must still trip. Regression tests: tests/mcpb-secret-scan.test.ts.

set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "usage: $0 <bundle.mcpb> [...]" >&2
  exit 2
fi

PATTERN='thg_[A-Za-z0-9]{8,}'
PATTERN="${PATTERN}|sk-ant-"
PATTERN="${PATTERN}|-----BEGIN [A-Z ]*PRIVATE KEY-----"
PATTERN="${PATTERN}|ghp_[A-Za-z0-9]{20,}"
PATTERN="${PATTERN}|github_pat_[A-Za-z0-9_]{20,}"
PATTERN="${PATTERN}|xox[bap]-[A-Za-z0-9-]{10,}"
PATTERN="${PATTERN}|postgres(ql)?://[^\"']+:[^@\"']+@"

# Temp dirs are queued and removed once, on EXIT: a per-iteration `trap … EXIT`
# replaces (not queues) the handler, leaking every temp dir but the last on
# multi-bundle runs until the CI runner is disposed (THI-4309 nit).
TMP_DIRS=()
cleanup() {
  rm -rf "${TMP_DIRS[@]}"
}
trap cleanup EXIT

for bundle in "$@"; do
  tmp="$(mktemp -d)"
  TMP_DIRS+=("$tmp")
  unzip -q "$bundle" -d "$tmp"
  # grep exit 0 = match (leak); 1 = no match (clean); >=2 = scan error. The
  # old `if grep …` conflated 1 and 2, so a failed scan read as clean — that
  # is fail-open. Only a completed, empty scan passes.
  grep_status=0
  grep -raE -- "$PATTERN" "$tmp" || grep_status=$?
  if [ "$grep_status" -ne 1 ]; then
    if [ "$grep_status" -eq 0 ]; then
      echo "FAIL: credential-shaped string found in $bundle (see matches above)" >&2
    else
      echo "FAIL: secret scan of $bundle errored (grep exit $grep_status); treating as dirty" >&2
    fi
    exit 1
  fi
  echo "bundle contents clean: $bundle"
done
