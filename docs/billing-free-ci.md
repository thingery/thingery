# Billing-free CI (THI-5654)

> **Update 2026-12-27:** this repository is public, and GitHub-hosted runners
> are free and unlimited for public repositories (they do not draw on the
> private 2,000 min/month quota). The PR-facing workflows (`ci.yml`,
> `content-marker-scan.yml`, `no-private-paths.yml`,
> `actions-security-lint.yml`, `deps-audit-sweep.yml`) are flipped back to
> `ubuntu-latest` so pull requests stop queueing behind the single
> self-hosted runner. Deploy, mirror sync and watchdog, MCP publish, the
> pipeline watchdog and the Paperclip PR wake relay stay self-hosted. The
> private platform repository stays fully self-hosted: its CI would use
> roughly 24k minutes a month. The posture below describes the original
> migration.

## Posture

No paid GitHub Actions billing is in force (THI-5446 rejection rationale,
2026-12-24): GitHub-hosted
minutes are used only within the free monthly quota (2,000 min/mo, private
repos), and that quota is treated as effectively spent. Since the THI-5654
migration (December 2026) **every workflow in this repository runs on the
thinkpad-x270 self-hosted runner — expected hosted usage is ~0 min/month.**

Hosted lanes are not deleted, only unlabeled: any job whose `runs-on` is
flipped back to `ubuntu-latest` becomes "best-effort while free minutes
last", and dies at allocation with the payments/spending-limit annotation
once the quota is exhausted. No billing, no limit raise, no second runner
box without explicit board go (THI-5509 hold).

## Runner

- Single self-hosted runner: `thinkpad-x270`, labels `[self-hosted, linux,
  x64]`, one job at a time (one runner process). It also hosts live
  production-support infrastructure and agent workloads — every CI change
  must respect its load and disk budget.
- Thermal/load reality (THI-5509): 2C/4T, known throttling around 77-78 °C.
  CI is serialized by the runner; workflow-level concurrency shapes the
  queue only.

## Caps (load budget)

- Every workflow carries a top-level `concurrency` group:
  - PR lanes (ci.yml, actions-security-lint, content-marker-scan,
    no-private-paths): group per ref, `cancel-in-progress`
    on `pull_request` only — superseded PR runs cancel; main pushes and
    schedules queue, never cancel (no merged commit loses CI).
  - Release/deploy lanes (deploy.yml `group: deploy`, publish-mcp):
    `cancel-in-progress: false` — a deploy/publish is never cancelled
    mid-flight.
  - Scheduled watchdogs (pipeline-watchdog, mirror-*, and
    deps-audit-sweep): one workflow-wide group, no cancel.
- E2E/test workers stay capped as before (Playwright `workers=2` is the
  platform repo's cap; this repo's suites run single-job).
- Scheduled pile-ups are spaced by design (cron offsets documented in each
  workflow); the single runner serializes anything that still overlaps.

## Required checks (unchanged names)

Branch protection + ruleset `protect-main-adr0007` context names are
**byte-identical** to before the migration — the required-check names are job
display names, and only `runs-on` changed:

| Context | Producing job |
| --- | --- |
| `verify` | ci.yml `verify` |
| `Secret scan (gitleaks)` | ci.yml `secrets` |
| `no-private-paths` | no-private-paths.yml `no-private-paths` |
| `PR added-line content markers (docs/, scripts/)` | content-marker-scan.yml `pr-scan` |

Security gates (gitleaks, content markers, no-private-paths, tracked-tree
guard, zizmor/actionlint, workflow-interpolation) still run on **every PR**,
now self-hosted.

## Host-port mapping on the shared runner host

Host port 5432 is permanently occupied on the runner host (a live compose
Postgres binds `127.0.0.1:5432`), so the Postgres **service containers** in
ci.yml `verify` and publish-mcp.yml map **`127.0.0.1:55432:5432`**, with
`DATABASE_URL` pointing at `localhost:55432`. The single runner serializes
jobs, so the mapping cannot self-collide. The mapping is identical for a
hosted flip-back (hosted runners have all ports free). Both host publishes
are loopback-bound (THI-5690): Actions jobs and local dev connect on
localhost, so nothing ever needed the LAN-reachable 0.0.0.0 default.

## Runner-host disk hygiene

The runner host is persistent, so CI now cleans up after itself:

- ci.yml `docker-runtime`: removes `thi2333-runtime-gate:ci` after the gate
  (fixed tag would turn dangling on every run).
- deploy.yml `build-app-image`: removes the local `sha-<commit>` image after
  the registry digest is captured (ghcr is the source of truth; the VPS
  wrapper pulls by digest).
- mirror-sync.yml `mirror`: dangling-only `docker image prune -f` after the
  sync. Never `prune -a` — the host runs live containers.

BuildKit layer cache is left in place (docker's default GC bounds it); it
makes repeat builds faster.

## Fork PRs

External fork PRs cannot execute on self-hosted runners without an explicit
opt-in, and do not receive secrets. If hosted lanes stay off (the default
under this posture), a fork PR simply never gets green required checks and
cannot merge — the gate stays closed, which is the intended direction. Any
change to that setting is a Security decision (ADR 0007 merge-gate domain).

### Verification cadence (THI-5673)

The opt-in (`fork-pr-workflows-private-repos`) is private-repo-only: while the
repo is public, GitHub itself forbids fork-PR workflows on self-hosted runners
and the settings endpoint is unreachable. The weekly sweep
(`deps-audit-sweep.yml`) asserts this posture fail-closed: the repo must still
be public (hard check — visibility drift fails the step and files an alert),
and wherever the settings endpoint is readable the opt-in master switch must
be off (403/404 on a public repo are logged as inconclusive, not failing — the
public-visibility check carries the alert budget). DevOps re-verifies both
levels (repo + org) with owner creds whenever org/repo Actions settings
change, and at least quarterly. Any change to the setting is a Security
decision (ADR 0007 merge-gate domain) — never flipped from ops tooling.

## Flip-back path (documented rollback)

Re-restore a hosted lane per job by setting `runs-on: ubuntu-latest` (the
`verify`/publish Postgres mapping stays `127.0.0.1:55432:5432` either way), and
re-pointing any concurrency group if hosted parallelism is wanted again.
ci.yml documents the flip-back inline at the top concurrency block.

## Platform repo

thingery/platform was already 100% self-hosted (THI-5042/THI-683 lineage);
THI-5654 changed nothing there.
