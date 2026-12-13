// THI-2787 backfill script (spec docs/specs/seller-default-address.md §6–§7):
// only accounts holding EXACTLY one saved address and no default are
// promoted; every other shape is untouched; a second run is a no-op; the
// dry-run surface lists candidates without writing. DB-backed (skips
// without Postgres — CI runs it); like tests/addresses.test.ts it never
// TRUNCATEs — it seeds uniquely-emailed sellers and cleans up just those
// rows via the cascade. Every call is scoped to this file's seeded account
// ids (the script's isolation seam) so parallel test files running against
// the same database never see each other's transient single-address
// fixtures.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../src/db.js";
import { candidates, promote } from "../scripts/backfill-first-default-address.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
const connectionString =
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

async function dbAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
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

describe.skipIf(!available)("backfill-first-default-address", () => {
  let client: pg.Client;
  const seeded: string[] = [];

  // Fixture classes (spec §7): each helper returns the account id and seeds
  // its addresses directly via SQL — the script must sweep whatever state
  // exists, not whatever saveAddress would produce.
  async function seedSeller(): Promise<string> {
    const id = randomUUID();
    await client.query(`INSERT INTO sellers (id, display_name, email) VALUES ($1, $2, $3)`, [
      id,
      `bfill-${id.slice(0, 8)}`,
      `bfill-${id}@test.thingery.dev`,
    ]);
    seeded.push(id);
    return id;
  }

  async function addAddress(accountId: string, isDefault: boolean, label: string): Promise<void> {
    await client.query(
      `INSERT INTO account_addresses (account_id, label, name, line1, city, postal_code, country, is_default)
       VALUES ($1, $2, 'Ada Test', 'Via Test 1', 'Milano', '20121', 'IT', $3)`,
      [accountId, label, isDefault],
    );
  }

  const defaultsOf = async (accountId: string): Promise<number> => {
    const { rows } = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM account_addresses WHERE account_id = $1 AND is_default`,
      [accountId],
    );
    return Number(rows[0].n);
  };

  const scopedIds = (): string[] => [...seeded];

  beforeAll(async () => {
    client = new pg.Client({ connectionString });
    await client.connect();
    await client.query(readFileSync(schemaPath, "utf8"));
  });

  afterAll(async () => {
    await pool.end().catch(() => {});
    for (const id of seeded) {
      await client.query(`DELETE FROM sellers WHERE id = $1`, [id]);
    }
    await client.end();
  });

  it("promotes only the exactly-one-address-no-default class, leaves the rest untouched", async () => {
    const zero = await seedSeller(); // 0 addresses → not a candidate
    const single = await seedSeller(); // 1 address, no default → PROMOTED
    await addAddress(single, false, "Only");
    const singleWithDefault = await seedSeller(); // 1 address, already default → untouched
    await addAddress(singleWithDefault, true, "Only");
    const multi = await seedSeller(); // 2 addresses, no default → untouched (accepted scope)
    await addAddress(multi, false, "A");
    await addAddress(multi, false, "B");
    const multiMixed = await seedSeller(); // 2 addresses, one default → untouched
    await addAddress(multiMixed, true, "A");
    await addAddress(multiMixed, false, "B");

    const scope = scopedIds();
    expect((await candidates(scope)).sort()).toEqual([single].sort());

    const n = await promote(scope);
    expect(n).toBe(1); // exactly one address row changed

    expect(await defaultsOf(zero)).toBe(0);
    expect(await defaultsOf(single)).toBe(1);
    expect(await defaultsOf(singleWithDefault)).toBe(1);
    expect(await defaultsOf(multi)).toBe(0);
    expect(await defaultsOf(multiMixed)).toBe(1);
    expect(await candidates(scope)).toEqual([]); // candidate set only shrinks
  });

  it("re-run is a no-op (idempotent, replay-safe)", async () => {
    expect(await promote(scopedIds())).toBe(0);
  });

  it("candidates() (the --dry-run surface) lists without writing", async () => {
    const dry = await seedSeller();
    await addAddress(dry, false, "Only");
    expect(await candidates([dry])).toEqual([dry]);
    expect(await defaultsOf(dry)).toBe(0); // listing never promoted it
    // Real promote as cleanup so the fixture does not linger for other files.
    expect(await promote([dry])).toBe(1);
    expect(await defaultsOf(dry)).toBe(1);
  });
});
