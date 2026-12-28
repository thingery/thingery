// Saved addresses v1 core (spec docs/specs/saved-addresses.md, rollout
// step 1) — src/addresses.ts: validation ordering (rejections before any
// query), the race-safe 10-address cap (N1: INSERT…SELECT returns zero
// rows → AddressLimitError), owner-scoped 404 discipline, clear-then-set
// default transactions (N5), the C2 summary allowlist (name, street and
// postal code can never appear in addressToSummary output), and
// content-free address_write events (N3).
//
// Part 1 is pure (pool.connect/query mocked, mirroring tests/wanted.test.ts
// conventions). Part 2 is DB-backed (skips when no Postgres is reachable);
// like wanted.test.ts it never TRUNCATEs — it seeds uniquely-emailed
// sellers and cleans up just those rows via the account cascade.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, describe, expect, it, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { pool } from "../src/db.js";
import { CountryCodeError } from "../src/countries.js";
import {
  MAX_ADDRESSES_PER_ACCOUNT,
  MAX_VERIFICATION_SUGGESTED_LENGTH,
  AddressLimitError,
  AddressValidationError,
  AddressNotFoundError,
  addressToSummary,
  addressVerificationLimiter,
  deleteAddress,
  getOwnedAddress,
  listAddresses,
  markAddressUsed,
  parseAddressVerification,
  saveAddress,
  updateAddress,
  verifyAddressAdvisory,
  type AccountAddressRow,
  type AddressInput,
} from "../src/addresses.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(__dirname, "..", "db", "schema.sql");
const connectionString =
  process.env.DATABASE_URL ?? "postgres://thingery:thingery@localhost:5432/thingery";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const ADDRESS_ID = "22222222-2222-4222-8222-222222222222";

function input(overrides: Partial<AddressInput> = {}): AddressInput {
  return {
    label: "Home",
    name: "Ada Lovelace",
    line1: "Via Roma 1",
    city: "Milano",
    postal_code: "20121",
    country: "IT",
    ...overrides,
  };
}

function row(overrides: Partial<AccountAddressRow> = {}): AccountAddressRow {
  return {
    id: ADDRESS_ID,
    account_id: ACCOUNT_ID,
    label: "Home",
    name: "Ada Lovelace",
    line1: "Via Roma 1",
    line2: null,
    city: "Milano",
    postal_code: "20121",
    country: "IT",
    is_default: false,
    verification: { status: "not_checked" },
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
    last_used_at: null,
    ...overrides,
  };
}

/** Transactional calls run on a checked-out client; plain calls use
 *  pool.query. Both are spied here with per-query queued results. */
function mockDb(queue: Array<{ rows?: unknown[]; rowCount?: number | null }>) {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  // Transaction control statements pass through without consuming the
  // queued per-statement results — tests queue results for the real work
  // (UPDATE/INSERT/DELETE), not for BEGIN/COMMIT/ROLLBACK.
  const isControl = (sql: string) => /^(BEGIN|COMMIT|ROLLBACK)\s*$/.test(sql.trim());
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (isControl(sql)) return { rows: [], rowCount: 0 };
      const next = queue.shift();
      return { rows: next?.rows ?? [], rowCount: next?.rowCount ?? next?.rows?.length ?? 0 };
    }),
    release: vi.fn(),
  };
  const connectSpy = vi.spyOn(pool, "connect").mockResolvedValue(client as never);
  const querySpy = vi.spyOn(pool, "query").mockImplementation((async (sql: string, params?: unknown[]) => {
    queries.push({ sql, params });
    if (isControl(sql)) return { rows: [], rowCount: 0 };
    const next = queue.shift();
    return { rows: next?.rows ?? [], rowCount: next?.rowCount ?? next?.rows?.length ?? 0 };
  }) as never);
  return { queries, connectSpy, querySpy };
}

/** Queued result for saveAddress's identical-content lookup: no match. */
const NO_IDENTICAL = { rows: [] };

function spyLog() {
  return vi.spyOn(console, "log").mockImplementation(() => {});
}

function events(spy: ReturnType<typeof spyLog>): Record<string, unknown>[] {
  return spy.mock.calls
    .map((c) => c[0])
    .filter((v): v is string => typeof v === "string")
    .map((line) => JSON.parse(line))
    .filter((o) => typeof o === "object" && o !== null && "type" in o && "ts" in o);
}

function addressEvents(spy: ReturnType<typeof spyLog>): Record<string, unknown>[] {
  return events(spy).filter((e) => e.type === "address_write");
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Part 1 — pure: validation ordering, cap race, 404 discipline, C2, events

describe("saveAddress", () => {
  it("rejects invalid shape before any query or connect", async () => {
    const { connectSpy, querySpy } = mockDb([]);
    await expect(saveAddress(ACCOUNT_ID, input({ label: "" }))).rejects.toBeInstanceOf(AddressValidationError);
    await expect(saveAddress(ACCOUNT_ID, input({ country: "XX" }))).rejects.toBeInstanceOf(CountryCodeError);
    await expect(saveAddress(ACCOUNT_ID, input({ postal_code: "" }))).rejects.toBeInstanceOf(AddressValidationError);
    expect(connectSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
  });

  it("normalizes a lowercase country before the insert", async () => {
    // Queue: advisory lock, first-default count (n=1 → no auto-default), insert.
    const { queries } = mockDb([{ rows: [] }, NO_IDENTICAL, { rows: [{ n: "1" }] }, { rows: [row()] }]);
    await saveAddress(ACCOUNT_ID, input({ country: "it" }));
    const insert = queries.find((q) => q.sql.startsWith("INSERT"));
    expect(insert?.params).toContain("IT");
  });

  it("promotes an account's first saved address to default with no options (THI-2787)", async () => {
    // Queue: advisory lock, first-default count (n=0 → auto-default), clear
    // UPDATE (no-op on an empty account), insert.
    const { queries } = mockDb([{ rows: [] }, NO_IDENTICAL, { rows: [{ n: "0" }] }, { rows: [] }, { rows: [row({ is_default: true })] }]);
    const saved = await saveAddress(ACCOUNT_ID, input());
    expect(saved.is_default).toBe(true);
    const count = queries.find((q) => q.sql.includes("count(*) AS n"));
    expect(count?.params).toEqual([ACCOUNT_ID]);
    const insert = queries.find((q) => q.sql.startsWith("INSERT"));
    expect(insert?.params).toContain(true);
  });

  it("keeps a second saved address non-default (THI-2787)", async () => {
    const { queries } = mockDb([{ rows: [] }, NO_IDENTICAL, { rows: [{ n: "1" }] }, { rows: [row()] }]);
    const saved = await saveAddress(ACCOUNT_ID, input());
    expect(saved.is_default).toBe(false);
    const insert = queries.find((q) => q.sql.startsWith("INSERT"));
    expect(insert?.params).toContain(false);
  });

  it("an explicit is_default: false on the first address still auto-defaults (THI-2787 §3.1)", async () => {
    const { queries } = mockDb([{ rows: [] }, NO_IDENTICAL, { rows: [{ n: "0" }] }, { rows: [] }, { rows: [row({ is_default: true })] }]);
    const saved = await saveAddress(ACCOUNT_ID, input(), { isDefault: false });
    expect(saved.is_default).toBe(true);
    const insert = queries.find((q) => q.sql.startsWith("INSERT"));
    expect(insert?.params).toContain(true);
  });

  it("takes the per-account advisory lock as the first statement inside the transaction (THI-2787)", async () => {
    const { queries } = mockDb([{ rows: [] }, NO_IDENTICAL, { rows: [{ n: "0" }] }, { rows: [] }, { rows: [row({ is_default: true })] }]);
    await saveAddress(ACCOUNT_ID, input());
    expect(queries[0].sql).toBe("BEGIN");
    expect(queries[1].sql).toContain("pg_advisory_xact_lock");
    expect(queries[1].params).toEqual([ACCOUNT_ID]);
  });

  it("maps a lost cap race (zero inserted rows) to AddressLimitError with ROLLBACK (N1)", async () => {
    const log = spyLog();
    const { queries } = mockDb([{ rows: [] }, NO_IDENTICAL, { rows: [{ n: "2" }] }, { rows: [] }]);
    await expect(saveAddress(ACCOUNT_ID, input())).rejects.toBeInstanceOf(AddressLimitError);
    const sql = queries.map((q) => q.sql).join("\n");
    expect(sql).toContain("BEGIN");
    expect(sql).toContain("ROLLBACK");
    expect(sql).not.toContain("COMMIT");
    // The cap is enforced in the INSERT itself, not a separate check query;
    // the only SELECTs are the advisory lock, the identical-content lookup
    // and the first-default count (THI-2787) — none carries a cap predicate.
    const selects = queries.filter((q) => q.sql.startsWith("SELECT")).map((q) => q.sql);
    expect(selects).toHaveLength(3);
    expect(selects.some((s) => s.includes("lower(label) = lower($2)"))).toBe(true);
    expect(selects.some((s) => s.includes("pg_advisory_xact_lock"))).toBe(true);
    expect(selects.some((s) => s.includes("count(*) AS n"))).toBe(true);
    const [event] = addressEvents(log);
    expect(event).toMatchObject({ type: "address_write", action: "save", outcome: "rejected", sellerId: ACCOUNT_ID });
    expect("addressId" in event).toBe(false); // no address exists yet — nothing to name
  });

  it("clears the previous default in the same transaction when saving a default (N5)", async () => {
    const log = spyLog();
    // Explicit default: lock, identical lookup, clear UPDATE, insert — no
    // first-default count needed.
    const { queries } = mockDb([{ rows: [] }, NO_IDENTICAL, { rows: [] }, { rows: [row({ is_default: true })] }]);
    const saved = await saveAddress(ACCOUNT_ID, input(), { isDefault: true });
    expect(saved.is_default).toBe(true);
    expect(queries[0].sql).toBe("BEGIN");
    const clear = queries.find((q) => q.sql.startsWith("UPDATE"));
    expect(clear?.sql).toMatch(/UPDATE account_addresses SET is_default = false/);
    expect(clear?.sql).not.toContain("id <>"); // a save clears every default
    const insert = queries.find((q) => q.sql.startsWith("INSERT"));
    expect(insert?.params).toEqual([
      ACCOUNT_ID, "Home", "Ada Lovelace", "Via Roma 1", null, "Milano", "20121", "IT",
      true, MAX_ADDRESSES_PER_ACCOUNT, // the cap rides in the INSERT itself (N1)
    ]);
  });

  it("logs a content-free success event", async () => {
    const log = spyLog();
    mockDb([{ rows: [] }, NO_IDENTICAL, { rows: [{ n: "1" }] }, { rows: [row()] }]);
    await saveAddress(ACCOUNT_ID, input());
    const [event] = addressEvents(log);
    expect(event).toMatchObject({ type: "address_write", action: "save", outcome: "success", addressId: ADDRESS_ID, sellerId: ACCOUNT_ID });
    expect(JSON.stringify(event)).not.toContain("Milano");
    expect(JSON.stringify(event)).not.toContain("Via Roma");
  });

  it("returns the existing row for identical content instead of inserting (THI-6165)", async () => {
    const log = spyLog();
    // Queue: advisory lock, identical lookup (hit) — nothing else runs.
    const { queries } = mockDb([{ rows: [] }, { rows: [row()] }]);
    const saved = await saveAddress(ACCOUNT_ID, input({ name: "  ada LOVELACE ", country: "it" }));
    expect(saved.id).toBe(ADDRESS_ID);
    const lookup = queries.find((q) => q.sql.includes("lower(label) = lower($2)"));
    expect(lookup?.params).toEqual([ACCOUNT_ID, "Home", "ada LOVELACE", "Via Roma 1", null, "Milano", "20121", "IT"]);
    expect(queries.some((q) => q.sql.startsWith("INSERT"))).toBe(false);
    expect(queries.some((q) => q.sql.startsWith("UPDATE"))).toBe(false);
    expect(queries.at(-1)?.sql).toBe("COMMIT");
    const [event] = addressEvents(log);
    expect(event).toMatchObject({ type: "address_write", action: "save", outcome: "success", addressId: ADDRESS_ID });
  });

  it("promotes an identical existing row when the save asks for the default (THI-6165)", async () => {
    // Queue: lock, identical lookup (hit, non-default), clear UPDATE, set UPDATE.
    const { queries } = mockDb([{ rows: [] }, { rows: [row()] }, { rows: [] }, { rows: [row({ is_default: true })] }]);
    const saved = await saveAddress(ACCOUNT_ID, input(), { isDefault: true });
    expect(saved).toMatchObject({ id: ADDRESS_ID, is_default: true });
    const updates = queries.filter((q) => q.sql.startsWith("UPDATE"));
    expect(updates).toHaveLength(2);
    expect(updates[0].sql).toMatch(/SET is_default = false/);
    expect(updates[0].params).toEqual([ACCOUNT_ID, ADDRESS_ID]);
    expect(updates[1].sql).toMatch(/SET is_default = true/);
    expect(queries.some((q) => q.sql.startsWith("INSERT"))).toBe(false);
  });

  it("leaves an identical existing default untouched when the save does not ask for it (THI-6165)", async () => {
    const { queries } = mockDb([{ rows: [] }, { rows: [row({ is_default: true })] }]);
    const saved = await saveAddress(ACCOUNT_ID, input(), { isDefault: false });
    expect(saved.is_default).toBe(true);
    expect(queries.some((q) => q.sql.startsWith("UPDATE"))).toBe(false);
  });
});

describe("ownership and delete", () => {
  it("getOwnedAddress treats a foreign id as not found", async () => {
    mockDb([{ rows: [] }]);
    await expect(getOwnedAddress(ACCOUNT_ID, ADDRESS_ID)).rejects.toBeInstanceOf(AddressNotFoundError);
  });

  it("deleteAddress with zero deleted rows is not_found plus a rejected event", async () => {
    const log = spyLog();
    mockDb([{ rowCount: 0, rows: [] }]);
    await expect(deleteAddress(ACCOUNT_ID, ADDRESS_ID)).rejects.toBeInstanceOf(AddressNotFoundError);
    expect(addressEvents(log)).toHaveLength(1);
    expect(addressEvents(log)[0]).toMatchObject({ action: "delete", outcome: "rejected" });
  });

  it("deleteAddress is a hard delete scoped to id AND owner", async () => {
    const log = spyLog();
    const { queries } = mockDb([{ rowCount: 1, rows: [row()] }]);
    await deleteAddress(ACCOUNT_ID, ADDRESS_ID);
    expect(queries[0].sql).toMatch(/^DELETE FROM account_addresses WHERE id = \$1 AND account_id = \$2$/);
    expect(addressEvents(log)[0]).toMatchObject({ action: "delete", outcome: "success" });
  });
});

describe("updateAddress", () => {
  it("rejects invalid input before any query", async () => {
    const { querySpy } = mockDb([]);
    await expect(
      updateAddress(ACCOUNT_ID, ADDRESS_ID, { address: input({ name: "" }), is_default: false }),
    ).rejects.toBeInstanceOf(AddressValidationError);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it("zero updated rows rolls back and answers not_found", async () => {
    const { queries } = mockDb([{ rows: [] }]);
    await expect(
      updateAddress(ACCOUNT_ID, ADDRESS_ID, { address: input(), is_default: false }),
    ).rejects.toBeInstanceOf(AddressNotFoundError);
    expect(queries.map((q) => q.sql).join("\n")).toContain("ROLLBACK");
  });

  it("clear-then-set keeps one default when promoting another address (N5)", async () => {
    const { queries } = mockDb([{ rows: [] }, { rows: [row({ is_default: true })] }]);
    const updated = await updateAddress(ACCOUNT_ID, ADDRESS_ID, { address: input(), is_default: true });
    expect(updated.is_default).toBe(true);
    expect(queries[0].sql).toBe("BEGIN");
    const clear = queries.find((q) => q.sql.startsWith("UPDATE") && q.sql.includes("is_default = false"));
    expect(clear?.sql).toContain("id <> $2"); // never clears the row being promoted
    expect(queries.filter((q) => q.sql.startsWith("UPDATE") && q.sql.includes("SET label"))).toHaveLength(1);
  });
});

describe("addressToSummary (C2 allowlist)", () => {
  it("returns exactly id, label, city, country, is_default, verification", () => {
    const summary = addressToSummary(row({ verification: { status: "suggested", checked_at: "2026-01-01T00:00:00Z", suggested: "Via Roma 10" } }));
    expect(summary).toEqual({
      id: ADDRESS_ID,
      label: "Home",
      city: "Milano",
      country: "IT",
      is_default: false,
      verification: "suggested",
    });
    // The C2 invariant, pinned: no street, name or postal code, and the
    // stored `suggested` correction text never rides along either.
    for (const banned of ["Via Roma 1", "Via Roma 10", "Ada Lovelace", "20121", "checked_at"]) {
      expect(JSON.stringify(summary)).not.toContain(banned);
    }
  });

  it("treats a malformed verification object as not_checked", () => {
    const summary = addressToSummary(row({ verification: undefined as never }));
    expect(summary.verification).toBe("not_checked");
  });
});

// ---------------------------------------------------------------------------
// Advisory verification (spec "Verification (advisory)", rollout step 4,
// amended: the ACTIVE provider verifies — one provider per deployment covers
// labels, tracking and verification). Tests drive the production path:
// SHIPPING_PROVIDER=shippo + SHIPPO_API_KEY with the global fetch stubbed.

/** Shippo v2 validate fixture built from the recorded key fields. */
function shippoValidateBody(result: {
  value: "valid" | "partially_valid" | "invalid";
  recommended?: boolean; // attach a recommended_address (corrected fields below)
  score?: "high" | "medium" | "low";
  changed?: string[];
  address?: Partial<AddressInput>; // the recommended_address overrides
}): Record<string, unknown> {
  const a = result.address ?? {};
  const analysis: Record<string, unknown> = {
    validation_result: { value: result.value },
    changed_attributes: result.changed ?? (result.recommended ? ["postal"] : []),
  };
  if (result.score) analysis.confidence_result = { score: result.score };
  return {
    analysis,
    ...(result.recommended
      ? {
          recommended_address: {
            address_line_1: a.line1 ?? "Via Roma 1",
            ...(a.line2 !== undefined ? { address_line_2: a.line2 } : {}),
            city_locality: a.city ?? "Milano",
            postal_code: a.postal_code ?? "20121",
            country_code: a.country ?? "IT",
          },
        }
      : {}),
  };
}

const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status }) as Response;

function stubShippo(body: Record<string, unknown>, calls: number[] = []): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      calls.push(1);
      return jsonRes(body);
    }),
  );
}

function setShippoEnv(): void {
  process.env.SHIPPING_PROVIDER = "shippo";
  process.env.SHIPPO_API_KEY = "shippo_test_KEY";
}

function clearProviderEnv(): void {
  for (const n of ["SHIPPING_PROVIDER", "SHIPPO_API_KEY", "SHIPPO_WEBHOOK_SECRET", "EASYPOST_API_KEY", "SENDCLOUD_API_KEY", "SENDCLOUD_VALIDATE_CARRIER_CODE"]) {
    delete process.env[n];
  }
}

describe("advisory verification — verifyAddressAdvisory (spec step 4, provider seam)", () => {
  beforeEach(() => {
    addressVerificationLimiter.reset();
    clearProviderEnv(); // tests must never read the host env
  });
  afterEach(() => {
    addressVerificationLimiter.reset();
    clearProviderEnv();
    vi.unstubAllGlobals();
  });

  it("provider unconfigured → not_checked, no network call, no bucket draw", async () => {
    const calls: number[] = [];
    stubShippo(shippoValidateBody({ value: "valid" }), calls);
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toEqual({ status: "not_checked" });
    expect(calls).toHaveLength(0);
  });

  it("capability flag false (easypost configured) → not_checked before any cap or call", async () => {
    process.env.EASYPOST_API_KEY = "EZABC"; // configured — but no verification capability
    const calls: number[] = [];
    stubShippo(shippoValidateBody({ value: "valid" }), calls);
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toEqual({ status: "not_checked" });
    expect(calls).toHaveLength(0);
  });

  it("over the 20/day ceiling → not_checked, no fetch (never an error)", async () => {
    setShippoEnv();
    const key = `seller:${ACCOUNT_ID}`;
    for (let i = 0; i < 20; i++) expect(addressVerificationLimiter.allow(key)).toBe(true);
    const calls: number[] = [];
    stubShippo(shippoValidateBody({ value: "valid" }), calls);
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toEqual({ status: "not_checked" });
    expect(calls).toHaveLength(0);
  });

  it("provider error or the C3 timeout → not_checked (saving never fails)", async () => {
    setShippoEnv();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("network down"))));
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toEqual({ status: "not_checked" });
  });

  it("valid as written → verified with an ISO checked_at", async () => {
    setShippoEnv();
    stubShippo(shippoValidateBody({ value: "valid" }));
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v.status).toBe("verified");
    expect(typeof v.checked_at).toBe("string");
    expect(new Date(v.checked_at!).toString()).not.toBe("Invalid Date");
    expect("suggested" in v).toBe(false);
  });

  it("case- and whitespace-only 'corrections' are not suggestions — unverified", async () => {
    setShippoEnv();
    stubShippo(
      shippoValidateBody({
        value: "partially_valid",
        recommended: true,
        score: "high",
        address: { city: "  MILANO ", line1: "via   roma 1" },
      }),
    );
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v.status).toBe("unverified");
    expect("suggested" in v).toBe(false);
  });

  it("corrected postal code → suggested with a one-line correction", async () => {
    setShippoEnv();
    stubShippo(
      shippoValidateBody({
        value: "partially_valid",
        recommended: true,
        score: "high",
        address: { postal_code: "20122", line2: "Scala B" },
      }),
    );
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toMatchObject({ status: "suggested" });
    expect(v.suggested).toBe("Via Roma 1, Scala B, Milano 20122, IT");
  });

  it("invalid → unverified with the provider-prefixed reason code stored", async () => {
    setShippoEnv();
    stubShippo(
      shippoValidateBody({
        value: "invalid",
        recommended: true, // a false-negative recommendation is ignored
        score: "high",
      }),
    );
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v).toEqual({ status: "unverified", checked_at: expect.any(String), reason: "shippo_address_invalid" });
  });

  it("caps provider text at the C4 limit even for pathological fields", async () => {
    setShippoEnv();
    stubShippo(
      shippoValidateBody({
        value: "partially_valid",
        recommended: true,
        score: "high",
        address: { line1: "V".repeat(600) },
      }),
    );
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v.status).toBe("suggested");
    expect(v.suggested!.length).toBeLessThanOrEqual(MAX_VERIFICATION_SUGGESTED_LENGTH);
    expect(v.suggested!.endsWith("…")).toBe(true);
  });

  it("nothing recommended → unverified (still advisory: the save stands)", async () => {
    setShippoEnv();
    stubShippo(shippoValidateBody({ value: "partially_valid", score: "low" }));
    const v = await verifyAddressAdvisory(ACCOUNT_ID, input());
    expect(v.status).toBe("unverified");
    expect("suggested" in v).toBe(false);
  });
});

describe("parseAddressVerification (C4 read-boundary cap)", () => {
  it("passes a valid object through", () => {
    const v = { status: "suggested" as const, checked_at: "2026-01-01T00:00:00Z", suggested: "Via Roma 10" };
    expect(parseAddressVerification(v)).toEqual(v);
  });

  it("passes an unverified reason code through; degrades an over-cap reason to not_checked", () => {
    expect(parseAddressVerification({ status: "unverified", reason: "shippo_address_invalid", checked_at: "2026-01-01T00:00:00Z" })).toEqual({
      status: "unverified",
      reason: "shippo_address_invalid",
      checked_at: "2026-01-01T00:00:00Z",
    });
    expect(parseAddressVerification({ status: "unverified", reason: "x".repeat(81) })).toEqual({ status: "not_checked" });
  });

  it("degrades an over-cap suggested to not_checked", () => {
    expect(parseAddressVerification({ status: "suggested", suggested: "x".repeat(MAX_VERIFICATION_SUGGESTED_LENGTH + 1) })).toEqual({ status: "not_checked" });
  });

  it("degrades an unknown status or non-object to not_checked", () => {
    expect(parseAddressVerification({ status: "definitely-fine" })).toEqual({ status: "not_checked" });
    expect(parseAddressVerification("nope")).toEqual({ status: "not_checked" });
    expect(parseAddressVerification(null)).toEqual({ status: "not_checked" });
  });
});

// ---------------------------------------------------------------------------
// Part 2 — DB-backed (skips without a reachable Postgres)

async function dbAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

const available = await dbAvailable();

describe.skipIf(!available)("addresses (db)", () => {
  let client: pg.Client;

  beforeAll(async () => {
    client = new pg.Client({ connectionString });
    await client.connect();
    await client.query(readFileSync(schemaPath, "utf8"));
  });

  afterAll(async () => {
    await client.end();
  });

  async function seedAccount(): Promise<string> {
    const id = randomUUID();
    await client.query(
      `INSERT INTO sellers (id, display_name, email) VALUES ($1, $2, $3)`,
      [id, `address-test-${id.slice(0, 8)}`, `addr-${id}@test.thingery.dev`],
    );
    return id;
  }

  it("roundtrips save → list → get → update → delete", async () => {
    const accountId = await seedAccount();
    const saved = await saveAddress(accountId, input());
    expect(saved.country).toBe("IT");
    expect(saved.verification).toEqual({ status: "not_checked" });

    const listed = await listAddresses(accountId);
    expect(listed).toHaveLength(1);

    const owned = await getOwnedAddress(accountId, saved.id);
    expect(owned.label).toBe("Home");

    const updated = await updateAddress(accountId, saved.id, {
      address: input({ label: "Casa" }),
      is_default: true,
    });
    expect(updated.label).toBe("Casa");
    expect(updated.is_default).toBe(true);

    await deleteAddress(accountId, saved.id);
    await expect(listAddresses(accountId)).resolves.toHaveLength(0);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("enforces the 10-address cap, race-safe", async () => {
    const accountId = await seedAccount();
    for (let i = 0; i < MAX_ADDRESSES_PER_ACCOUNT; i++) {
      await saveAddress(accountId, input({ label: `Addr ${i + 1}` }));
    }
    await expect(saveAddress(accountId, input({ label: "One too many" }))).rejects.toBeInstanceOf(AddressLimitError);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("keeps exactly one default across saves and updates", async () => {
    const accountId = await seedAccount();
    const first = await saveAddress(accountId, input(), { isDefault: true });
    const second = await saveAddress(accountId, input({ label: "Work", city: "Roma" }), { isDefault: true });
    const listed = await listAddresses(accountId);
    expect(listed.filter((a) => a.is_default)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: second.id, is_default: true })]),
    );
    expect(listed.filter((a) => a.is_default)).toHaveLength(1);
    expect(listed[0].id).toBe(second.id); // default sorts first

    const promoted = await updateAddress(accountId, first.id, { address: input(), is_default: true });
    expect(promoted.is_default).toBe(true);
    const after = await listAddresses(accountId);
    expect(after.filter((a) => a.is_default)).toEqual([expect.objectContaining({ id: first.id })]);

    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("promotes a fresh account's first save to default, options or not (THI-2787)", async () => {
    const accountId = await seedAccount();
    // MCP shape: no options at all.
    const mcpSaved = await saveAddress(accountId, input());
    expect(mcpSaved.is_default).toBe(true);
    // Web shape: an explicit false on the first address still auto-defaults
    // (spec §3.1 row 2 — nothing to protect yet).
    const second = await seedAccount();
    const webSaved = await saveAddress(second, input(), { isDefault: false });
    expect(webSaved.is_default).toBe(true);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [second]);
  });

  it("two concurrent first-saves keep both rows and exactly one default (THI-2787 lock)", async () => {
    const accountId = await seedAccount();
    // The per-account advisory lock serializes the two saves, so both commit:
    // the first auto-defaults, the second reads n = 1 and stays non-default —
    // without the lock the loser would 23505 on the partial unique index.
    const [a, b] = await Promise.all([
      saveAddress(accountId, input({ label: "A" })),
      saveAddress(accountId, input({ label: "B" })),
    ]);
    expect(a.is_default).toBe(true);
    expect(b.is_default).toBe(false);
    const listed = await listAddresses(accountId);
    expect(listed).toHaveLength(2);
    expect(listed.filter((x) => x.is_default)).toHaveLength(1); // never two, never zero
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("hard-deletes with the account (ON DELETE CASCADE)", async () => {
    const accountId = await seedAccount();
    await saveAddress(accountId, input());
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM account_addresses WHERE account_id = $1`,
      [accountId],
    );
    expect(rows[0].n).toBe(0);
  });

  it("rejects a non-ISO country at the schema surface too", async () => {
    const accountId = await seedAccount();
    await expect(saveAddress(accountId, input({ country: "XX" }))).rejects.toBeInstanceOf(CountryCodeError);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("markAddressUsed stamps last_used_at, owner-scoped, and never throws", async () => {
    const accountId = await seedAccount();
    const saved = await saveAddress(accountId, input());
    await markAddressUsed(accountId, saved.id);
    const stamped = await client.query<{ last_used_at: string | null }>(
      `SELECT last_used_at FROM account_addresses WHERE id = $1`,
      [saved.id],
    );
    expect(stamped.rows[0].last_used_at).not.toBeNull();
    // Foreign scope is a no-op, not an error (0 rows is fine).
    const foreign = await seedAccount();
    await expect(markAddressUsed(foreign, saved.id)).resolves.toBeUndefined();
    const again = await client.query<{ last_used_at: string | null }>(
      `SELECT last_used_at FROM account_addresses WHERE id = $1`,
      [saved.id],
    );
    expect(again.rows[0].last_used_at).not.toBeNull();
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [foreign]);
  });

  it("persists the advisory verification on save and edit (spec step 4)", async () => {
    setShippoEnv();
    const accountId = await seedAccount();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonRes(shippoValidateBody({ value: "valid" })))
      .mockResolvedValueOnce(
        jsonRes(shippoValidateBody({ value: "partially_valid", recommended: true, score: "high", address: { postal_code: "20198" } })),
      );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const saved = await saveAddress(accountId, input());
      expect(saved.verification).toMatchObject({ status: "verified" });
      // Persisted, not just returned: reload through the read path.
      const reloaded = await listAddresses(accountId);
      expect(reloaded[0].verification).toMatchObject({ status: "verified" });

      const updated = await updateAddress(accountId, saved.id, {
        address: input({ postal_code: "20199" }),
        is_default: false,
      });
      expect(updated.verification).toMatchObject({ status: "suggested", suggested: expect.stringContaining("20198") });
      const after = await getOwnedAddress(accountId, saved.id);
      expect(after.verification).toMatchObject({ status: "suggested" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      clearProviderEnv();
      await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
    }
  });

  it("a failing provider leaves the row saved at not_checked — never fails the save", async () => {
    setShippoEnv();
    const accountId = await seedAccount();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("timeout"))));
    try {
      const saved = await saveAddress(accountId, input());
      expect(saved.verification).toEqual({ status: "not_checked" });
      const reloaded = await listAddresses(accountId);
      expect(reloaded[0].verification).toEqual({ status: "not_checked" });
    } finally {
      vi.unstubAllGlobals();
      clearProviderEnv();
      await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
    }
  });

  it("saving identical content returns the same row and adds none (THI-6165)", async () => {
    const accountId = await seedAccount();
    const first = await saveAddress(accountId, input({ line2: "Scala B" }));
    const again = await saveAddress(accountId, input({ line2: "Scala B" }));
    // Case and surrounding whitespace are not a difference.
    const shouted = await saveAddress(accountId, input({ label: " HOME ", name: "ada lovelace", line2: "scala b", city: "MILANO", country: "it" }));
    expect(again.id).toBe(first.id);
    expect(shouted.id).toBe(first.id);
    expect(shouted.name).toBe("Ada Lovelace"); // the stored row, not the retyped casing
    await expect(listAddresses(accountId)).resolves.toHaveLength(1);

    // Three identical saves at once (the triple-submit) still leave one row.
    const burstAccount = await seedAccount();
    const burst = await Promise.all([1, 2, 3].map(() => saveAddress(burstAccount, input())));
    expect(new Set(burst.map((a) => a.id)).size).toBe(1);
    await expect(listAddresses(burstAccount)).resolves.toHaveLength(1);

    await client.query(`DELETE FROM sellers WHERE id = ANY($1)`, [[accountId, burstAccount]]);
  });

  it("any differing field still inserts a new row (THI-6165)", async () => {
    const accountId = await seedAccount();
    const base = await saveAddress(accountId, input());
    const variants: Array<Partial<AddressInput>> = [
      { label: "Work" },
      { name: "Grace Hopper" },
      { line1: "Via Roma 2" },
      { line2: "Scala B" },
      { city: "Roma" },
      { postal_code: "20122" },
      { country: "FR" },
    ];
    const ids = new Set([base.id]);
    for (const variant of variants) ids.add((await saveAddress(accountId, input(variant))).id);
    expect(ids.size).toBe(variants.length + 1);
    await expect(listAddresses(accountId)).resolves.toHaveLength(variants.length + 1);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("an identical save that asks for the default moves the default, without a new row (THI-6165)", async () => {
    const accountId = await seedAccount();
    const home = await saveAddress(accountId, input()); // first save: the default
    const work = await saveAddress(accountId, input({ label: "Work" }));
    expect(work.is_default).toBe(false);
    const promoted = await saveAddress(accountId, input({ label: "Work" }), { isDefault: true });
    expect(promoted).toMatchObject({ id: work.id, is_default: true });
    const listed = await listAddresses(accountId);
    expect(listed).toHaveLength(2);
    expect(listed.filter((a) => a.is_default).map((a) => a.id)).toEqual([work.id]);
    // Re-saving the old default without asking for it does not move it back.
    const unchanged = await saveAddress(accountId, input(), { isDefault: false });
    expect(unchanged).toMatchObject({ id: home.id, is_default: false });
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });

  it("the cap still refuses new content at 10 rows, while identical content is returned (THI-6165)", async () => {
    const accountId = await seedAccount();
    const saved = [];
    for (let i = 0; i < MAX_ADDRESSES_PER_ACCOUNT; i++) {
      saved.push(await saveAddress(accountId, input({ label: `Addr ${i + 1}` })));
    }
    await expect(saveAddress(accountId, input({ label: "One too many" }))).rejects.toBeInstanceOf(AddressLimitError);
    const existing = await saveAddress(accountId, input({ label: "Addr 3" }));
    expect(existing.id).toBe(saved[2].id);
    await expect(listAddresses(accountId)).resolves.toHaveLength(MAX_ADDRESSES_PER_ACCOUNT);
    await client.query(`DELETE FROM sellers WHERE id = $1`, [accountId]);
  });
});
