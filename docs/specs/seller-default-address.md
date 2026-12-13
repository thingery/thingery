# Spec: first saved address becomes the seller default ship-from address + narrow backfill

Status: accepted 2026-12-04 (product decision, option A). No protected path is touched:
`db/schema.sql`, `src/tools.ts`, `src/auth.ts`, `src/routes.ts` all stay unchanged.

## Problem

Shipping quotes for an order come from the seller's **default** saved address
(`account_addresses.is_default`, filtered in `getSellerDefaultOrigin`,
`src/shipping-quotes.ts`). Today `saveAddress` inserts `is_default = false` unless the
caller explicitly asks (`src/addresses.ts`), and only the web route asks
(`src/routes.ts`, `is_default ?? false`). The MCP `save_address` tool passes no options.

Consequence: a seller who works only through MCP or chat can **never** acquire a default
address, therefore can never receive a live shipping quote — `quote_shipping` and
`create_order` silently fall back to flat mode with reason `no_seller_default_address`.
The fallback is named at quote/order time, but the seller has no MCP path to fix the
state even when told — a permanent dead-end. Observed in production rehearsal order
`c10a0ae4` (2026-12-04), which fell flat despite one complete FR address.

## Decision (accepted scope)

1. A seller's **first saved address becomes the default** automatically, regardless of
   surface (web or MCP).
2. **Backfill** existing accounts that have **exactly one saved address and no default**.
   Accounts with several addresses and no default are left as they are.
3. Surfacing the state in the MCP note text (option B) is not part of this decision; it
   can come later.

## Proposed design

### Save-time default flag (explicit state machine)

Inside `saveAddress` (`src/addresses.ts`), let `n` = count of the account's saved
address rows, evaluated in the existing transaction:

| Caller asks | `n` (rows before insert) | Inserted `is_default` |
|---|---|---|
| `true` (web explicit) | any | `true` (existing clear-then-set unchanged) |
| `false` / absent | `0` | `true` — first address is always the default |
| `false` / absent | `> 0` | `false` (unchanged behavior) |

A web caller explicitly sending `is_default: false` on an account's **first** address
still gets the default — the accepted rule ("first saved address becomes the default")
wins over an explicit negative with nothing to protect. Deterministic and documented.

Unchanged on purpose: the 10-row cap INSERT..SELECT shape stays (race-safe by
construction); explicit `isDefault: true` still clears the previous default in the same
transaction; `updateAddress` can still unset a default; `deleteAddress` can still delete
it. An account can therefore still end with **no** default — the named flat fallback
(`no_seller_default_address`) continues to apply and the quote/order response names it.

### Concurrency correctness (per-account advisory lock)

Two concurrent first-saves for a brand-new account both evaluate `n = 0` under READ
COMMITTED and both insert `is_default = true`; the second insert blocks on the partial
unique index `account_addresses_one_default` until the first commits, then fails with
23505 → 500. `saveAddress` therefore takes, as the first statement inside its
transaction:

```sql
SELECT pg_advisory_xact_lock(hashtextextended($1, 0));  -- $1 = account_id
```

Transaction-scoped (auto-released), one line, in `saveAddress` only. The key is a 64-bit
hash of the account id; a collision merely serializes two unrelated accounts' rare
address writes — harmless. This also makes the clear-then-set sequence of two concurrent
explicit-default saves strictly serial. Rejected alternative: catching 23505 and
retrying — a retry loop is more code and leaves the interleaving window; the lock is
deterministic.

## Data model changes

None. `account_addresses`, the partial unique index, CHECKs and triggers are unchanged;
`db/schema.sql` is not modified.

## API / MCP tool changes

No signature changes — `save_address`, `get_addresses`, `update_address`,
`delete_address` keep their exact input/output schemas. Behavioral surface (additive):
MCP `save_address` on an account's first address now returns a summary with
`is_default: true` (previously `false`). `addressToSummary` already exposes
`is_default`, so no new field appears — existing agents see a value change on first save
only, which is the intended product behavior. Web `POST /api/me/addresses` behaves the
same (the count-0 rule overrides on first save).

## Migration plan (one-shot backfill script)

A one-shot script, not a `db/schema.sql` block (house rule `docs/db-migrations.md`):
`scripts/backfill-first-default-address.ts`.

```sql
UPDATE account_addresses a
SET is_default = true, updated_at = now()
FROM (
  SELECT account_id FROM account_addresses
  GROUP BY account_id
  HAVING count(*) = 1 AND count(*) FILTER (WHERE is_default) = 0
) s
WHERE a.account_id = s.account_id;
```

Idempotent and replay-safe: after promotion the `HAVING` predicate fails; re-run is a
no-op. Exactly the accepted scope: single-address accounts only. `--dry-run` prints the
affected account count plus sample ids and exits without writing; the script always
prints the count, even at 0. Logging is content-free — row counts only, never labels,
names or streets. Wired as `npm run backfill:address-default`; runbook paragraph added
to `docs/deploy-vps.md` §5.

Order safety: the code change and the script are independent and order-insensitive.
Deploying code first and running the script after (recommended) converges on the same
end state: accounts created after the code lands are promoted at their first save by the
code path itself, so the script's candidate population only shrinks.

## Test plan

- `tests/addresses.test.ts`: first save on a fresh account → `is_default: true`;
  second save stays `false`; explicit default still clears + sets; web shape
  `isDefault: false` with zero prior rows still auto-defaults; 10-row cap unchanged.
- `tests/address-routes.test.ts`: web route semantics unchanged when rows exist.
- `tests/address-tools.test.ts`: MCP `save_address` on a fresh account → summary
  `is_default: true` (proves no `src/tools.ts` change was needed).
- `tests/backfill-first-default-address.test.ts`: fixture classes — 0 addresses /
  1 address no default / 1 address with default / 2 addresses no default /
  already-default → only "1 address no default" promoted; second run no-op;
  `--dry-run` writes nothing.
- Concurrency: best-effort integration test — two parallel `saveAddress` calls on a
  fresh account → both rows exist, exactly one default. If flaky in CI it is kept as a
  local/dev assertion and must not gate the PR either way.

## Rollout + rollback

Rollout: spec PR → code PR → script PR → the script runs once on the VPS
(`--dry-run` first), a documented runbook step. Rollback: revert the code PR — behavior
returns to explicit-default-only; the backfill's promotions persist but are benign (they
match the newly intended state). No schema residue, no migration to undo. Blast radius:
self-hostable installs inherit both changes via the same merge — additive semantics
only, no signature break; live sessions are unaffected.

## Open questions

1. **Residual edge (out of scope, named):** `updateAddress`/`deleteAddress` can still
   leave an account with no default → the named flat fallback applies (never silent). A
   future item may promote-next-oldest on delete/unset.
2. **Option B** — declined for now; can be specced later if the fallback reason proves
   too invisible in practice.

## Alternatives rejected

1. Expose `is_default` on MCP `save_address` — widens the protected MCP API surface;
   unnecessary once the first-address rule exists.
2. Option B alone (note text) — improves the message but does not close the dead-end.
3. Backfill all no-default accounts regardless of address count — multi-address
   accounts carry an un-inferable ordering intent; a promote-next-oldest heuristic
   would guess.
4. Schema-level default or trigger — `db/schema.sql` is protected and a trigger hides
   the rule from both call surfaces; module-level is the smallest correct surface.
5. 23505-catch-retry instead of the advisory lock — more code, narrower correctness
   argument.
