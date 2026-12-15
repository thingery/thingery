// Regenerates the `tools` array of mcpb/manifest.json from the live tool
// registry (src/tools.ts), so the Claude Desktop bundle manifest cannot drift
// from the server. tests/mcpb-manifest.test.ts fails when a tool changes
// without regenerating (npm run gen:mcpb-tools).
//
//   npm run gen:mcpb-tools
//
// Mirrors the docs:tools contract (scripts/gen-tool-docs.ts): the registry is
// collected at seller null (the unauthenticated surface a fresh install gets),
// descriptions are whitespace-normalized for the manifest, and the version
// stays hand-authored (the release chore bumps it, tests/mcpb-manifest.test.ts
// keeps it in lockstep with package.json).

import { readFileSync, writeFileSync } from "node:fs";
import { collectTools } from "./gen-tool-docs.js";

type Manifest = {
  version: string;
  tools: { name: string; description: string }[];
};

export function mcpbTools(): { name: string; description: string }[] {
  return [...collectTools().entries()].map(([name, cfg]) => ({
    name,
    description: cfg.description.replace(/\s+/g, " ").trim(),
  }));
}

const path = new URL("../mcpb/manifest.json", import.meta.url);
const manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
const tools = mcpbTools();
if (JSON.stringify(manifest.tools) === JSON.stringify(tools)) {
  console.log(`mcpb/manifest.json tools already in sync (${tools.length} tools).`);
} else {
  manifest.tools = tools;
  writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`mcpb/manifest.json regenerated (${tools.length} tools).`);
}
