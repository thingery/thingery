#!/usr/bin/env bash
# Secret-scans the contents of a packed .mcpb bundle (THI-4229).
#
#   bash scripts/check-mcpb-secrets.sh <bundle.mcpb> [<bundle2.mcpb> ...]
#
# The bundle is published as a public GitHub release asset, so nothing
# credential-shaped may ride inside it: unpacks each artifact to a temp dir
# and greps for Thingery API keys, provider token prefixes, PEM private keys
# and credentialed database URLs. Exit 0 = clean; 1 = a pattern matched or
# the bundle could not be unpacked. The packed bundle contains exactly the
# staged files (manifest.json, mcp-proxy.mjs, icon.png — see
# scripts/pack-mcpb.mjs), but this scans whatever actually shipped.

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

for bundle in "$@"; do
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  unzip -q "$bundle" -d "$tmp"
  # grep exit 1 = no match = clean; invert so clean passes under set -e.
  if grep -rEI "$PATTERN" "$tmp"; then
    echo "FAIL: credential-shaped string found in $bundle (see matches above)" >&2
    exit 1
  fi
  echo "bundle contents clean: $bundle"
done
