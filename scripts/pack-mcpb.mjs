#!/usr/bin/env node
// Packs the Claude Desktop extension bundle (.mcpb) for Thingery (THI-4229).
//
//   npm run build:mcpb
//
// Stages exactly three files (manifest.json from scripts/gen-mcpb-manifest.ts,
// the stdio proxy, the product icon — nothing else ships) and runs the
// official MCPB CLI (`@anthropic-ai/mcpb` devDependency): validate, then pack
// to build/mcpb/thingery-<version>.mcpb. CI additionally unpacks the artifact
// and secret-greps it (ci.yml, mcpb job).

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCPB_DIR = path.join(ROOT, "mcpb");
const OUT_DIR = path.join(ROOT, "build", "mcpb");

const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const version = pkg.version;
const outputFile = path.join(OUT_DIR, `thingery-${version}.mcpb`);

const stage = mkdtempSync(path.join(tmpdir(), "thingery-mcpb-"));
try {
  copyFileSync(path.join(MCPB_DIR, "manifest.json"), path.join(stage, "manifest.json"));
  copyFileSync(path.join(MCPB_DIR, "mcp-proxy.mjs"), path.join(stage, "mcp-proxy.mjs"));
  copyFileSync(path.join(ROOT, "public", "assets", "marketplace-logo-400.png"), path.join(stage, "icon.png"));

  const mcpb = (args) => execFileSync("npx", ["--no-install", "mcpb", ...args], { cwd: ROOT, stdio: "inherit" });

  mcpb(["validate", path.join(stage, "manifest.json")]);
  mkdirSync(OUT_DIR, { recursive: true });
  rmSync(outputFile, { force: true });
  mcpb(["pack", stage, outputFile]);
  console.log(`\nBundle ready: ${path.relative(ROOT, outputFile)}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
