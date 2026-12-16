// Generates mcpb/manifest.json — the manifest for the Claude Desktop
// extension bundle (.mcpb, THI-4229) — from the live tool registry in
// src/tools.ts, so the bundle metadata cannot drift from the server.
// Mirrors the approach of scripts/gen-tool-docs.ts (stub registrar over
// registerTools; a committed-output test fails when the file goes stale).
//
//   npm run gen:mcpb-manifest            regenerate mcpb/manifest.json
//   npm run gen:mcpb-manifest -- --check fail if the committed file is stale
//
// Tool flag modes: like the docs pages, the manifest reflects the DEFAULT
// flag environment (SELLER_MANUAL_PAYOUTS / PAYPAL_DIRECT_ENABLED off). The
// manifest tools list is descriptive metadata for extension directories —
// the remote server always serves its real, flag-selected surface.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerTools } from "../src/tools.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

type CollectedTool = { name: string; description: string };

/** Runs the full-profile registration against a stub registrar and returns
 * the tools the server registers, in registration order. */
export function collectMcpbTools(): CollectedTool[] {
  const tools: CollectedTool[] = [];
  registerTools(
    {
      registerTool(name: string, config: { description?: string }) {
        tools.push({ name, description: config.description ?? "" });
      },
    },
    { seller: null },
  );
  return tools;
}

export function buildMcpbManifest(): Record<string, unknown> {
  const pkg = JSON.parse(readFileSync(`${ROOT}/package.json`, "utf8")) as { version: string };
  return {
    manifest_version: "0.3",
    name: "thingery",
    display_name: "Thingery — second-hand item database",
    version: pkg.version,
    description: "Search, list and trade second-hand goods on thingery.dev from Claude Desktop",
    long_description:
      "Thingery is the open item database and MCP server for AI agents to list, find, and trade second-hand goods. " +
      "This extension runs a small local proxy that connects Claude Desktop to the hosted marketplace at " +
      "thingery.dev: search and browse listings anonymously, and unlock listing, ordering and seller tools by " +
      "adding your free Thingery API key in the extension settings. Self-hosters can point it at their own " +
      "instance with the server URL setting.",
    author: { name: "Thingery" },
    homepage: "https://thingery.dev",
    documentation: "https://docs.thingery.dev/connect",
    repository: { type: "git", url: "https://github.com/thingery/thingery" },
    license: "Apache-2.0",
    icon: "icon.png",
    keywords: ["mcp", "second-hand", "marketplace", "shopping", "classifieds", "thingery"],
    user_config: {
      THINGERY_URL: {
        type: "string",
        title: "Thingery server URL",
        description:
          "MCP endpoint to connect to. Keep the default for the hosted marketplace; self-hosters can point this at their own instance (…/mcp).",
        required: false,
        default: "https://thingery.dev/mcp",
      },
      THINGERY_API_KEY: {
        type: "string",
        title: "Thingery API key (optional)",
        description:
          "thg_… key from thingery.dev. Needed for listing, ordering and seller tools; leave empty for anonymous search and browsing.",
        required: false,
        sensitive: true,
      },
    },
    server: {
      type: "node",
      entry_point: "mcp-proxy.mjs",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/mcp-proxy.mjs"],
        env: {
          THINGERY_URL: "${user_config.THINGERY_URL}",
          THINGERY_API_KEY: "${user_config.THINGERY_API_KEY}",
        },
      },
    },
    compatibility: {
      platforms: ["darwin", "win32", "linux"],
      runtimes: { node: ">=20.0.0" },
    },
    tools: collectMcpbTools().map(({ name, description }) => ({ name, description })),
    tools_generated: true,
  };
}

function main(): void {
  const manifest = JSON.stringify(buildMcpbManifest(), null, 2) + "\n";
  const target = `${ROOT}/mcpb/manifest.json`;
  if (process.argv.includes("--check")) {
    const committed = readFileSync(target, "utf8");
    if (committed !== manifest) {
      console.error("mcpb/manifest.json is stale — run `npm run gen:mcpb-manifest` and commit the result.");
      process.exit(1);
    }
    console.log("mcpb/manifest.json is up to date.");
    return;
  }
  writeFileSync(target, manifest);
  console.log(`wrote mcpb/manifest.json (${collectMcpbTools().length} tools)`);
}

if (process.argv[1] && process.argv[1].endsWith("gen-mcpb-manifest.ts")) main();
