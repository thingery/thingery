# CI registry mirrors (`ghcr.io/thingery/{node,pgvector}`) — THI-4401

> Thingery is the open item database and MCP server for AI agents to list, find, and trade second-hand goods.

This repo's CI no longer pulls anything from Docker Hub. The two upstream images
CI depends on are mirrored verbatim into the org's ghcr:

| Upstream (Docker Hub)    | Mirror (ghcr)                     | CI consumes (digest pin, THI-4467)                       | Used by                                |
| ------------------------ | --------------------------------- | -------------------------------------------------------- | -------------------------------------- |
| `node:22-alpine`         | `ghcr.io/thingery/node:22-alpine` | `ghcr.io/thingery/node:22-alpine@sha256:b68355f52e…`     | `Dockerfile` build/runtime             |
| `pgvector/pgvector:pg16` | `ghcr.io/thingery/pgvector:pg16`  | `ghcr.io/thingery/pgvector:pg16@sha256:e838cd233b…`      | `verify` service container (`ci.yml`)  |


## Why (incident record, 2026-12-16)

Docker Hub rate-limits **per egress IP across all tenants**. GitHub-hosted
runners share a small egress IP pool, so one bad login/abuse lockout anywhere
in the pool turned `auth.docker.io` 429/401 for **every** repo's anonymous
token fetches — `verify` and `Docker build` went red fleet-wide (runs
49900470886 et al.) while nothing in our code had changed. Retries do not help
deterministically: a mirror-sync pull failed 8× over ~11 minutes before landing
on a clean IP. ghcr is not subject to this per-IP anonymous lockout model.

## Trust chain

Images are copied **verbatim** from the official upstream repos
(`library/node`, `pgvector/pgvector`) by `.github/workflows/mirror-sync.yml` —
never rebuilt, never modified. Every sync records the upstream digest in the
job summary, so a mirror tag can always be traced to the exact upstream image.
Push uses the ephemeral workflow token — no stored secret (THI-3068 pattern).

**The packages must stay public.** `verify`'s service containers initialize
before any workflow step can authenticate, so mirror pulls must work
anonymously. If a package visibility flips to private, `verify` breaks with a
pull-auth error before any step runs.

## Sync mechanics

- `.github/workflows/mirror-sync.yml` runs daily at 04:17 UTC (plus manual
  dispatch). Each job pulls the upstream tag (8 retries with backoff) and
  pushes the retagged image to ghcr.
- Tags track upstream: the mirror tag always points at whatever the upstream
  tag resolves to at sync time. CI does not consume these tags directly —
  see "Digest pins (post-THI-4467)" below for how upstream moves reach CI.
- First-publish bootstrap: label a same-repo PR `mirror-bootstrap` to run the
  sync from that PR's head (this is how the mirrors were created, run
  49905152935, before the mirrored `ci.yml`/`Dockerfile` landed on main).

## Digest pins (post-THI-4467)

CI consumes the mirrors **by digest**, not by tag: the `Dockerfile`
build/runtime stages and `verify`'s pgvector service container pin exact
manifests (current values live in `Dockerfile` and `ci.yml`; the table above
shows them short-form). A mutated or re-pushed mirror tag therefore cannot
silently change what CI runs.

Convergence with upstream is automated: after each daily sync, the
`drift-check` job runs `scripts/update-mirror-pins.sh check`; if upstream
moved, the job opens (or updates) a `chore/mirror-pin-update` PR carrying the
new digests — each verified to be served verbatim by the ghcr mirror before
anything is written. That PR merges like any other (green checks + review),
and merging it is what moves CI onto the new upstream content.

## Runbook: mirror verification / re-publish

1. Check last sync: `gh run list --repo thingery/thingery --workflow mirror-sync --limit 3`.
   Both matrix jobs green + digests in the step summary = healthy.
2. Verify anonymous pull (any box, `docker logout ghcr.io` first):
   `docker pull ghcr.io/thingery/node:22-alpine && docker pull ghcr.io/thingery/pgvector:pg16`
3. Upstream tag moved and CI needs the new content now: run
   `gh workflow run mirror-sync --repo thingery/thingery` and confirm both
   sync jobs green; the `drift-check` job then opens (or updates) a
   `chore/mirror-pin-update` PR — merge it (green checks + review, like any
   PR) to move CI's digest pins onto the new content.
4. Mirror push fails (ghcr outage): CI keeps working off the last synced tag —
   do not point CI back at Docker Hub; wait for ghcr recovery and re-run.
5. Upstream pull fails (Docker Hub lockout recurrence): the 8× retry rides out
   per-IP 429s; if the whole pool is locked, wait — nothing we operate is
   involved.

## Scope

Mirrors serve **CI pulls only** (and are available to self-hosters building
from source). Production deploys pull `ghcr.io/thingery/thingery-app` and
`ghcr.io/thingery/platform-web` from their own pipelines — see
`docs/deploy-vps.md`; the VPS's egress is untouched by the Docker Hub
shared-pool problem.
