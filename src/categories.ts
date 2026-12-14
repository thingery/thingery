// Category registry resolution + subtree expansion (spec THI-734 / GH #218
// PR 1; subtree walk + depth-3 closure per THI-612 rev 1 PR 1 / ADR 0012).
// Single code path for every category-accepting surface: items.ts and
// wanted.ts (search filters), wanted.ts (write validation), intents.ts
// (matching closure), tools.ts and chat.ts (describe/create tools). Leaf
// module: imports only db.js (plus type-only rows from attributes.js, no
// runtime edge), so every importer stays cycle-free — notably wanted.ts,
// which cannot import items.ts (cycle).

import { pool } from "./db.js";
import type { CategoryRow } from "./attributes.js";

/** Input → canonical slug resolution (D4). Exact name match wins — an alias
 *  never shadows a canonical name (seed invariant); alias matches break ties
 *  by name so even a bad seed edit that duplicated an alias across rows still
 *  resolves deterministically (Security review note N2). Input case is
 *  normalized before resolution. Null = not in the registry. */
export interface ResolvedCategory {
  canonical: string;
  viaAlias: boolean;
}

export async function resolveCategory(raw: string): Promise<ResolvedCategory | null> {
  const name = raw.toLowerCase();
  const { rows } = await pool.query<{ name: string }>(
    `SELECT name FROM categories
     WHERE name = $1 OR aliases @> ARRAY[$1]::text[]
     ORDER BY (name = $1) DESC, name
     LIMIT 1`,
    [name],
  );
  const hit = rows[0];
  return hit ? { canonical: hit.name, viaAlias: hit.name !== name } : null;
}

/** Filter names for a canonical slug (D2, THI-612 PR-2): the slug expands to
 *  its full subtree — itself plus every descendant, depth-independent (the
 *  sanctioned depth-3 edge fashion → shoes → sneakers must stay reachable
 *  from 'fashion'; a one-level expansion silently dropped it). A leaf (or
 *  'other') filters exactly itself. Unknown input returns [] (matches
 *  nothing); callers that must reject unknown input do so with
 *  resolveCategory first — both call sites (searchItems/searchWanted) do.
 *  Delegates to getCategoryWithDescendants so filter matching and every
 *  other subtree consumer share one walk (and one cycle guard). */
export async function categoryFilterNames(canonical: string): Promise<string[]> {
  const rows = await getCategoryWithDescendants(canonical);
  return rows.map((r) => r.name);
}

/** THI-612 PR-1: full subtree of a canonical slug — the slug itself plus
 *  every descendant, deepest-last (ordered by depth, then name, so output is
 *  deterministic). WITH RECURSIVE walk; the registry stays small by design
 *  (39 rows after THI-612 PR-3's leaf additions, spec §3.1 two-level bound),
 *  so the walk is bounded and cheap. The path guard
 *  makes it cycle-proof even under a bad seed edit (a cycle would loop a
 *  plain recursive UNION forever). PR-2 wires search filters to this;
 *  nothing calls it on a hot path yet. Cached in-process like today's
 *  lookups — i.e. not cached: every registry read in this module is a plain
 *  per-call query (getCategory, categoryFilterNames), and the registry only
 *  changes via schema.sql re-apply, which in-process caching would not see.
 *  Empty array for unknown slugs; callers that must reject unknown input do
 *  so with resolveCategory first. */
export async function getCategoryWithDescendants(
  slug: string,
): Promise<Array<CategoryRow & { depth: number }>> {
  const { rows } = await pool.query<CategoryRow & { depth: number }>(
    `WITH RECURSIVE tree AS (
       SELECT name, description, attribute_definitions, parent, 0 AS depth, ARRAY[name] AS path
       FROM categories WHERE name = $1
       UNION ALL
       SELECT c.name, c.description, c.attribute_definitions, c.parent, t.depth + 1, t.path || c.name
       FROM categories c JOIN tree t ON c.parent = t.name
       WHERE NOT c.name = ANY(t.path)
     )
     SELECT name, description, attribute_definitions, parent, depth
     FROM tree ORDER BY depth, name`,
    [slug.toLowerCase()],
  );
  return rows;
}

/** Matching closure for an item's stored category (spec §5.6, generalized by
 *  THI-612 PR-1): the item's own slug plus every ancestor up to its root, so
 *  a 'fashion' intent still matches a 'sneakers' listing now that sneakers
 *  sits two edges down (fashion → shoes → sneakers), while a 'sneakers'
 *  intent never matches a 'fashion'-assigned listing — an unspecified-leaf
 *  item is not known to be sneakers. Depth-independent by construction: the
 *  old one-level form would have silently dropped fashion↔sneakers matching
 *  the moment the sanctioned depth-3 edge landed. Ordered nearest-first
 *  (self, parent, grandparent); unknown input returns [input] unchanged so
 *  callers that pre-validated keep working. */
export async function categoryClosureForItem(category: string): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>(
    `WITH RECURSIVE up AS (
       SELECT name, parent, 0 AS depth, ARRAY[name] AS path
       FROM categories WHERE name = $1
       UNION ALL
       SELECT c.name, c.parent, u.depth + 1, u.path || c.name
       FROM categories c JOIN up u ON c.name = u.parent
       WHERE NOT c.name = ANY(u.path)
     )
     SELECT name FROM up ORDER BY depth`,
    [category],
  );
  return rows.length > 0 ? rows.map((r) => r.name) : [category];
}

/** Canonical-echo note for write paths that resolved an alias (THI-734 D4):
 *  the stored category is always canonical, and the response says so. Shared
 *  by the MCP tools and the chat flow so the wording cannot drift. */
export function aliasResolutionNote(raw: string, canonical: string): string {
  return `category '${raw}' resolved to canonical slug '${canonical}' — stored category is '${canonical}'`;
}

/** describe_category note builder (THI-734 §5.5; THI-83 §8/F3 shape-once
 *  render-twice): src/tools.ts and src/chat.ts emit the identical string. */
export function describeCategoryNote(input: {
  raw: string;
  canonical: string;
  viaAlias: boolean;
  hasChildren: boolean;
  hasUndeclared: boolean;
}): string {
  return (
    (input.viaAlias ? `category '${input.raw}' resolved to canonical slug '${input.canonical}'. ` : "") +
    "attribute_definitions are the declared keys — create_listing validates them " +
    "(types, required, enums). Listings may also carry undeclared keys: they pass through " +
    "unvalidated, and search_items attribute filters match any key, declared or not." +
    (input.hasChildren
      ? " This category is a department: it is a valid category in its own right (leaf unspecified), and searching it also matches its entire subtree (every descendant, not just the children listed above)."
      : "") +
    (input.hasUndeclared
      ? " undeclared_in_use lists undeclared keys observed on active listings (item and " +
        "distinct-seller counts); they are NOT validated — treat them as search hints, not contracts."
      : "")
  );
}
