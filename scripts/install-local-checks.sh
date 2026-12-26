#!/usr/bin/env bash
# Opt this clone into the humans' fast path: every `git push` first runs
# scripts/check-all.sh (CI's PR checks, locally). Agents do not run this.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
git config core.hooksPath .githooks
git config thingery.localChecks true
echo "Local checks on: every push runs scripts/check-all.sh. Undo with: git config thingery.localChecks false"
