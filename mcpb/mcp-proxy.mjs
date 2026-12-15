#!/usr/bin/env node
// Thingery MCP stdio proxy (THI-4229) — the server behind the Claude Desktop
// .mcpb bundle. Zero-dependency bridge: speaks MCP over stdio locally and
// forwards every JSON-RPC message to a Thingery server over Streamable HTTP
// (the hosted instance by default, a self-hosted one via THINGERY_URL).
//
// Why a proxy instead of the npm package's stdio mode: that mode runs the full
// express+Postgres stack (self-hosting). Desktop users want the hosted
// marketplace — public reads stay anonymous on the remote, and seller tools
// unlock with an optional API key (THINGERY_API_KEY, stored in the OS keychain
// when entered through the extension settings). Nothing is bundled and no
// OAuth client runs locally; the remote server's auth policy (src/mcp-gate.ts)
// stays the single source of truth.
//
// Wire behavior (matches the MCP Streamable HTTP transport):
//   - newline-delimited JSON-RPC in on stdin, newline-delimited JSON-RPC out
//     on stdout (exactly what @modelcontextprotocol/sdk StdioServerTransport
//     speaks); diagnostics go to stderr only.
//   - each message POSTs to <remote>; the `initialize` response's
//     `mcp-session-id` header is captured and echoed on later requests, and
//     the negotiated version is sent as `mcp-protocol-version`.
//   - responses may be application/json or text/event-stream; SSE payloads
//     are forwarded line by line. `notifications/*` expect 202 and forward
//     nothing.
//   - transport-level failures become JSON-RPC error responses keyed by the
//     original request id, so the client surfaces them instead of hanging.
//   - the downstream GET event stream (server-initiated messages) is not
//     opened: the hosted server pushes nothing that today's desktop flows
//     need; noted in docs-site/connect.mdx.

const DEFAULT_REMOTE = "https://thingery.dev/mcp";
const SECRET_PATTERNS = [/^\$\{user_config\./]; // unfilled manifest placeholders (see below)

/** user_config placeholders that Claude Desktop could not fill arrive as the
 * literal `${user_config.NAME}` — treat those (and blank strings) as unset. */
function envValue(name) {
  const raw = process.env[name];
  if (!raw || SECRET_PATTERNS.some((p) => p.test(raw))) return undefined;
  return raw.trim();
}

const remoteUrl = envValue("THINGERY_URL") || DEFAULT_REMOTE;
const apiKey = envValue("THINGERY_API_KEY");

if (apiKey && !/^thg_[A-Za-z0-9]+$/.test(apiKey)) {
  console.error("thingery-mcp-proxy: THINGERY_API_KEY looks malformed (expected thg_…); sending it anyway.");
}

let sessionId; // Mcp-Session-Id from the remote, once initialize completes
let protocolVersion; // negotiated version from the initialize result

function log(...parts) {
  console.error("thingery-mcp-proxy:", ...parts);
}

function writeMessage(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

/** JSON-RPC error response for a request we could not complete upstream. */
function errorFor(id, message, data) {
  return { jsonrpc: "2.0", id, error: { code: -32000, message, ...(data ? { data } : {}) } };
}

/** Extracts one JSON-RPC message from a parsed SSE `data:` payload. */
function forwardSseData(text, origin) {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "[DONE]") continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      log(`${origin}: non-JSON SSE payload ignored`);
      continue;
    }
    writeMessage(parsed);
  }
}

function headersFor(outgoing) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

/** Handles one upstream HTTP response: forwards JSON-RPC payloads to stdout,
 * captures the session id, and resolves once the body is fully consumed. */
async function handleResponse(response, requestMessage) {
  const contentType = String(response.headers.get("content-type") ?? "");
  if (response.headers.get("mcp-session-id")) {
    sessionId = response.headers.get("mcp-session-id");
  }

  if (response.status === 202) {
    await response.text().catch(() => "");
    return;
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    if (requestMessage && typeof requestMessage.id !== "undefined") {
      writeMessage(errorFor(requestMessage.id, `Thingery server returned HTTP ${response.status}`, bodyText.slice(0, 500)));
    } else {
      log(`upstream HTTP ${response.status} for a notification`);
    }
    return;
  }

  if (contentType.includes("text/event-stream")) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const rawEvent = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const data = rawEvent
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("\n");
        if (data) forwardSseData(data, "sse");
      }
    }
    return;
  }

  const bodyText = await response.text();
  if (!bodyText.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    log("upstream sent non-JSON body with JSON content-type");
    return;
  }
  if (Array.isArray(parsed)) parsed.forEach(writeMessage);
  else writeMessage(parsed);
}

async function postMessage(message) {
  let response;
  try {
    response = await fetch(remoteUrl, {
      method: "POST",
      headers: headersFor(message),
      body: JSON.stringify(message),
    });
  } catch (cause) {
    if (typeof message.id !== "undefined") {
      writeMessage(errorFor(message.id, `Cannot reach ${remoteUrl}: ${String(cause)}`));
    } else {
      log(`network failure for a notification: ${String(cause)}`);
    }
    return;
  }

  try {
    await handleResponse(response, message);
  } catch (cause) {
    log(`failed reading upstream response: ${String(cause)}`);
    if (typeof message.id !== "undefined") {
      writeMessage(errorFor(message.id, `Failed reading Thingery response: ${String(cause)}`));
    }
  }

  // The negotiated version is sent by the client in the initialize request
  // (captured on the stdin side); the SDK server accepts that value on the
  // `mcp-protocol-version` header of subsequent requests.
}

/** Best-effort session teardown on shutdown (Streamable HTTP DELETE). */
async function terminateSession() {
  if (!sessionId) return;
  try {
    await fetch(remoteUrl, { method: "DELETE", headers: headersFor({}) });
  } catch {
    /* shutdown path — ignore */
  }
}

let shutdownStarted = false;
async function shutdown() {
  if (shutdownStarted) return;
  shutdownStarted = true;
  await terminateSession();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

// --- stdin: newline-delimited JSON-RPC -------------------------------------

let lineBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  lineBuffer += chunk;
  let newline;
  while ((newline = lineBuffer.indexOf("\n")) !== -1) {
    const line = lineBuffer.slice(0, newline).trim();
    lineBuffer = lineBuffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log("unparseable stdin line dropped");
      continue;
    }
    if (message && typeof message === "object" && message.method === "initialize") {
      sessionId = undefined; // client re-initializing → fresh upstream session
      protocolVersion = typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : undefined;
    }
    void postMessage(message);
  }
});

process.stdin.on("end", () => void shutdown());
process.stdin.on("error", (cause) => {
  log(`stdin error: ${String(cause)}`);
  process.exitCode = 1;
});

log(`forwarding stdio MCP to ${remoteUrl}${apiKey ? " (API key set)" : " (anonymous reads)"}`);
