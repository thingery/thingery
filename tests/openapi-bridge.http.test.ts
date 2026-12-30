// THI-4233 (PR B): HTTP-level tests for the OpenAPI bridge over the real
// mounted surface — GET /openapi/mcp.json (generated document) and the
// dispatch state machine's DB-backed transitions, including the two the
// DB-free unit suite could not pin exactly:
//
//   - anonymous PUBLIC read  → 200 with the tool's JSON payload (not wrapped
//     in MCP envelope — the plain object the model reads);
//   - presented-but-invalid thg_ credential → 401 invalid_token challenge,
//     never a silent anonymous downgrade;
//   - authenticated per-account read with a REAL thg_ key → 200 (the exact
//     path a ChatGPT Action takes for "my listings").
//
// DB-backed (skips without a reachable Postgres); seeds one seller with an
// API-key hash and deletes exactly that row — no TRUNCATE, no interference
// with other suites.

import express from "express";
import type { Server } from "node:http";
import crypto from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openapiBridgeRoutes } from "../src/openapi-bridge.js";
import { RateLimiter } from "../src/rate-limit.js";
import { OPENAPI_BRIDGE_TOOLS } from "../src/openapi-bridge.js";
import { listenLocal } from "./listen-local.js";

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

describe.skipIf(!available)("OpenAPI bridge over HTTP (THI-4233)", () => {
  let server: Server;
  let baseUrl: string;
  let db: pg.Client;
  let seededSellerId: string;
  // Fixture key: deliberately short after the thg_ prefix (19 chars total) so
  // the gitleaks thingery-seller-api-key rule (length floor 20) ignores it.
  const apiKey = "thg_bridge-test-key";

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    // Seed one seller with a working thg_ key (sha256 hex at rest, exactly
    // what apiKeyHash produces) — the per-account read happy path.
    const hash = crypto.createHash("sha256").update(apiKey, "utf8").digest("hex");
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO sellers (display_name, email, api_key_hash, api_key_prefix, api_key_created_at)
       VALUES ($1, $2, $3, $4, now()) RETURNING id`,
      ["Bridge Test Seller", "bridge-openapi-test@example.com", hash, "thg_test"],
    );
    seededSellerId = rows[0].id;

    const app = express();
    app.use("/openapi", openapiBridgeRoutes({ authedLimiter: new RateLimiter(1000, 60_000), anonLimiter: new RateLimiter(1000, 60_000) }));
    server = await listenLocal(app);
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await db.query(`DELETE FROM sellers WHERE id = $1`, [seededSellerId]);
    await db.end().catch(() => {});
    server?.close();
  });

  it("GET /openapi/mcp.json → 200, OpenAPI 3.1.0, one path per allowlisted tool", async () => {
    const res = await fetch(`${baseUrl}/openapi/mcp.json`);
    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths).length).toBe(OPENAPI_BRIDGE_TOOLS.size);
    expect(doc.servers[0].url).toContain("127.0.0.1"); // issuerFromRequest: Host-based for self-hosters
    expect(doc.components.securitySchemes.thingery_bearer.scheme).toBe("bearer");
  });

  it("anonymous search_items → 200 with the plain tool payload (no MCP envelope)", async () => {
    const res = await fetch(`${baseUrl}/openapi/mcp/search_items`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).not.toHaveProperty("isError");
    expect(body).toHaveProperty("count");
    expect(Array.isArray(body.results)).toBe(true);
  });

  it("authenticated my_listings with a real thg_ key → 200 (the ChatGPT Action path)", async () => {
    const res = await fetch(`${baseUrl}/openapi/mcp/my_listings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.error).toBeUndefined();
  });

  it("presented-but-invalid thg_ key → 401 invalid_token challenge (fail closed)", async () => {
    const res = await fetch(`${baseUrl}/openapi/mcp/search_items`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer thg_unknown-key" },
      body: "{}",
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect((await res.json()).error).toBe("invalid_token");
  });

  it("anonymous my_listings → 401 plain challenge (onboarding path)", async () => {
    const res = await fetch(`${baseUrl}/openapi/mcp/my_listings`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("authentication required");
  });

  it("bad JSON body → 400 invalid_json", async () => {
    const res = await fetch(`${baseUrl}/openapi/mcp/search_items`, { method: "POST", body: "{nope" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_json");
  });

  it("GET dispatch → 405", async () => {
    expect((await fetch(`${baseUrl}/openapi/mcp/search_items`)).status).toBe(405);
  });
});
