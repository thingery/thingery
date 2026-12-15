#!/usr/bin/env node
// Thingery MCPB entry point (THI-4229). Claude Desktop spawns this file with
// the environment declared in manifest.json's mcp_config; user_config values
// are interpolated into it by the client.
//
// Two jobs, nothing more:
// 1. Drop any env var still carrying a literal "${user_config.X}" placeholder.
//    Optional fields (THINGERY_API_KEY) left empty by the user must not reach
//    the server as a truthy placeholder string — the server would try to
//    authenticate with it and log a spurious warning instead of staying
//    read-only.
// 2. Set TRANSPORT=stdio and hand off to the bundled thingery package, whose
//    entry point runs the local stdio MCP server (src/index.ts).
for (const key of Object.keys(process.env)) {
  const value = process.env[key];
  if (typeof value === "string" && value.includes("${user_config.")) {
    delete process.env[key];
  }
}
process.env.TRANSPORT = "stdio";
await import("thingery/dist/index.js");
