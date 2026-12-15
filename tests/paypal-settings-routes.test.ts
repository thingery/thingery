// THI-3706 P2 spec §5.1 (P3-b): GET/PUT/DELETE /api/me/paypal — the owner-only
// PayPal settings record. Session-auth via the signSession cookie pattern
// (tests/notify-preferences-routes.test.ts); DB-backed (skips without
// Postgres — CI runs it). Covers the §9 P3-b matrix: migration idempotence
// (schema applied twice), auth 401s (anonymous + session for a non-existent
// seller), the full validation matrix (1/20/21 chars, symbols, spaces,
// unicode, case preserved as entered, country normalization), the
// attestation-required rejection (row untouched), set→save overwrite with
// attested_at refresh, clear nulls all three in one statement, cross-seller
// isolation, the dedicated rate-limit bucket firing, and the readiness flag
// flipping with the deployment config.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import crypto from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mountApiRoutes } from "../src/routes.js";
import { SESSION_COOKIE, signSession } from "../src/auth.js";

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

const SCHEMA_PATH = path.resolve(__dirname, "..", "db", "schema.sql");
const PUT_INIT = { method: "PUT", headers: { "Content-Type": "application/json" } };

describe.skipIf(!available)("/api/me/paypal settings (THI-3706 §5.1, P3-b)", () => {
  let db: pg.Client;
  let server: Server;
  let base = "";
  const runTag = crypto.randomBytes(4).toString("hex");
  let cookie = "";
  let otherCookie = "";
  let sellerId = "";
  let otherId = "";
  // Dedicated seller for the rate-limit test: the bucket key is per-seller, so
  // burning this bucket never affects the other cases (or other suites).
  let limitedId = "";
  let limitedCookie = "";
  const savedEnv = { enabled: process.env.PAYPAL_DIRECT_ENABLED, countries: process.env.PAYPAL_SELLER_COUNTRIES };

  /** The raw stored row (the route's own view is tested separately). */
  async function storedRow(id: string): Promise<{ username: string | null; country: string | null; attested_at: Date | null }> {
    const { rows } = await db.query<{ paypal_me_username: string | null; paypal_me_country: string | null; paypal_commercial_attested_at: Date | null }>(
      "SELECT paypal_me_username, paypal_me_country, paypal_commercial_attested_at FROM sellers WHERE id = $1",
      [id],
    );
    return { username: rows[0].paypal_me_username, country: rows[0].paypal_me_country, attested_at: rows[0].paypal_commercial_attested_at };
  }

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    // Idempotence is exercised for real: the suite applies the schema TWICE
    // (and a dedicated test below applies it a third time). Every earlier
    // migration already ran on this DB — additive expansion must not break.
    await db.query(readFileSync(SCHEMA_PATH, "utf8"));
    await db.query(readFileSync(SCHEMA_PATH, "utf8"));

    const mk = async (): Promise<string> => {
      const r = await db.query<{ id: string }>(
        `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', 'THI-3706 PayPal settings') RETURNING id`,
        [`thi3706p-${runTag}-${crypto.randomUUID().slice(0, 8)}@example.test`],
      );
      return r.rows[0].id;
    };
    sellerId = await mk();
    otherId = await mk();
    limitedId = await mk();
    cookie = `${SESSION_COOKIE}=${signSession(sellerId)}`;
    otherCookie = `${SESSION_COOKIE}=${signSession(otherId)}`;
    limitedCookie = `${SESSION_COOKIE}=${signSession(limitedId)}`;

    const app = express();
    app.use(express.json({ limit: "100kb" }));
    mountApiRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });
  afterAll(async () => {
    // env restore (the readiness test toggles the deployment flags).
    if (savedEnv.enabled === undefined) delete process.env.PAYPAL_DIRECT_ENABLED;
    else process.env.PAYPAL_DIRECT_ENABLED = savedEnv.enabled;
    if (savedEnv.countries === undefined) delete process.env.PAYPAL_SELLER_COUNTRIES;
    else process.env.PAYPAL_SELLER_COUNTRIES = savedEnv.countries;
    server?.close();
    await db.end().catch(() => {});
  });

  it("migration idempotence: a third full apply of schema.sql succeeds (§9 P3-b)", async () => {
    await expect(db.query(readFileSync(SCHEMA_PATH, "utf8"))).resolves.toBeTruthy();
    const { rows } = await db.query<{ column_name: string; data_type: string; character_maximum_length: number | null }>(
      `SELECT column_name, data_type, character_maximum_length FROM information_schema.columns
        WHERE table_name = 'sellers' AND column_name LIKE 'paypal\\_%' ESCAPE '\\'
        ORDER BY column_name`,
    );
    expect(rows).toEqual([
      { column_name: "paypal_commercial_attested_at", data_type: "timestamp with time zone", character_maximum_length: null },
      { column_name: "paypal_me_country", data_type: "character", character_maximum_length: 2 },
      { column_name: "paypal_me_username", data_type: "text", character_maximum_length: null },
    ]);
  });

  it("anonymous → 401 on all three verbs", async () => {
    expect((await fetch(`${base}/api/me/paypal`)).status).toBe(401);
    expect(
      (await fetch(`${base}/api/me/paypal`, { ...PUT_INIT, body: JSON.stringify({ username: "Shop", country: "IT", attested: true }) })).status,
    ).toBe(401);
    expect((await fetch(`${base}/api/me/paypal`, { method: "DELETE" })).status).toBe(401);
  });

  it("a session signed for a non-existent seller → 401 (owner-only: no row, no route)", async () => {
    const ghost = `${SESSION_COOKIE}=${signSession(crypto.randomUUID())}`;
    expect((await fetch(`${base}/api/me/paypal`, { headers: { cookie: ghost } })).status).toBe(401);
  });

  it("unset GET → all-null record with ready:false (uniform shape for the form)", async () => {
    const res = await fetch(`${base}/api/me/paypal`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ paypal: { username: null, country: null, attested_at: null, ready: false } });
  });

  it("PUT writes all three with attested_at=now(), stores case AS ENTERED, normalizes country", async () => {
    const res = await fetch(`${base}/api/me/paypal`, {
      ...PUT_INIT,
      headers: { ...PUT_INIT.headers, cookie },
      body: JSON.stringify({ username: "  MyShop  ", country: "it", attested: true }),
    });
    expect(res.status).toBe(200);
    const { paypal } = (await res.json()) as { paypal: { username: string | null; country: string | null; attested_at: string | null; ready: boolean } };
    // Boundary trim happened once; the stored form is the validated form.
    expect(paypal.username).toBe("MyShop");
    expect(paypal.country).toBe("IT");
    expect(paypal.attested_at).toBeTruthy();
    // Flag off in this deployment (env unset) → the derived flag is false.
    expect(paypal.ready).toBe(false);
    // Exactly the four documented keys — nothing else leaks out.
    expect(Object.keys(paypal).sort()).toEqual(["attested_at", "country", "ready", "username"]);
    const row = await storedRow(sellerId);
    expect(row.username).toBe("MyShop");
    expect(row.country).toBe("IT");
    expect(row.attested_at).not.toBeNull();
  });

  it("set → save overwrites username+country and refreshes attested_at (re-attestation)", async () => {
    const before = await storedRow(sellerId);
    const res = await fetch(`${base}/api/me/paypal`, {
      ...PUT_INIT,
      headers: { ...PUT_INIT.headers, cookie },
      body: JSON.stringify({ username: "SecondShop", country: "FR", attested: true }),
    });
    expect(res.status).toBe(200);
    const { paypal } = (await res.json()) as { paypal: { username: string | null; country: string | null; attested_at: string | null } };
    expect(paypal.username).toBe("SecondShop");
    expect(paypal.country).toBe("FR");
    const after = await storedRow(sellerId);
    expect(after.username).toBe("SecondShop");
    expect(after.country).toBe("FR");
    expect(after.attested_at!.getTime()).toBeGreaterThanOrEqual(before.attested_at!.getTime());
  });

  it("readiness flips with the deployment flags (derived, never stored)", async () => {
    process.env.PAYPAL_DIRECT_ENABLED = "1";
    process.env.PAYPAL_SELLER_COUNTRIES = "FR";
    try {
      const res = await fetch(`${base}/api/me/paypal`, { headers: { cookie } });
      const { paypal } = (await res.json()) as { paypal: { ready: boolean } };
      // FR is on the enablement list, handle + attestation set → ready.
      expect(paypal.ready).toBe(true);
      process.env.PAYPAL_SELLER_COUNTRIES = "IT";
      const res2 = await fetch(`${base}/api/me/paypal`, { headers: { cookie } });
      const { paypal: paypal2 } = (await res2.json()) as { paypal: { ready: boolean } };
      expect(paypal2.ready).toBe(false);
      // Kill flag off → inert regardless of the list.
      process.env.PAYPAL_DIRECT_ENABLED = "0";
      process.env.PAYPAL_SELLER_COUNTRIES = "FR";
      const res3 = await fetch(`${base}/api/me/paypal`, { headers: { cookie } });
      const { paypal: paypal3 } = (await res3.json()) as { paypal: { ready: boolean } };
      expect(paypal3.ready).toBe(false);
    } finally {
      if (savedEnv.enabled === undefined) delete process.env.PAYPAL_DIRECT_ENABLED;
      else process.env.PAYPAL_DIRECT_ENABLED = savedEnv.enabled;
      if (savedEnv.countries === undefined) delete process.env.PAYPAL_SELLER_COUNTRIES;
      else process.env.PAYPAL_SELLER_COUNTRIES = savedEnv.countries;
    }
  });

  it("validation matrix: bad username → 400 invalid_username, stored row untouched", async () => {
    const before = await storedRow(sellerId);
    for (const username of [
      "a".repeat(21), // 21 chars (20 is the PayPal max)
      "shop.1", // dot
      "shop-one", // hyphen
      "shop_1", // underscore
      "Foo Bar", // space (no trimming inside validation)
      "Café", // unicode
      "boutique€", // currency symbol
      "", // empty after boundary trim
      "   ", // whitespace-only → trims to empty
    ]) {
      const res = await fetch(`${base}/api/me/paypal`, {
        ...PUT_INIT,
        headers: { ...PUT_INIT.headers, cookie },
        body: JSON.stringify({ username, country: "IT", attested: true }),
      });
      expect(res.status, username).toBe(400);
      expect(await res.json(), username).toEqual({ error: "invalid_username" });
    }
    expect(await storedRow(sellerId)).toEqual(before);
  });

  it("charset edges accepted: 1 char and 20 chars save fine", async () => {
    for (const username of ["a", "A".repeat(20)]) {
      const res = await fetch(`${base}/api/me/paypal`, {
        ...PUT_INIT,
        headers: { ...PUT_INIT.headers, cookie },
        body: JSON.stringify({ username, country: "IT", attested: true }),
      });
      expect(res.status, username).toBe(200);
    }
  });

  it("bad country → 400 invalid_country (any length junk, row untouched)", async () => {
    const before = await storedRow(sellerId);
    for (const country of ["XX", "ITALY", "12", "i t"]) {
      const res = await fetch(`${base}/api/me/paypal`, {
        ...PUT_INIT,
        headers: { ...PUT_INIT.headers, cookie },
        body: JSON.stringify({ username: "MyShop", country, attested: true }),
      });
      expect(res.status, country).toBe(400);
      expect(await res.json(), country).toEqual({ error: "invalid_country" });
    }
    expect(await storedRow(sellerId)).toEqual(before);
  });

  it("attested:false → 400 attestation_required, stored row untouched (unset state too)", async () => {
    const before = await storedRow(sellerId);
    const res = await fetch(`${base}/api/me/paypal`, {
      ...PUT_INIT,
      headers: { ...PUT_INIT.headers, cookie },
      body: JSON.stringify({ username: "MyShop", country: "IT", attested: false }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "attestation_required" });
    expect(await storedRow(sellerId)).toEqual(before);
  });

  it("shape/type errors → 400 invalid_request (no domain slug, row untouched)", async () => {
    const before = await storedRow(sellerId);
    for (const body of [
      { username: 123, country: "IT", attested: true },
      { username: "MyShop", country: "IT" }, // attested missing
      { username: "MyShop", country: "IT", attested: "yes" },
      { country: "IT", attested: true }, // username missing
    ]) {
      const res = await fetch(`${base}/api/me/paypal`, {
        ...PUT_INIT,
        headers: { ...PUT_INIT.headers, cookie },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request" });
    }
    expect(await storedRow(sellerId)).toEqual(before);
  });

  it("cross-seller isolation: /me routes only ever touch the caller's own row", async () => {
    // A saves first; B's writes/clears must never touch A's row.
    const resA = await fetch(`${base}/api/me/paypal`, {
      ...PUT_INIT,
      headers: { ...PUT_INIT.headers, cookie },
      body: JSON.stringify({ username: "IsolationA", country: "IT", attested: true }),
    });
    expect(resA.status).toBe(200);
    // B saves; A's row unchanged.
    const resB = await fetch(`${base}/api/me/paypal`, {
      ...PUT_INIT,
      headers: { ...PUT_INIT.headers, cookie: otherCookie },
      body: JSON.stringify({ username: "OtherShop", country: "IT", attested: true }),
    });
    expect(resB.status).toBe(200);
    expect((await storedRow(sellerId)).username).toBe("IsolationA");
    // A's GET shows only A's own record — never B's handle.
    const getA = await fetch(`${base}/api/me/paypal`, { headers: { cookie } });
    const getABody = (await getA.json()) as { paypal: { username: string | null } };
    expect(getABody.paypal.username).toBe("IsolationA");
    // B clears; A's row is untouched.
    const delB = await fetch(`${base}/api/me/paypal`, { method: "DELETE", headers: { cookie: otherCookie } });
    expect(delB.status).toBe(200);
    expect((await storedRow(sellerId)).username).toBe("IsolationA");
  });

  it("clear nulls all three in one statement (no partial state); idempotent", async () => {
    // Ensure a set state first (isolation above may have left A set or not).
    const save = await fetch(`${base}/api/me/paypal`, {
      ...PUT_INIT,
      headers: { ...PUT_INIT.headers, cookie },
      body: JSON.stringify({ username: "ClearShop", country: "IT", attested: true }),
    });
    expect(save.status).toBe(200);
    expect((await storedRow(sellerId)).username).not.toBeNull();
    const res = await fetch(`${base}/api/me/paypal`, { method: "DELETE", headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ paypal: null });
    const row = await storedRow(sellerId);
    expect(row).toEqual({ username: null, country: null, attested_at: null });
    // Second clear on an unset row: still ok.
    const res2 = await fetch(`${base}/api/me/paypal`, { method: "DELETE", headers: { cookie } });
    expect(res2.status).toBe(200);
    expect(await storedRow(sellerId)).toEqual({ username: null, country: null, attested_at: null });
  });

  it("rate-limit bucket fires: 60 requests pass, the 61st → 429 (dedicated seller)", async () => {
    for (let i = 0; i < 60; i++) {
      const res = await fetch(`${base}/api/me/paypal`, { headers: { cookie: limitedCookie } });
      expect(res.status, `request ${i + 1}`).toBe(200);
    }
    const res = await fetch(`${base}/api/me/paypal`, { headers: { cookie: limitedCookie } });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "Too many requests. Try again later." });
    // Writes are capped by the same bucket.
    const put = await fetch(`${base}/api/me/paypal`, {
      ...PUT_INIT,
      headers: { ...PUT_INIT.headers, cookie: limitedCookie },
      body: JSON.stringify({ username: "FloodShop", country: "IT", attested: true }),
    });
    expect(put.status).toBe(429);
  });

  // THI-3736 (verdict THI-3709 Q4 — the binding P5 gate): every successful
  // save/clear plans ONE seller security email to the address of record
  // (account-less `security.paypal_handle_change.v1` outbox row). Own
  // sellers so the shared limiter buckets above never interfere.
  describe("seller security email on every save/clear (THI-3736)", () => {
    let emailId = "";
    let emailCookie = "";
    let noEmailId = "";
    let noEmailCookie = "";
    beforeAll(async () => {
      const mk = async (withEmail: boolean): Promise<string> => {
        const r = await db.query<{ id: string }>(
          `INSERT INTO sellers (email, password_hash, display_name) VALUES ($1, 'x', 'THI-3736 handle email gate') RETURNING id`,
          [withEmail ? `thi3736-${runTag}-${crypto.randomUUID().slice(0, 8)}@example.test` : null],
        );
        return r.rows[0].id;
      };
      emailId = await mk(true);
      noEmailId = await mk(false);
      emailCookie = `${SESSION_COOKIE}=${signSession(emailId)}`;
      noEmailCookie = `${SESSION_COOKIE}=${signSession(noEmailId)}`;
    });

    /** The planned notices for one seller, oldest first. */
    async function notices(id: string): Promise<Array<{ to_email: string; subject: string; template: string; payload: Record<string, unknown> }>> {
      const { rows } = await db.query<{
        to_email: string;
        subject: string;
        template: string;
        payload: Record<string, unknown>;
      }>(
        `SELECT to_email, subject, template, payload FROM email_outbox
          WHERE dedupe_key LIKE 'security.paypal_handle:' || $1 || ':%'
          ORDER BY created_at ASC, id ASC`,
        [id],
      );
      return rows;
    }

    it("first save → exactly one notice to the address of record, stating the handle", async () => {
      const res = await fetch(`${base}/api/me/paypal`, {
        ...PUT_INIT,
        headers: { ...PUT_INIT.headers, cookie: emailCookie },
        body: JSON.stringify({ username: "GateShop", country: "IT", attested: true }),
      });
      expect(res.status).toBe(200);
      const rows = await notices(emailId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        to_email: expect.stringContaining(`thi3736-${runTag}-`),
        template: "security.paypal_handle_change.v1",
        payload: { change: "set", username: "GateShop", country: "IT" },
      });
      expect(rows[0].subject).toContain("PayPal payment handle changed");
    });

    it("every save emails: an overwrite plans a SECOND notice (new handle)", async () => {
      const res = await fetch(`${base}/api/me/paypal`, {
        ...PUT_INIT,
        headers: { ...PUT_INIT.headers, cookie: emailCookie },
        body: JSON.stringify({ username: "GateShop2", country: "DE", attested: true }),
      });
      expect(res.status).toBe(200);
      const rows = await notices(emailId);
      expect(rows).toHaveLength(2);
      expect(rows[1].payload).toEqual({ change: "set", username: "GateShop2", country: "DE" });
    });

    it("clear (set→unset) → one cleared notice; no-op clear → still one (verdict: every clear)", async () => {
      const del = await fetch(`${base}/api/me/paypal`, { method: "DELETE", headers: { cookie: emailCookie } });
      expect(del.status).toBe(200);
      const rows = await notices(emailId);
      expect(rows).toHaveLength(3);
      expect(rows[2]).toMatchObject({ template: "security.paypal_handle_change.v1", payload: { change: "cleared" } });
      expect(rows[2].subject).toContain("PayPal payments turned off");
      // No-op clear: idempotent route, and the "turned off" wording stays
      // true — the notice fires (letter of the verdict).
      const del2 = await fetch(`${base}/api/me/paypal`, { method: "DELETE", headers: { cookie: emailCookie } });
      expect(del2.status).toBe(200);
      expect(await notices(emailId)).toHaveLength(4);
    });

    it("rejected save → NO notice (nothing changed; audit side is the security event)", async () => {
      const res = await fetch(`${base}/api/me/paypal`, {
        ...PUT_INIT,
        headers: { ...PUT_INIT.headers, cookie: emailCookie },
        body: JSON.stringify({ username: "bad handle!", country: "IT", attested: true }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_username" });
      expect(await notices(emailId)).toHaveLength(4);
    });

    it("seller with NULL email → write succeeds, no notice planned", async () => {
      const res = await fetch(`${base}/api/me/paypal`, {
        ...PUT_INIT,
        headers: { ...PUT_INIT.headers, cookie: noEmailCookie },
        body: JSON.stringify({ username: "NoAddr", country: "IT", attested: true }),
      });
      expect(res.status).toBe(200);
      expect(await notices(noEmailId)).toHaveLength(0);
    });

    it("rate-limited write → NO notice (the 429 seller never planned one)", async () => {
      // limitedCookie's bucket is exhausted above (its PUT was 429, its
      // GETs plan nothing); DB-only read — no route call to re-burn it.
      expect(await notices(limitedId)).toHaveLength(0);
    });
  });
});
