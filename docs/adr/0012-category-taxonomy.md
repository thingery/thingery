# ADR 0012: Category taxonomy — shallow two-level tree with mixed nodes and per-leaf facets

- **Status:** Accepted (spec THI-612 rev 1, board acceptance 2026-12-14 — that acceptance is the recorded CEO sign-off for the protected-path gate, THI-36; supersedes [ADR 0008](0008-category-taxonomy-two-level.md), the THI-734 strict two-level shape). Implementation: THI-3984 (PR-1, this ADR), THI-3985 (PR-2), THI-3986 (PR-3), THI-3987 (PR-4), THI-3988 (deploy). Origin [GH #218](https://github.com/thingery/thingery/issues/218).
- **Date:** 2026-12-14
- **Touches (protected):** `db/schema.sql` (PR-1/PR-3), `src/tools.ts` (PR-3). Unprotected: `src/categories.ts`, `src/items.ts`, `src/wanted.ts`, `src/intents.ts`, docs/skills, tests.

## Context

GH #218 asked for a two-level category tree with facet attributes. Two designs were worked in parallel from that origin: THI-734 (ADR 0008, accepted 2026-11-13, shipped as PRs #255–#258) and THI-612 (this spec, rev 1 accepted by the board 2026-12-14). THI-612 rev 1 is now the governing design; this ADR records its decision and how it reshapes the registry ADR 0008 shipped.

Problems left by the ADR-0008 shape:

1. **The `sneakers`/`shoes` sibling overlap was papered over, not resolved.** THI-734 explicitly rejected a third level and reached for aliases instead; the overlap ("filtering shoes should include sneakers") is structural, not a naming problem.
2. **`games` sits under `electronics`** — video games are media; tabletop had already moved to `board-games`, so electronics kept a media orphan.
3. **"Kids" was represented twice**: a `department` facet value on fashion rows *and* a `kids` department — a kids filter had to be a facet query on some rows and a subtree on others.

Constraints unchanged from ADR 0008: sellers are mostly agents (deep trees classify poorly); all shipped slugs are public API surface used by registry-listed MCP installs, npm self-hosters, and live thingery.dev sessions; `scripts/migrate.ts` applies `db/schema.sql` wholesale; the registry has no admin write path; the seed converges the registry on every apply (THI-734 D7, kept).

## Decision

1. **Shallow tree with a generic `parent` self-FK** — editorial shape two levels (8 departments over ~28 leaves), **one sanctioned depth-3 edge: `fashion → shoes → sneakers`**. Departments stay assignable; `parent IS NULL` means "root of its subtree, valid category in its own right".
2. **Mixed nodes allowed**: `electronics`, `home`, `sports`, `other`, `shoes` keep accepting items while having children. Filtering any slug is defined as *the slug plus all descendants* (`WITH RECURSIVE`; the registry stays small — 39 rows after PR-3's leaf additions, tens by design — so the walk is bounded) — wiring lands in PR-2.
3. **Invariants live in tests, not triggers** (registry is code-owned, no runtime writer): the self-loop guard is in-schema (`CHECK (parent IS DISTINCT FROM name)`, FK `ON DELETE RESTRICT`, index on `parent`); cycle-freedom, max depth 3, "departments are the only depth-1 rows" and "sneakers is the only depth-3 row" are asserted by tests.
4. **Facets are plain per-leaf attribute definitions** — one validation source per item category, no merged/inherited definitions. `department` narrows to `women|men|unisex` (PR-3); kids' fashion becomes the `kids` subtree, so "kids" is never represented twice.
5. **Re-parenting ships through the converging seed.** The spec's `UPDATE … WHERE parent IS NULL` migration form assumed the legacy `ON CONFLICT DO NOTHING` seed; under registry-as-code convergence (THI-734 D7) that statement could never fire — the seed rows themselves are the parent assignment, and re-run safety is by construction (apply-twice idempotency test). PR-1 re-parents `sneakers → shoes` and `games → media`; all other parents were already in place.
6. **Zero item-row migration**: every existing slug survives with its meaning; no `items`/`wanted_items`/`buyer_intents` row is read or written by the rollout. Intent closure generalizes from "self + department" to "self + ancestors to the root" so `fashion` intents keep matching `sneakers` listings across the new edge.

## Alternatives considered (rejected)

- **Full Vinted tree copy** (3,081 nodes): rejected — deep trees classify poorly when sellers are agents; the tree is fashion-heavy; most of its depth is really facets; and it would couple the public schema to another platform's taxonomy whose names are locale-translated (only catalog IDs are stable — platform importer learnings, thingery/platform#48).
- **Google Product Taxonomy**: rejected as embedded structure — reference only while curating leaf coverage; its IDs are not embedded and its license is not cleared, and it would couple the public schema to a third-party tree (same reason as the Vinted copy).
- **Flat registry + facets only** (ADR-0008-adjacent fallback): rejected — sibling overlap never resolves (a facet cannot make "filter shoes matches sneakers" true) and buyers get no browsable hierarchy; facets compose with the tree, they do not replace it.
- **Read-time aliases like `trainers → sneakers`**: rejected/deferred (YAGNI) for *new* alias work — agents self-correct via the `unknown_category` error that lists available slugs, and a code-level alias map can be added later with no schema work if real use shows friction. The `categories.aliases` column shipped under ADR 0008 remains in place untouched in PR-1; whether it stays, narrows, or is retired is a PR-3 registry-content decision, explicitly out of scope here.
- **DB triggers enforcing shape** (two-level or acyclicity): rejected — same Simplicity call as ADR 0008; the registry changes only via reviewed `schema.sql` PRs and has no runtime writer, so tests + review are the enforcement.

## Consequences

- **Additive-only rollout, no destructive step.** PR-1 adds a CHECK guard, the RESTRICT FK, a parent index, and two seed re-parentings; PR-2 widens filters to subtrees; PR-3 adds leaves/facets and reshapes `describe_category`; PR-4 regenerates agent docs. Rollback at any point = redeploy the previous image.
- **Zero item-row migration**, so registry-listed MCP installs and npm self-hosters see only additive surface: new optional `parent` values, new accepted leaves (PR-3), subtree-widened filters (PR-2). Strict parsers rejecting unknown fields could break — accepted risk, consistent with prior additive changes.
- **Transient narrowing between PR-1 and PR-2 deploys**: the one-level department filter (`categoryFilterNames`) loses `sneakers` from `fashion`'s expansion (it moves under `shoes`) until PR-2 wires subtree filtering; `shoes` gains `sneakers`. Sequential deploys (THI-3988) bound the window; the spec accepts intermediate states because each step is coherent (§6).
- **`describe_category`'s `children` arrays shift** immediately (sneakers shows under `shoes`, `games` under `media`); the tree-aware shape with rolled-up counts is PR-3.
- **Self-hoster registry convergence unchanged** (THI-734 D7 contract): re-applying `schema.sql` still converges descriptions/definitions/parents — the re-parentings ride the same mechanism and are release-noted with PR-3.
- ADR 0008's alias machinery and facet enums stay byte-identical in PR-1 (expand-contract: nothing any existing agent sends becomes invalid in this PR).
