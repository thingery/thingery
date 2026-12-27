#!/usr/bin/env bash
# check-all.sh — run CI's pull-request checks locally, for the humans' fast path.
#
# Fede and Isaac may merge their own PRs without waiting for the self-hosted
# runner, provided this script passed on the branch first (AGENTS.md rule 1).
# The required checks (verify, Secret scan, no-private-paths, PR added-line
# content markers) always run here, plus the cheap guards from ci.yml. CI still
# runs everything on main after the merge, so anything skipped here is caught
# there.
#
# Not mirrored: the Docker-based jobs (runtime image build, ignore-pattern
# matrix, prod compose guards) and the MCPB bundle; they run when Docker is up
# and the diff touches their files (CHECK_DOCKER=1 forces them).
#
# Tests need the local test database (localhost:5432 by default); the script
# runs the migrations first, as CI does, and refuses the dev-data database.
#
# Usage: scripts/check-all.sh   (from anywhere inside the repo)
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

git fetch --quiet --no-tags origin main
base="$(git merge-base origin/main HEAD)"

changed() { git diff --name-only "$base" HEAD -- "$@" | grep -q .; }
step() { printf '\n==> %s\n' "$*"; }

step "Secret scan (gitleaks) on $base..HEAD"
command -v gitleaks >/dev/null 2>&1 || { echo "gitleaks is not installed. Run: brew install gitleaks" >&2; exit 1; }
gitleaks git . --config .gitleaks.toml --redact --no-banner --log-opts="$base..HEAD"

step "no-private-paths"
private="$(git diff --name-only --diff-filter=ACMRT "$base"...HEAD | grep -E '^(apps|deploy|billing|ops|website)/' || true)"
if [ -n "$private" ]; then
  echo "Company-private paths must not live in the public repo (they belong in the private platform repo):" >&2
  echo "$private" >&2
  exit 1
fi

step "PR added-line content markers"
bash .github/scripts/check-company-markers.sh pr origin/main

step "Workflow script-injection guard"
bash scripts/check-workflow-interpolation.sh

step "verify: typecheck, build, migrations, tests"
# The suites TRUNCATE tables: never let them near the local dev-data database.
case "${DATABASE_URL:-}" in
  *:54330*) echo "DATABASE_URL points at the dev-data database (port 54330). Unset it or use the test DB on 5432." >&2; exit 1 ;;
esac
npm run -s typecheck
npm run -s build
npx tsx scripts/migrate.ts || {
  echo "Cannot migrate the test database. Start it with: docker compose up -d db" >&2
  echo "(and stop any other Postgres listening on localhost:5432)." >&2
  exit 1
}
npm test

step "OpenAPI bridge lint"
npm run -s openapi:lint

if [ "${CHECK_DOCKER:-0}" = "1" ] || { docker info >/dev/null 2>&1 && changed .gitignore .dockerignore Dockerfile docker-compose.prod.yml; }; then
  step "Ignore-pattern matrix + prod compose guards (Docker)"
  bash scripts/check-ignore-matrix.sh
  bash tests/compose-prod.test.sh
fi

printf '\nAll local checks passed.\n'
