# Mirror watchdog (THI-4468)

Digest-drift and freshness detection for the org's ghcr CI mirrors —
`ghcr.io/thingery/node:22-alpine` and `ghcr.io/thingery/pgvector:pg16`, the
verbatim copies of `node:22-alpine` and `pgvector/pgvector:pg16` kept by
[`mirror-sync.yml`](../.github/workflows/mirror-sync.yml) (THI-4401) after
Docker Hub rate-limit lockouts made direct pulls a lottery (2026-12-16).

Companion to `pipeline-watchdog` ([docs/pipeline-watchdog.md](pipeline-watchdog.md)),
which watches the deploy path and Actions liveness; this one watches the
**image supply chain** that CI's `FROM` and service containers depend on.
It is ops tooling only — never deploys, never pushes images (that is
mirror-sync's job). Owner: **DevOps** (Paperclip THI-4468).

| Watch | Cadence | Failure mode it catches | Precedent |
| --- | --- | --- | --- |
| Mirror digest ⊆ current upstream digest set | daily 05:33 UTC | Upstream tag re-published → mirror serves the old bits under the same tag, silently | THI-4420 review of PR #690 (accepted residual risk) |
| Mirror publicly pullable (anonymous) | daily | ghcr package visibility flipped / deleted → CI service containers break at next pull | THI-4401 requirement |
| Mirror-sync freshness | daily | Last successful sync > 24h old → mirrors aging out, rate-limit protection degrading | THI-4401 |

Workflow: `.github/workflows/mirror-watchdog.yml` (script:
`scripts/check-mirror-watchdog.mjs`). Schedule runs after mirror-sync's
04:17 UTC run so one missed sync crosses the 24h bound.

## How it works

- **Digest comparison** — resolves the CURRENT upstream tag's digest set
  (index digest + every descendant manifest digest, recursive) via the
  anonymous registry API (Docker Hub `auth.docker.io` token, `registry-1`
  manifest GETs; ghcr token endpoint for the mirror side) and verifies every
  mirror digest (tag digest + children, if the mirror tag is an index) is in
  that set. **Exact index equality is not required**: the runners' docker
  image store re-publishes the mirror as the linux/amd64 platform manifest —
  observed live on 2026-12-17: `ghcr.io/thingery/node:22-alpine` =
  `sha256:b68355f52e69…`, the amd64 child of upstream's OCI index. The
  invariant that matters for CI is "the mirror serves bytes that exist under
  the upstream tag right now"; an upstream re-publish replaces the whole set,
  so the old mirror digest drops out and drift is detected.
- **Freshness** — newest successful `mirror-sync.yml` run **on the default
  branch** (unfiltered run listing, client-side success + branch filter —
  GitHub's server-side status filter has been observed to omit completed
  runs, THI-2861; PR-branch runs don't refresh production) must be younger
  than 24h. Workflow missing or never-successful are their own findings.
- **Fail direction** — registry/API failures after retries are operational
  errors (exit 2, red run, NO alert issue — retried by the next schedule,
  never misread as healthy). Only genuine drift, an unreachable mirror, or
  staleness become alerts.
- **Signals, in order**: per-run verdict table in the job summary (always,
  even when green); first detection of a condition fails the run
  (`--fail-on-findings`) AND appends to the "Mirror watchdog alerts"
  tracking issue (created on first finding). Dedupe per fingerprint marker
  (`mirror-watchdog-fp=…`): drift fingerprints bind both digests, so a NEW
  upstream re-publish re-alerts while the same drift state reports once;
  staleness re-alerts once per calendar day. Only bot-authored markers count
  toward dedupe.
- **No stored state**: unlike the pipeline watchdog there is no state
  branch — every check re-derives from the registries and run history.

## What each alert means — first response

### Mirror drift: `<image>`

The upstream tag was re-published (or its architecture set changed) and the
mirror still serves the old bits.

1. Run `mirror-sync.yml` via workflow_dispatch (it re-copies verbatim).
2. Re-run `mirror-watchdog.yml` after the sync succeeds. If divergence
   persists after a SUCCESSFUL sync, treat as an **incident** (sync pushing
   stale/foreign bytes) and compare digests by hand:
   `docker buildx imagetools inspect <ref>`.
3. Note the resolution on the alert thread — the tracking issue is the audit
   trail. If CI redness appeared between re-publish and re-sync, re-run the
   affected workflows after the mirror is fresh.

Granularity note: drift is detected at the granularity of the platform
manifests the mirror serves. An upstream re-publish that changes only the
index wrapper (e.g. attestations) while keeping every platform manifest
byte-identical will NOT alert — CI pulls by tag and resolves the same
platform bytes, so behavior is unchanged. Exact-pin semantics are tracked
separately (THI-4467: digest-pinning or package immutability).

### Mirror unreachable: `<image>` (HTTP 401/403/404)

The anonymous pull of the ghcr mirror failed — the package is no longer
publicly pullable (visibility flipped or deleted). CI service containers
cannot authenticate, so this breaks the fleet silently at next pull. Fix:
restore package visibility to public (org package settings), or re-bootstrap
via `mirror-sync.yml` + the `mirror-bootstrap` label path.

### Stale mirror: last successful mirror-sync > 24h ago

The nightly sync did not complete (Actions outage, Docker Hub lockout,
workflow disabled). Check the mirror-sync run history for the failure,
address the cause, re-run the sync manually. The liveness canary in
`pipeline-watchdog` covers the whole-scheduler dead case; this alert covers
the mirror-sync-specific one.

### Mirror-sync workflow missing

`mirror-sync.yml` is gone or renamed — nothing refreshes the mirrors.
Restore the workflow (or update `MIRROR_SYNC_WORKFLOW` if renamed).

## Drills

Prove the detection → alert path end-to-end without touching production
(drill findings live in their own `drill|` fingerprint namespace and can
never suppress a later real alert, THI-2271 class):

- `mirror-watchdog.yml` → workflow_dispatch → `drill_drift: node` —
  compares the real mirror against an injected fake upstream set → drift
  path.
- `workflow_dispatch` → `drill_stale: true` — evaluates staleness against a
  zero threshold → staleness path.
- `dry_run: true` — findings logged only, no issue writes.

A drill run is red (`--fail-on-findings`) and posts a `[DRILL]` alert on the
tracking issue — that comment is the drill receipt.

## Relationship to other layers

- `mirror-sync.yml` (THI-4401) — the fixer; this workflow only detects.
- THI-4467 — digest-pin/immutability hardening (exact-pin semantics).
- `pipeline-watchdog` (THI-2197) — deploy path + Actions liveness; its
  hourly cadence and state branch are deliberately not duplicated here.
- Registry reads are anonymous by design: the watchdog exercises exactly the
  access path CI uses, so a visibility flip is caught by the same check.

## Limitations (accepted, reviewed)

- No content-hash verification of manifest bodies (digest from the
  `Docker-Content-Digest` header, the same channel `docker manifest inspect`
  uses); registry-side TLS is the transport trust.
- Platform-manifest drift granularity (see note above).
- Docker Hub anonymous rate limits can make a run exit 2 (operational,
  retried next schedule) — that is fail-closed, never a false "healthy".
