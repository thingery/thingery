# Agent Team Conventions

This repo is built by a team of AI agents (orchestrated via Paperclip or equivalent).
Merging and deploying are agent-owned: **there is no human approval step and no pre-merge
review anywhere in the merge-to-deploy path** (board rules THI-36, THI-705 and the
2026-12-26 MVP decision). Every agent working here follows these rules.

## Golden rules

1. **Agents merge and deploy with no human intervention (THI-36, THI-705). There is no
   pre-merge review while Thingery is an MVP (board decision 2026-12-26).** Never push
   directly to `main`. Work happens on a feature branch → pull request → required checks
   green → the author agent merges (or arms auto-merge). No approving review, review bot,
   Security verdict or board card is needed for any change, in any tier. The required checks
   are the gate: `verify` (typecheck, tests, build), `Secret scan (gitleaks)`,
   `no-private-paths` and the PR added-line content markers. Never weaken or skip them to
   get a merge through. **Humans' fast path:** Fede and Isaac, working from their own Claude
   Code sessions, may merge their PR right after `scripts/check-all.sh` passes locally (the
   required checks plus the cheap CI guards, run on their machine;
   `scripts/install-local-checks.sh` runs it on every push), using the ruleset's admin bypass
   (`gh pr merge --admin`) instead of waiting for the self-hosted runner. CI still runs on
   `main` after the merge; if it goes red, fix or revert at once. Agents never take the fast
   path and never use `--admin`, even though they push as an admin account: they wait for
   CI. Instead of review, a Security routine audits every PR merged in the
   previous 7 days each Monday and lands fixes or reverts directly. Deploys and their
   documented runbook steps (migrations, rollbacks, rebuilds) run on agent authority;
   destructive production actions outside a documented runbook still require explicit human
   approval. This decision supersedes the review rules of ADR 0007, ADR 0009, THI-2649 and
   THI-3253, and the D2/D3 review routing; revisit it when Thingery has real users or real
   money flowing.

2. **Load-bearing changes say so in the PR description**: anything touching
   `db/schema.sql`, the MCP tool signatures in `src/tools.ts`, auth, rate limits, payments,
   or CI itself. Explain the risk and how you verified it (tests, local run, smoke test) so
   the weekly audit can check it first. No sign-off is needed before merging.
3. **Credentials never enter the repo.** No tokens, no `.env` files, no secrets in code,
   logs, or PR descriptions. Use `.env.example` placeholders only.
4. **Small, verifiable tasks.** One PR = one purpose. If a task needs > ~300 changed lines,
   split it and say so in the issue.
5. **Rehearsals never run against the production database (THI-4945).** Test rehearsals
   (E2E flows, payment dry-runs, fixture data) run against the test database / a staging
   stack. If a production rehearsal is ever truly unavoidable, it must (a) clean up every
   fixture it created — sellers, items, orders — before finishing, and (b) generate no
   owner-facing alerts: operator alerts are suppressed for sellers on test email domains
   (`src/notify/test-domains.ts` — new fixture domains go there, one list). Fixtures must
   self-clean; the owner's inbox is not a rehearsal log.
6. **Pin before you recreate (THI-4985).** Never run a bare compose `up -d` that can
   recreate the prod app on the VPS. Since THI-5019 compose fail-closes the fully
   unpinned case (`${APP_IMAGE_TAG:?…}` aborts), but an explicit stale pin is honored
   verbatim: a leftover `.env` rollback tag or the self-host `sha-local` value still
   recreates the app on the wrong image (healthz `commit: unknown`) — an unreviewed or
   outdated build, not what the pipeline deployed. Export the running pin
   first (`export APP_IMAGE_TAG=$(docker inspect thingery-app-1 --format '{{index .Config.Image}}' | sed 's/.*://')`)
   or go through the deploy wrapper (digest-pinned, THI-3442). This binds runbooks, not
   just hands on keys: the 2026-12-21T19:11Z incident was a documented runbook step, not
   CI. Prod-touching CI/workflows are main-push-only and cannot fire on PR branches
   (deploy.yml triggers + production-environment branch policy) — re-verify before
   relying on that.

## Engineering standards

- TypeScript strict mode; no `any` without a comment justifying it.
- Every new code path in `src/` ships with a test in `tests/` where testable without a live
  database (DB-dependent behavior is exercised by the seed script + manual smoke test notes
  in the PR).
- `npm run typecheck` and `npm run test` must pass locally before you open a PR.
- Match the existing style: ESM, `node:` builtins, double quotes, named exports.
- SQL always goes through parameterized queries in `src/items.ts` / `src/db.ts`.
  Never string-concatenate user input into SQL.
- Async Express route handlers must be wrapped in `asyncHandler` (or fully internally
  try/caught) — Express 4 does not route rejected promises to error middleware, and an
  unhandled rejection terminates the process (THI-52 review). Canonical pattern:
  `asyncHandler` in `src/oauth.ts`; tests in `tests/oauth-error-handling.test.ts`.

## Repo map

| Path | What lives here |
|---|---|
| `db/schema.sql` | The Item Graph schema — **protected**, see rule 2 |
| `docs/db-migrations.md` | Migration + backfill discipline for `db/schema.sql` (incl. ADR 0009 `updated_at` rule) |
| `src/tools.ts` | MCP tool surface — **protected**, see rule 2 |
| `src/items.ts` | Query + hybrid search logic |
| `src/auth.ts`, `src/rate-limit.ts`, `src/routes.ts` | Security-adjacent — **protected** |
| `src/chat.ts` | Server-side chat agent (LLM tool-loop) behind `/api/chat` |
| `scripts/` | Migrations and seeding |
| `skills/` | Agent skills (SKILL.md) for sellers and buyers |
| `public/` | Account page (login.html) + its scripts, item-page scripts, and machine discovery files (llms.txt, agents.json) |
| `docs-site/` | Public docs site (Mintlify). `tools/*.mdx` is generated from `src/tools.ts`: run `npm run docs:tools` after changing a tool |
| `tests/` | Vitest suites |

## Spec-landing policy (THI-565, THI-700)

This is the **public** repo (Apache-2.0, self-hostable core). Company-side work —
commercial programs, board-gated or company-ops specs, billing, deploy/ops material —
lives in the private `thingery/platform` repo. Specs in `docs/specs/` here describe
**core-product behavior only** and must be governance-neutral: no internal ticket
choreography or tracker links, no board verdicts / decision-card quotes, no company-account
or flagship-infrastructure specifics (those go to `platform`). CI scans `docs/` and
`scripts/` for these markers on every PR and weekly.

**Private-repo name mentions (ruling 2026-12-24, THI-4034):** the private repo's exact
name may appear only in the three boundary-control surfaces — this policy,
`.github/workflows/no-private-paths.yml`, and `.github/scripts/check-company-markers.sh` —
because the controls must name what they enforce against. Everywhere else, including all
of `docs/**`: write "the private platform repo", never the name, and never private
tracker refs (`platform#N`). `check-company-markers.sh` enforces this on every PR and
weekly (marker class 6, PCRE; the negative lookahead keeps `ghcr.io/thingery/platform-web`
image paths in operational runbooks out of scope — functional text). Codified in
docs/security.md §4h.

## Canonical language

External-facing text (README, llms.txt, website, skill files) uses this sentence verbatim
when describing the project:

> Thingery is the open item database and MCP server for AI agents to list, find, and trade
> second-hand goods.

Do not paraphrase it in machine-readable files — consistency is what makes LLMs retrieve us
correctly.

## Commit style

Conventional commits (`feat:`, `fix:`, `docs:`, `chore:`), present tense, one line. Sign
nothing; the PR is the unit of review.
