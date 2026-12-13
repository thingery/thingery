// Seller confirm-amount UX (THI-3706 P3-f; spec §5.3 + §9 P3-f test list):
// - confirm_payment's optional `received_amount_cents` input rides the #24
//   order_events row as `payload.received_amount_cents` — the seller's own
//   statement of what actually arrived.
// - Absent input ⇒ payload `{}` (today's shape — the column default, now
//   written explicitly by applyTransition for every transition row).
// - A mismatch against `get_order`'s total_price_cents is recorded, never
//   blocked: the seller's confirmation is the only payment control.
// - Tool schema: integers 0..100_000_000, optional; negatives, non-integers
//   and over-max values are rejected.
// - `get_order` already carries `total_price_cents` (price + shipping +
//   label-quote + buyer-protection-fee, both parties, all modes) — the
//   spec's "expected total" requirement is met by the existing field; these
//   tests pin it so a regression would surface here.
//
// DB-backed where a database is needed; skips without Postgres. Nothing here
// touches production config (process.env only, cleaned up on exit).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { z } from "zod";
import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerTools } from "../src/tools.js";
import { confirmPayment } from "../src/fulfillment.js";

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

/** Captures the MCP tools' zod schemas + handlers via a fake server (same
 *  pattern as chat-order-tools.test.ts) for schema-level assertions. */
function mcpTools() {
  const shapes = new Map<string, z.ZodTypeAny>();
  const handlers = new Map<string, (a: Record<string, unknown>) => Promise<{ isError?: boolean; content?: { text?: string }[] }>>();
  registerTools(
    {
      registerTool(name: string, config: { inputSchema?: Record<string, z.ZodTypeAny> }, handler: never) {
        shapes.set(name, z.object(config.inputSchema ?? {}));
        handlers.set(name, handler as never);
      },
    } as never,
    { seller: null } as never,
  );
  return {
    shape: (name: string) => shapes.get(name)!,
    call: async (name: string, args: Record<string, unknown>) => {
      const r = await handlers.get(name)!(args);
      return { isError: r.isError === true, payload: JSON.parse(r.content![0].text!) as Record<string, unknown> };
    },
  };
}

describe("confirm_payment tool schema (THI-3706 P3-f, spec §5.3)", () => {
  const mcp = mcpTools();
  const UUID = "11111111-1111-4111-8111-111111111111";

  it("received_amount_cents is optional: absent and valid values both parse", () => {
    expect(mcp.shape("confirm_payment").safeParse({ order_id: UUID }).success).toBe(true);
    expect(mcp.shape("confirm_payment").safeParse({ order_id: UUID, received_amount_cents: 10500 }).success).toBe(true);
    expect(mcp.shape("confirm_payment").safeParse({ order_id: UUID, received_amount_cents: 0 }).success).toBe(true);
  });

  it("schema rejects negatives, non-integers and over-max values", () => {
    expect(mcp.shape("confirm_payment").safeParse({ order_id: UUID, received_amount_cents: -1 }).success).toBe(false);
    expect(mcp.shape("confirm_payment").safeParse({ order_id: UUID, received_amount_cents: 10.5 }).success).toBe(false);
    expect(mcp.shape("confirm_payment").safeParse({ order_id: UUID, received_amount_cents: 100_000_001 }).success).toBe(false);
    expect(mcp.shape("confirm_payment").safeParse({ order_id: UUID, received_amount_cents: "10500" }).success).toBe(false);
  });

  it("description copy: the §5.3 exact sentences are present", () => {
    let description = "";
    registerTools(
      {
        registerTool(name: string, config: { description?: string }, _handler: never) {
          if (name === "confirm_payment") description = config.description ?? "";
        },
      } as never,
      { seller: null } as never,
    );
    expect(description).toContain(
      "Confirm the exact amount you received — `get_order`'s `total_price_cents` is what the buyer was asked to pay.",
    );
    expect(description).toContain(
      "Thingery cannot verify PayPal (or any off-platform) payments; your confirmation is the control.",
    );
  });
});

describe.skipIf(!available)("confirm-amount payload on #24 (THI-3706 P3-f, spec §9)", () => {
  let db: pg.Client;
  let n = 0;
  const ids: { sellerId: string; buyerId: string } = { sellerId: "", buyerId: "" };

  beforeAll(async () => {
    db = new pg.Client({ connectionString });
    await db.connect();
    await db.query(readFileSync(schemaPath, "utf8"));
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    await db.query("TRUNCATE order_events, webhook_events, orders, items, sellers RESTART IDENTITY CASCADE");
    n += 1;
    const s = `ca${n}`, b = `cb${n}`;
    await db.query(
      "INSERT INTO sellers (api_key_hash, display_name, email) VALUES ($1,$2,$3), ($4,$5,$6)",
      [`thg_${s}`, s, `${s}@t.dev`, `thg_${b}`, b, `${b}@t.dev`],
    );
    const r = await db.query(
      `SELECT (SELECT id FROM sellers WHERE email=$1) AS seller, (SELECT id FROM sellers WHERE email=$2) AS buyer`,
      [`${s}@t.dev`, `${b}@t.dev`],
    );
    ids.sellerId = r.rows[0].seller;
    ids.buyerId = r.rows[0].buyer;
  });

  /** Pending off_platform pickup order (the only state #24 leaves). */
  const seedPendingOrder = async (opts: { price?: number; shipping?: number } = {}) => {
    const item = await db.query<{ id: string }>(
      `INSERT INTO items (seller_id, title, price_cents, shipping_price_cents, shipping_tier, currency, status)
       VALUES ($1, $2, $3, $4, 'local', 'EUR', 'active') RETURNING id`,
      [ids.sellerId, `Item ${n}`, opts.price ?? 10000, opts.shipping ?? 0],
    );
    const order = await db.query<{ id: string }>(
      `INSERT INTO orders (item_id, seller_id, buyer_id, status, payment_mode, price_cents, shipping_price_cents, currency, fulfillment)
       VALUES ($1,$2,$3,'pending','off_platform',$4,$5,'EUR','pickup') RETURNING id`,
      [item.rows[0].id, ids.sellerId, ids.buyerId, opts.price ?? 10000, opts.shipping ?? 0],
    );
    return order.rows[0].id;
  };

  const transitionRows = async (orderId: string) =>
    db.query<{ event_type: string; from_status: string; to_status: string; payload: Record<string, unknown> }>(
      `SELECT event_type, from_status, to_status, payload FROM order_events
       WHERE order_id = $1 AND event_type = 'transition' AND to_status = 'sold'`,
      [orderId],
    );

  it("received_amount_cents lands on the #24 order_events payload", async () => {
    const orderId = await seedPendingOrder({ price: 10000, shipping: 500 });
    await confirmPayment(orderId, ids.sellerId, "paypal received", 10500);
    const rows = (await transitionRows(orderId)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ from_status: "pending", to_status: "sold", payload: { received_amount_cents: 10500 } });
  });

  it("absent input ⇒ payload {} (today's shape)", async () => {
    const orderId = await seedPendingOrder();
    await confirmPayment(orderId, ids.sellerId, "cash at pickup");
    const rows = (await transitionRows(orderId)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toEqual({});
  });

  it("amount mismatch vs the asked total is recorded, never blocked", async () => {
    const orderId = await seedPendingOrder({ price: 10000, shipping: 500 }); // asked: 10500
    const order = await confirmPayment(orderId, ids.sellerId, "buyer paid 90 — accepted", 9000);
    expect(order.status).toBe("sold");
    const rows = (await transitionRows(orderId)).rows;
    expect(rows[0].payload).toEqual({ received_amount_cents: 9000 });
  });

  it("MCP handler passes received_amount_cents through to the #24 payload", async () => {
    const orderId = await seedPendingOrder({ price: 12500 });
    let confirm!: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content?: { text?: string }[] }>;
    registerTools(
      {
        registerTool(name: string, _c: unknown, handler: typeof confirm) {
          if (name === "confirm_payment") confirm = handler;
        },
      } as never,
      { seller: { id: ids.sellerId } } as never,
    );
    const res = await confirm({ order_id: orderId, received_amount_cents: 12500 });
    expect(res.isError === true).toBe(false);
    const payload = JSON.parse(res.content![0].text!) as { order: { status: string } };
    expect(payload.order.status).toBe("sold");
    const rows = (await transitionRows(orderId)).rows;
    expect(rows[0].payload).toEqual({ received_amount_cents: 12500 });
  });

  it("get_order carries total_price_cents = asked total for both parties (expected total, §5.3)", async () => {
    const orderId = await seedPendingOrder({ price: 10000, shipping: 500 });
    let getOrder!: (a: Record<string, unknown>) => Promise<{ isError?: boolean; content?: { text?: string }[] }>;
    registerTools(
      {
        registerTool(name: string, _c: unknown, handler: typeof getOrder) {
          if (name === "get_order") getOrder = handler;
        },
      } as never,
      { seller: { id: ids.buyerId } } as never,
    );
    const asBuyer = JSON.parse((await getOrder({ order_id: orderId })).content![0].text!) as {
      order: { total_price_cents: number };
    };
    registerTools(
      {
        registerTool(name: string, _c: unknown, handler: typeof getOrder) {
          if (name === "get_order") getOrder = handler;
        },
      } as never,
      { seller: { id: ids.sellerId } } as never,
    );
    const asSeller = JSON.parse((await getOrder({ order_id: orderId })).content![0].text!) as {
      order: { total_price_cents: number };
    };
    // price 10000 + shipping 500 — what the buyer was asked to pay.
    expect(asBuyer.order.total_price_cents).toBe(10500);
    expect(asSeller.order.total_price_cents).toBe(10500);
  });
});
