// THI-4233: MCP-to-OpenAPI bridge — the classic ChatGPT GPT-builder Actions
// route into Thingery, independent of the native /mcp connector (two
// independent routes into ChatGPT = resilience; this module owns the OpenAPI
// route only).
//
// Two surfaces, both derived from the ONE source of truth (the tool registry
// in src/tools.ts, via the same capturing-registrar pattern as
// scripts/gen-tool-docs.ts — never a hand-maintained copy):
//
//   GET  /openapi/mcp.json     — an OpenAPI 3.1 document generated per request
//                                 from the live registry (zero drift by
//                                 construction), servers[].url from
//                                 issuerFromRequest (same PUBLIC_BASE_URL-else-
//                                 Host rule as the OAuth issuer).
//   POST /openapi/mcp/{tool}   — credential-aware REST dispatch to the SAME
//                                 handlers as /mcp: same authenticateRequest,
//                                 same limiter instances and keying, same
//                                 method-aware 401 challenge, same analytics
//                                 proxy (withToolResultLogging) so the funnel
//                                 metrics stay continuous across both routes.
//
// The dispatch surface is a frozen, read/browse-only allowlist
// (OPENAPI_BRIDGE_TOOLS): no write tool, no money-moving tool, no LLM-spend
// tool can enter it — tests/openapi-bridge.test.ts pins the table exactly, so
// a new tool is invisible to the bridge until it is deliberately added.
//
// Mounting: BEFORE the global body parsers (this module parses its own raw
// body with a tight cap — read-tool arguments are tiny), from src/index.ts,
// on the mcpRoutes precedent of a dedicated router mounted at app root.
// src/routes.ts, src/tools.ts, src/auth.ts and db/schema.sql are untouched.

import express, { type Request, type Response, type Router } from "express";
import { z } from "zod";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { authenticateRequest } from "./auth.js";
import { issuerFromRequest } from "./oauth.js";
import { logSecurityEvent } from "./security-events.js";
import { RateLimiter } from "./rate-limit.js";
import { withToolResultLogging } from "./analytics.js";
import { credentialKind } from "./mcp-gate.js";
import {
  CONTENT_PROVENANCE_NOTE,
  PROTECTED_TOOLS,
  registerTools,
  type ToolContext,
  type ToolRegistrar,
} from "./tools.js";
import { VERSION } from "./version.js";

// ---------------------------------------------------------------------------
// The ChatGPT-safe tool subset (spec THI-4233 §4.2): read/browse only —
// 7 public discovery reads + 8 per-account reads (all of the latter are in
// PROTECTED_TOOLS, so anonymous callers keep the method-aware 401-challenge
// onboarding path). Excluded BY POLICY, enforced by drift test: every
// write/order/payment/payout/dispute/shipping/address tool; draft_listing and
// format_listing (authoring lane with per-call LLM spend); get_seller_balance
// (money data, flag-conditional); the session-only account-settings tools.
export const OPENAPI_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
  // Public discovery + public reads.
  "describe_category",
  "search_items",
  "get_item",
  "get_seller_summary",
  "get_seller_reviews",
  "search_wanted",
  "get_wanted",
  // Per-account reads (bearer-protected via PROTECTED_TOOLS membership).
  "my_listings",
  "my_orders",
  "get_order",
  "my_wanted",
  "my_intents",
  "my_matches",
  "list_notifications",
  "list_order_messages",
]);

/** The subset that is safely callable without any credential. Everything else
 *  on the bridge is protected: anonymous calls get the /mcp 401 challenge. */
export const PUBLIC_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
  "describe_category",
  "search_items",
  "get_item",
  "get_seller_summary",
  "get_seller_reviews",
  "search_wanted",
  "get_wanted",
]);

/** Single body cap for bridge dispatch (spec THI-4233 §4.1): every allowlisted
 *  tool takes tiny JSON arguments (query/category/limit/id). 64 KiB is
 *  generous headroom above any legitimate read call; large payloads are a
 *  write-tool shape, and write tools cannot exist on this surface. */
export const OPENAPI_BRIDGE_MAX_BODY_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// Registry capture. registerTools runs through the analytics proxy (THI-394
// parity with /mcp: every dispatch emits the outcome-aware tool_result funnel
// line) onto a forwarding registrar that keeps ONLY the allowlisted tools —
// the same structural pattern the /mcp directory profile uses for its subset.
// Handlers close over the per-request ToolContext (seller resolved from the
// Authorization header), exactly like buildServer() does per /mcp request.

type CapturedTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: z.ZodRawShape;
  annotations?: ToolAnnotations;
  handler: (args: unknown) => CallToolResult | Promise<CallToolResult>;
};

function captureBridgeTools(ctx: ToolContext): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const capture: ToolRegistrar = {
    registerTool(name, config, handler) {
      if (!OPENAPI_BRIDGE_TOOLS.has(name)) return;
      tools.set(name, {
        name,
        title: config.title,
        description: config.description,
        inputSchema: config.inputSchema,
        annotations: config.annotations,
        handler: handler as CapturedTool["handler"],
      });
    },
  };
  registerTools(withToolResultLogging(capture, ctx), ctx);
  return tools;
}

// ---------------------------------------------------------------------------
// OpenAPI 3.1 document generation. zod v4's built-in z.toJSONSchema converts
// each tool's input shape (io:"input" = the arguments a caller sends); the
// $schema key is dropped because OpenAPI 3.1 is JSON-Schema-native and GPT
// builders dislike stray keywords. Outputs are deliberately NOT fabricated:
// the registry does not type outputs, so 200 declares a loose object. Shapes
// are static per process, so conversions are cached by tool name.

const jsonSchemaCache = new Map<string, Record<string, unknown>>();

function toolJsonSchema(name: string, shape: z.ZodRawShape): Record<string, unknown> {
  const cached = jsonSchemaCache.get(name);
  if (cached) return cached;
  const doc = z.toJSONSchema(z.object(shape), { io: "input" }) as Record<string, unknown>;
  delete doc.$schema;
  jsonSchemaCache.set(name, doc);
  return doc;
}

const JSON_OBJECT = { "application/json": { schema: { type: "object" } } };

const SHARED_ERRORS = {
  "400": { description: "Malformed JSON body or arguments failing the tool's input schema.", content: JSON_OBJECT },
  "429": { description: "Rate limited (shared /mcp buckets; retry_after_ms in the body).", content: JSON_OBJECT },
  "500": { description: "Unexpected handler failure (generic; no internals leaked).", content: JSON_OBJECT },
} as const;

const PROTECTED_ERRORS = {
  ...SHARED_ERRORS,
  "401": {
    description: "Authentication required (RFC 6750 + RFC 9728 challenge; also returned for a presented-but-invalid token).",
    content: JSON_OBJECT,
  },
} as const;

export function buildOpenApiDoc(issuer: string): Record<string, unknown> {
  const captured = captureBridgeTools({ seller: null });
  const paths: Record<string, unknown> = {};
  for (const name of OPENAPI_BRIDGE_TOOLS) {
    const tool = captured.get(name);
    if (!tool) continue; // drift test guarantees membership; skip defensively
    const isPublic = PUBLIC_BRIDGE_TOOLS.has(name);
    const description = [tool.description, CONTENT_PROVENANCE_NOTE].filter(Boolean).join("\n\n");
    const requestBody = tool.inputSchema
      ? {
          required:
            ((toolJsonSchema(name, tool.inputSchema).required as string[] | undefined) ?? []).length > 0,
          content: { "application/json": { schema: toolJsonSchema(name, tool.inputSchema) } },
        }
      : undefined;
    paths[`/openapi/mcp/${name}`] = {
      post: {
        operationId: name,
        summary: tool.annotations?.title ?? tool.title ?? name,
        description,
        tags: [isPublic ? "discovery" : "account"],
        security: isPublic ? [] : [{ thingery_bearer: [] }, { thingery_oauth: ["mcp"] }],
        ...(requestBody ? { requestBody } : {}),
        responses: {
          "200": {
            description:
              "Tool result payload (the JSON an MCP client receives on /mcp); in-band tool errors return 200 with an {error, code} body so the model can read them.",
            content: JSON_OBJECT,
          },
          ...(isPublic ? SHARED_ERRORS : PROTECTED_ERRORS),
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Thingery MCP bridge",
      version: VERSION,
      license: { name: "Apache-2.0", identifier: "Apache-2.0" },
      description:
        "Thingery is the open item database and MCP server for AI agents to list, find, and trade second-hand goods. " +
        "This bridge exposes the read/browse tool subset as classic REST operations for ChatGPT GPT-builder Actions " +
        "(and any OpenAPI client), independent of the native MCP endpoint at /mcp. " +
        "Prices are integer cents; per-account reads need a Bearer thg_ API key or thgo_ OAuth token.",
    },
    externalDocs: { url: `${issuer}/connect.html`, description: "Connect guides for MCP hosts and agents" },
    servers: [{ url: issuer }],
    tags: [
      { name: "discovery", description: "Public catalog reads — no authentication required." },
      { name: "account", description: "Per-account reads — require a Bearer credential (401 challenge otherwise)." },
    ],
    paths,
    components: {
      securitySchemes: {
        // The path that works in the ChatGPT GPT builder TODAY: paste a thg_
        // API key (or a thgo_ OAuth token) as the action's API-key auth.
        thingery_bearer: {
          type: "http",
          scheme: "bearer",
          description:
            "Bearer credential: a Thingery API key (thg_…) created on thingery.dev/account, or an OAuth 2.1 access token (thgo_…).",
        },
        // Declared for OAuth-capable clients. The authorization server is
        // PKCE-S256 public-client-only with dynamic client registration
        // (/.well-known/oauth-authorization-server); ChatGPT's GPT-builder
        // OAuth flow cannot complete against it today (no DCR, no PKCE) —
        // use thingery_bearer there. Nothing to change here if that ever
        // changes on OpenAI's side.
        thingery_oauth: {
          type: "oauth2",
          description:
            "OAuth 2.1 authorization code + PKCE (S256). Dynamic client registration at /oauth/register. Public clients only — no client secrets.",
          flows: {
            authorizationCode: {
              authorizationUrl: `${issuer}/oauth/authorize`,
              tokenUrl: `${issuer}/oauth/token`,
              scopes: { mcp: "Full MCP tool access" },
            },
          },
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Dispatch. State machine (spec THI-4233 §4.1), every transition named:
//   404 unknown tool → 429 limiter → 401 invalid token / anonymous-protected
//   → 413 oversize → 400 bad JSON / invalid arguments → 200 payload
//   (in-band tool errors stay 200 with their {error, code} body so the model
//   can read them; auth-class failures are already handled above).

export interface OpenApiBridgeLimiters {
  authedLimiter: RateLimiter;
  anonLimiter: RateLimiter;
}

function bearerChallenge(res: Response, issuer: string, invalidToken: boolean): void {
  const meta = `resource_metadata="${issuer}/.well-known/oauth-protected-resource"`;
  res
    .status(401)
    .set("WWW-Authenticate", invalidToken ? `Bearer error="invalid_token", ${meta}` : `Bearer ${meta}`)
    .json({ error: invalidToken ? "invalid_token" : "authentication required" });
}

async function readJsonBody(
  req: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413 }> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > OPENAPI_BRIDGE_MAX_BODY_BYTES) return { ok: false, status: 413 };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > OPENAPI_BRIDGE_MAX_BODY_BYTES) return { ok: false, status: 413 };
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw === "") return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400 };
  }
}

/** Unwraps the MCP CallToolResult envelope into the plain JSON payload the
 *  caller would have parsed out of content[0].text on /mcp. */
function unwrapToolResult(result: CallToolResult): { body: unknown } {
  const first = result.content?.[0];
  const text = first && first.type === "text" ? first.text : "";
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Defensive: handlers always emit JSON text content; pass the raw string
    // through rather than fabricating a shape.
  }
  return { body };
}

export function openapiBridgeRoutes(limiters: OpenApiBridgeLimiters): Router {
  const router = express.Router();

  router.get("/mcp.json", (req, res) => {
    // Generated per request from the live registry: self-hosters get their
    // own origin in servers[]/securitySchemes, prod can never drift from
    // src/tools.ts. Cache briefly at the edge; invalidation is unnecessary —
    // the next fetch after a deploy regenerates.
    res.set("Cache-Control", "public, max-age=300");
    res.json(buildOpenApiDoc(issuerFromRequest(req)));
  });

  router.post("/mcp/:tool", async (req, res) => {
    try {
      // 1. Unknown tool → 404 with a fixed message: existence of a registered
      //    but non-allowlisted tool is never leaked.
      const toolName = req.params.tool;
      if (typeof toolName !== "string" || !OPENAPI_BRIDGE_TOOLS.has(toolName)) {
        res.status(404).json({ error: "Unknown tool" });
        return;
      }

      const auth = await authenticateRequest(req);

      // 2. Rate limits: same buckets and keying as /mcp (keyed by resolved
      //    seller, else per-IP), same security-event signal on exhaustion.
      const limiter = auth.seller ? limiters.authedLimiter : limiters.anonLimiter;
      const limitKey = auth.seller ? `key:${auth.seller.id}` : `ip:${req.ip ?? "unknown"}`;
      if (!limiter.allow(limitKey)) {
        logSecurityEvent({ type: "rate_limit", route: "/openapi" }, { sellerId: auth.seller?.id, ip: req.ip ?? "unknown" });
        res.status(429).json({ error: "rate limited", retry_after_ms: 60_000 });
        return;
      }

      // 3. A presented-but-invalid credential fails closed — never a silent
      //    anonymous downgrade (the host must learn its token is dead).
      if (auth.failure === "invalid_token") {
        bearerChallenge(res, issuerFromRequest(req), true);
        return;
      }

      // 4. Anonymous calls to per-account reads keep the /mcp onboarding
      //    path: a plain RFC 6750/9728 challenge instead of a tool error.
      if (!auth.seller && PROTECTED_TOOLS.has(toolName)) {
        bearerChallenge(res, issuerFromRequest(req), false);
        return;
      }

      // 5. Body: parsed here (tight cap), independent of the global parsers.
      const body = await readJsonBody(req);
      if (!body.ok) {
        res
          .status(body.status)
          .json(
            body.status === 413
              ? { error: "payload too large", limit_bytes: OPENAPI_BRIDGE_MAX_BODY_BYTES }
              : { error: "invalid_json" },
          );
        return;
      }
      if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
        res.status(400).json({ error: "request body must be a JSON object of tool arguments" });
        return;
      }

      // 6. Capture the requested tool with this request's credential bound,
      //    validate the arguments against the registry's own zod schema, and
      //    dispatch through the SAME handler /mcp would run.
      const credential = auth.seller ? credentialKind(req.headers.authorization) : "none";
      const captured = captureBridgeTools({ seller: auth.seller, credential });
      const tool = captured.get(toolName);
      if (!tool) {
        // Allowlist says yes but the registry disagrees — fail closed loudly.
        res.status(404).json({ error: "Unknown tool" });
        return;
      }
      let result: CallToolResult;
      if (tool.inputSchema) {
        const parsed = z.object(tool.inputSchema).safeParse(body.value);
        if (!parsed.success) {
          res.status(400).json({
            error: "arguments failed the tool's input schema",
            code: "invalid_arguments",
            issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
          });
          return;
        }
        result = await tool.handler(parsed.data);
      } else {
        result = await tool.handler({});
      }
      res.status(200).json(unwrapToolResult(result).body);
    } catch (e) {
      // Unexpected failure (DB outage, handler throw): generic JSON 500 —
      // never a silent downgrade, never internals leaked, never a crash.
      if (!res.headersSent) {
        res.status(500).json({ error: "internal" });
      } else {
        res.destroy();
      }
      console.error("openapi-bridge: dispatch failed:", e);
    }
  });

  // Only POST dispatches tools on the bridge.
  router.get("/mcp/:tool", (_req, res) => {
    res.status(405).json({ error: "Method not allowed. Use POST with a JSON tool-arguments object." });
  });

  return router;
}
