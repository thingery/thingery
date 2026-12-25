# Ops smoke-test policy — no synthetic sellers left in prod

> Thingery is the open item database and MCP server for AI agents to list, find, and trade second-hand goods.

Deployments with real traffic sometimes run smoke tests, deploy verifications,
and probes that need an authenticated seller against **production** — that is
allowed, but they must leave nothing behind. Audits of live deployments have
found synthetic seller accounts accumulated in the `sellers` table from
untracked ops runs (in one case dozens of synthetic accounts against a handful
of real ones), and purging them needed a scoped, deliberately-approved deletion
task. This document exists so that never needs to happen again.

## Rules — every smoke test that creates a seller in prod

1. **Disposable, traceable email.** The account must be created with an email
   of the form `ops+thiXXX+<UTC timestamp>@thingery.test`, where `thiXXX` is
   the issue the run belongs to (e.g. `ops+thi388+20261027T1030Z@thingery.test`).
   Never reuse a previous run's account, never use a real-looking domain, and
   never use `@example.com` or the bare domain of a real mailbox provider —
   the tag + fake domain is what makes future audits easy.

   Rule 1 is also what will hide your fixtures from the public feed once the
   synthetic-feed exclusion ships (THI-2184,
   `docs/specs/synthetic-feed-exclusion.md`): reserved identities
   (`ops+…@thingery.test`, `@test.thingery.dev`, `@demo.thingery.dev`) get
   `sellers.is_synthetic = true` set automatically at creation by a DB
   trigger, and flagged rows are excluded from public feed surfaces. A
   real-looking domain is never auto-flagged — it could be a real user — so
   violating rule 1 leaves your rows publicly visible for anyone to browse,
   and the same-run cleanup gate (rule 2), the audit sweep below, and a
   scoped purge are then the only nets.
2. **Delete everything the run created, in the same run — and prove it before
   you are done.** The same heartbeat that created the account deletes it,
   and the run is not done until the deletion is verified: run
   `scripts/check-fixture-leaks.sh` and confirm the sweep reports no row
   carrying your run's `ops+thiXXX` tag — a successful delete removes the
   seller and cascades its items, so nothing with your tag survives the
   sweep. The only accepted exception is a rule-4 skip, documented in the
   issue. Rows the sweep reports from *other* runs are their own issues'
   purge backlog — they do not satisfy your gate, and your rows must not
   join them. **Standing exceptions are sanctioned only by an explicit,
   recorded decision** (THI-4066), and the list is expected to stay empty
   permanently. The one entry it ever carried — the thi822 feed account, the
   persistent first-party feed destination the nightly sync authenticates
   as — was retired the day its reason lapsed (2026-12-15): the account was
   migrated out of fixture identity space into production space (see "Two
   identity spaces" below), so the exemption list is empty again. The file
   remains as defense-in-depth scaffolding for future identity collisions —
   an emergency valve, not an available carve-out: any future entry requires
   the Security gate (the file is SECURITY-GATED, THI-4065 R4) plus an
   explicit, recorded decision, and nobody may use a past exception as a
   precedent for leaving a new fixture alive — the default remains same-run
   deletion. If the run created items, decide first:
   - **Items that only exist to prove the smoke test worked** → they are
     deleted together with the account: `items.seller_id` is
     `ON DELETE CASCADE` (`db/schema.sql`), so `DELETE FROM sellers` removes
     them — but **verify the item count matches what you created** before
     deleting, so the cascade deletes exactly your rows and nothing else.
   - **Items someone may still want** (demo/walkthrough data) → archive or
     delete the items explicitly first, then delete the seller. Record in the
     issue what was kept and why.

   Verify creation the durable way, too: prove a fixture exists with
   get-by-id on the id returned by the create response — never by finding it
   through `search_items`. Once the feed exclusion ships, public search stops
   returning synthetic rows entirely, so search-based verification must not
   be relied on: for a rule-1-compliant fixture, "found it in search" then
   means a leak (rule-1 violation), not a confirmation.
3. **Record the cleanup in the task comment** — account email, seller id,
   item count at deletion, and the after-state. A cleanup that is not
   documented did not happen.
4. **If deletion is blocked, report it — never force it.** A seller that has
   rows in `orders` as buyer (`orders.buyer_id`, no cascade) cannot be
   hard-deleted without touching order history. Do not cascade or truncate
   anything to work around it; leave the account, and note it in the issue for
   a scoped purge decision instead.

## Cleanup SQL (run on the VPS, per [deploy-vps.md](deploy-vps.md))

Same shape as the moderation runbook: `SELECT` before `DELETE`, exact uuid,
`ON_ERROR_STOP`, single transaction. The guard skips — never forces — anything
with items or foreign-key references:

```bash
docker exec -it thingery-db-1 psql -U thingery -d thingery -v ON_ERROR_STOP=1
```

```sql
BEGIN;
-- must return exactly the account you created, with the item count you expect
SELECT id, email FROM sellers WHERE email = 'ops+thiXXX+<ts>@thingery.test';
SELECT count(*) FROM items WHERE seller_id = '<uuid>';

DELETE FROM sellers WHERE id = '<uuid>';
-- FK violation (orders as buyer)? -> ROLLBACK and report per rule 4
COMMIT;
```

## Audit query — leftovers are findable

Any run can sweep for synthetic leftovers (read-only). The `WHERE` clause is
the **canonical synthetic-seller predicate** (first codified in the THI-1501
audit, 2026-11-25): ops-tagged accounts plus every test domain actually
observed in prod. An earlier four-domain version of this query missed 13
untagged synthetic sellers on other test domains — treat the list below as
the source of truth and extend it whenever a new run introduces a new domain.

```sql
SELECT id, email, created_at,
       (SELECT count(*) FROM items i WHERE i.seller_id = s.id) AS items
FROM sellers s
WHERE email LIKE 'ops+%'
   OR email LIKE '%@thingery.test'      OR email LIKE '%@test.thingery.dev'
   OR email LIKE '%@demo.thingery.dev'  OR email LIKE '%@example.com'
   OR email LIKE '%@example.test'       OR email LIKE '%@e2e-test.invalid'
   OR email LIKE '%mail-tester.com'
ORDER BY created_at;
```

Notes: sellers with `NULL` email are legacy API-key-era accounts and count as
organic (the `LIKE` predicates exclude them naturally). Do **not** classify
by item-title markers — titles are mutable; the email tag is the identity
anchor.

Standing fixtures (THI-4066): rows listed in `scripts/synthetic-exemptions.txt`
are still synthetic — exemption NEVER reclassifies a row as
organic: exempt rows stay excluded from every organic count, from
`activated_callers`, and from the public feed via `is_synthetic`. What the
exemption changes is only sweep/strip semantics: `check-fixture-leaks.sh`
reports them with status `exempt` and excludes them from the leak verdict and
the scoped-cleanup worklist, and `daily-metrics.sh` counts them in the
separate `synthetic_exempt` counters beside the synthetic strip. The
exemptions file is SECURITY-GATED: any PR touching it requires Security
review before merge (THI-4065 R4), every entry carries a full-line comment
naming the recorded decision that sanctions it, and consumers parse it fail-closed (a
malformed line aborts with exit 2 rather than silently dropping an entry back
into the deletion-targetable bucket). A non-empty list that matches zero live
sellers raises a dead-exemption alarm on stderr — the exempted account changed
its email or was deleted, and the exception silently stopped protecting.
With the list empty — the permanent expected state (see "Two identity
spaces") — the alarm is silent by construction and the `synthetic_exempt`
counters read 0 in every metrics snapshot.

Anything this returns that is not covered by an open ops issue is exactly the
kind of debt those audits found — file it, do not silently delete it.

## Same-day detection — scheduled sweep cadence (THI-5613)

The audit sweep is a scheduled job, not just a manual check: on a production
deployment `scripts/check-fixture-leaks.sh` runs nightly via cron (at
Thingery: 04:15 UTC, after the 03:00 UTC backup window — the sweep is
read-only and safe any time; the slot just keeps it off the backup and
metrics chains). The exit code is the alert signal:

- `0` — clean. No non-exempt synthetic seller owns non-deleted items.
- `1` — **LEAK**: a non-exempt synthetic seller still owns open
  (non-deleted) items. This is a **same-day finding on the owning task**:
  identify the creating run from its email tag, take the items down
  same-day (rule 2), then file the scoped purge (rule 4).
- `2` — environment error (compose stack down, malformed exemptions file):
  fail closed — fix the environment the same day; never skip-and-continue.

The production wrapper additionally alarms when the synthetic-seller count
**rises** against the previous run even at exit 0: silent re-accumulation of
zero-item purge-backlog rows is exactly the failure mode that produced the
THI-4843/THI-4845 backlogs (seven rows created by E2E/smoke fixtures sat
1–3 days before a manual sweep caught them). A rising count gets the same
same-day finding: identify the creating run, fix its cleanup, purge its rows
scoped. The wrapper, its digest wiring, and the response runbook live in the
company ops repository; self-hosters can cron the script directly — it is
idempotent and takes the same env knobs as `daily-metrics.sh`.

Rule 2 extends to repo-tracked fixtures: a committed script that creates
sellers against a shared deployment carries its own teardown, and the run is
not done until the sweep is clean for its rows. The pattern to follow is
`scripts/demo-e2e.sh` and `scripts/staging-e2e.sh` (THI-5613): soft-delete
the created items via the API (`update_listing` `status:"deleted"` is the
legal exit from every fixture state), then guarded-delete sellers with ZERO
order references when SQL access is configured — order-referenced rows
always stay (rule 4). Deliberately-kept rows need a recorded decision and a
synthetic-exemptions.txt entry (Security-gated); there is no third option.

## Two identity spaces — fixtures vs standing first-party accounts

Seller identity comes in two disjoint spaces, and the canonical predicate
separates them by construction:

1. **Fixture space** — accounts created for a run and deleted in the same
   run. Identity: the rule-1 disposable form `ops+thiXXX+<UTC
   timestamp>@thingery.test`, plus the legacy/test mail domains the
   predicate already covers. Owned by the predicate, sweep-targetable,
   never holds real content.
2. **Production space** — standing first-party accounts that hold real
   content. Identity: `firstparty-<purpose>@thingery.dev` — stable,
   non-disposable, one per purpose. The canonical predicate never matches
   `@thingery.dev`: the domain is company-owned, so no external user can
   hold such an address, and a production account provisioned there is
   organic by construction — no exemption entry, no flag write, no
   exclusion from organic counts.

No carve-outs in either direction: no exemption entries for production
accounts, no production-domain clause in the predicate. The `ops+` prefix
is reserved to rule-1 fixtures — standing accounts never use it (an
`ops+…@thingery.dev` address would re-match `ops+%` and re-create exactly
the misclassification this policy exists to prevent). The contract is
enforced in CI by `tests/synthetic-identity-spaces.test.ts`: rule-1 forms
must match `scripts/synthetic-sellers.sql`, and `firstparty-<purpose>
@thingery.dev` plus arbitrary personal `@thingery.dev` addresses must
never match — the durable guard against a future predicate edit silently
swallowing the production namespace.

The predicate has one executable home: `scripts/synthetic-sellers.sql`, which
`scripts/daily-metrics.sh` and `scripts/check-fixture-leaks.sh` load — keep
this section and that file in sync. The standing-exception list lives beside
it in `scripts/synthetic-exemptions.txt` (THI-4066) and is consumed by the
same two scripts. Every daily metrics snapshot already
classifies with it: all listings/sellers counts are **organic-only by
default**, and the snapshot's `synthetic` strip (sellers / open items /
active items — deletion-targetable rows only; standing fixtures are counted
separately as `synthetic_exempt`) makes a leak visible in the daily cron
output. Sweep identities
with `scripts/check-fixture-leaks.sh` (exit != 0 when fixture items survived
their run; exempt rows are reported but never fail the sweep); that script's
output is the scoped-cleanup worklist.

## Tested how

The SQL guard above is the exact pattern executed end-to-end during a real
production purge: 20/21 targets deleted, 1 correctly skipped on
`orders_buyer_id_fkey`, with before/after counts recorded in the run's task.
The extended audit predicate above is the one used for the 2026-11-25 source
audit (THI-1501), where it surfaced the 13 untagged misses the four-domain
version had let accumulate.
