// THI-612 PR-1 tree tests (spec §7 first bullet + §3.1 registry invariants):
// seed idempotency (apply schema twice to a FRESH categories table → identical
// rows), in-schema guards (self-loop CHECK, ON DELETE RESTRICT FK), parent
// chain walk (no cycles, max depth 3), departments as the only depth-1 rows,
// sneakers as the only depth-3 row, and the recursive registry helper
// getCategoryWithDescendants (self ∪ descendants; exactly self for leaves).
// Complements tests/taxonomy-registry.test.ts (registry CONTENT) and
// tests/categories.test.ts (resolve/filter/closure code paths) — this file
// owns the tree-shape invariants and the fresh-apply idempotency so neither
// of the other files duplicates them. Skips when no Postgres is reachable so
// bare `npm test` stays green locally (same convention as taxonomy-registry).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { categoryClosureForItem, getCategoryWithDescendants } from "../src/categories.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");

async function dbAvailable(): Promise<boolean> {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery",
    connectionTimeoutMillis: 1500,
  });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => {});
    return false;
  }
}

const available = await dbAvailable();

// Spec THI-612 §3.2: the 8 roots of the editorial tree ('other' counts as a
// root — it is the parentless, childless fallback).
const ROOTS = ["electronics", "fashion", "hobbies", "home", "kids", "media", "other", "sports"];

describe.skipIf(!available)("category tree shape + guards (THI-612 PR-1)", () => {
  let client: pg.Client;
  let freshSnapshot: unknown[]; // rows after the FIRST apply to a fresh table
  let reappliedSnapshot: unknown[]; // rows after the SECOND apply

  beforeAll(async () => {
    client = new pg.Client({
      connectionString: process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery",
    });
    await client.connect();
    // Hermetic fresh apply, doubled. Nothing references categories
    // (items.category is plain TEXT), so the drop is safe (taxonomy-registry
    // fresh-apply convention); the file ends converged (see afterAll) so the
    // later test files see the seeded registry.
    const schema = readFileSync(schemaPath, "utf8");
    await client.query(`DROP TABLE IF EXISTS categories CASCADE`);
    await client.query(schema);
    freshSnapshot = await snapshot();
    await client.query(schema);
    reappliedSnapshot = await snapshot();
  });

  afterAll(async () => {
    // Leave the shared database converged for the files that run after this
    // one (the schema is idempotent, so re-applying is always safe).
    await client.query(readFileSync(schemaPath, "utf8"));
    await client.end();
  });

  async function snapshot() {
    return (
      await client.query(
        `SELECT name, description, parent, aliases, attribute_definitions::text AS defs
         FROM categories ORDER BY name`,
      )
    ).rows;
  }

  it("converges: applying schema.sql twice to a fresh table yields identical rows", async () => {
    expect(freshSnapshot).toEqual(reappliedSnapshot);
    expect(freshSnapshot.length).toBeGreaterThan(0);
  });

  it("installs the in-schema guards: self-loop CHECK + ON DELETE RESTRICT FK", async () => {
    const { rows } = await client.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE conrelid = 'categories'::regclass AND conname LIKE 'categories_parent%'`,
    );
    const byName = Object.fromEntries(rows.map((r) => [r.conname, r.def]));
    expect(byName["categories_parent_check"]).toContain("parent IS DISTINCT FROM name");
    expect(byName["categories_parent_fkey"]).toContain("ON DELETE RESTRICT");

    // Behavioral: a self-loop violates the CHECK…
    await expect(
      client.query(`INSERT INTO categories (name, description, attribute_definitions, parent)
                    VALUES ('t1loop', 'self loop', '[]', 't1loop')`),
    ).rejects.toThrow(/categories_parent_check/);
    // …and deleting a referenced parent is RESTRICTed.
    await client.query(
      `INSERT INTO categories (name, description, attribute_definitions, parent)
       VALUES ('t1root', 'tmp root', '[]', NULL), ('t1kid', 'tmp kid', '[]', 't1root')`,
    );
    await expect(client.query(`DELETE FROM categories WHERE name = 't1root'`)).rejects.toThrow(
      /categories_parent_fkey/,
    );
    await client.query(`DELETE FROM categories WHERE name = 't1kid'`);
    await client.query(`DELETE FROM categories WHERE name = 't1root'`);
  });

  it("walks parent chains: no cycles, max depth 3", async () => {
    // For every row, walk UP until parent IS NULL (the JOIN stops naturally on
    // NULL; the path guard only fires on a cycle, which would leave that start
    // without a terminal row). Terminal-row count proves acyclicity; path
    // length bounds the depth. Depth is 1-indexed like the spec: a department
    // chain has length 1, the sanctioned edge reaches length 3.
    const { rows } = await client.query<{ start: string; steps: number }>(
      `WITH RECURSIVE walk AS (
         SELECT name AS start, parent, ARRAY[name] AS path FROM categories
         UNION ALL
         SELECT w.start, c.parent, w.path || c.parent
         FROM walk w JOIN categories c ON c.name = w.parent
         WHERE c.parent IS NULL OR NOT c.parent = ANY(w.path)
       )
       SELECT start, array_length(path, 1) AS steps FROM walk WHERE parent IS NULL`,
    );
    const { rows: total } = await client.query<{ n: string }>(`SELECT name AS n FROM categories`);
    expect(rows).toHaveLength(total.length); // every chain terminates at a root
    for (const r of rows) expect(r.steps, `chain from ${r.start}`).toBeLessThanOrEqual(3);
    expect(Math.max(...rows.map((r) => r.steps))).toBe(3); // the sanctioned edge is the deepest chain
  });

  it("departments are the only depth-1 rows", async () => {
    const { rows } = await client.query<{ name: string }>(
      `SELECT name FROM categories WHERE parent IS NULL ORDER BY name`,
    );
    expect(rows.map((r) => r.name)).toEqual([...ROOTS].sort());
  });

  it("sneakers is the only depth-3 row (the sanctioned fashion → shoes → sneakers edge)", async () => {
    // Depth 1-indexed: departments are depth 1, their children depth 2, so the
    // third level holds exactly sneakers.
    const { rows } = await client.query<{ name: string; parent: string | null; depth: number }>(
      `WITH RECURSIVE t AS (
         SELECT name, parent, 1 AS depth FROM categories WHERE parent IS NULL
         UNION ALL
         SELECT c.name, c.parent, t.depth + 1 FROM categories c JOIN t ON c.parent = t.name
       )
       SELECT name, parent, depth FROM t WHERE depth = 3`,
    );
    expect(rows).toEqual([{ name: "sneakers", parent: "shoes", depth: 3 }]);
  });

  it("getCategoryWithDescendants: parents return self ∪ descendants, leaves exactly self", async () => {
    // fashion → accessories, bags, beauty, clothing, shoes → sneakers: the
    // subtree crosses the sanctioned depth-3 edge and comes back ordered by
    // depth, then name.
    const fashion = await getCategoryWithDescendants("fashion");
    expect(fashion.map((r) => [r.name, r.depth])).toEqual([
      ["fashion", 0],
      ["accessories", 1],
      ["bags", 1],
      ["beauty", 1],
      ["clothing", 1],
      ["shoes", 1],
      ["sneakers", 2],
    ]);
    expect(fashion[0].parent).toBeNull();

    const shoes = await getCategoryWithDescendants("shoes");
    expect(shoes.map((r) => [r.name, r.depth])).toEqual([
      ["shoes", 0],
      ["sneakers", 1],
    ]);

    // Leaves and the fallback return exactly themselves.
    for (const leaf of ["sneakers", "books", "other"]) {
      const rows = await getCategoryWithDescendants(leaf);
      expect(rows.map((r) => r.name)).toEqual([leaf]);
      expect(rows[0].depth).toBe(0);
    }

    // Input is normalized like every other registry read; unknown → [].
    expect((await getCategoryWithDescendants("FASHION")).map((r) => r.name)).toEqual(
      fashion.map((r) => r.name),
    );
    expect(await getCategoryWithDescendants("no-such-slug")).toEqual([]);
  });

  it("categoryClosureForItem walks to the root: sneakers closes to [sneakers, shoes, fashion]", async () => {
    // The THI-612 re-parenting must not drop 'fashion' from the closure (a
    // fashion intent keeps matching sneakers listings — see intents.ts §5.6).
    expect(await categoryClosureForItem("sneakers")).toEqual(["sneakers", "shoes", "fashion"]);
    expect(await categoryClosureForItem("fashion")).toEqual(["fashion"]);
    expect(await categoryClosureForItem("other")).toEqual(["other"]);
  });
});
