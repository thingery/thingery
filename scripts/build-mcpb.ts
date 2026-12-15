// Builds the Claude Desktop MCPB bundle (THI-4229): stages the extension
// directory declared in mcpb/, installs the freshly packed `thingery` package
// into it, smoke-tests the stdio MCP handshake, validates the manifest,
// scans for secrets and packs `thingery-<version>.mcpb`.
//
//   npm run build:mcpb        # artifact: mcpb/build/thingery-<version>.mcpb
//
// No database required: the smoke test only exercises initialize +
// tools/list, which are pure registry reads.
//
// Steps:
// 1. `npm run build` + `npm pack` the repo → thingery-<version>.tgz
//    (the same tarball npm publishes — same files whitelist, same version).
// 2. Stage mcpb/build/extension/: manifest.json, mcp.js, icons/, a package.json
//    pinning the tarball, then `npm install --omit=dev` (all pure JS — one
//    bundle serves darwin/win32/linux).
// 3. Smoke: spawn `node mcp.js` and drive a real MCP handshake over stdio
//    (initialize → initialized → tools/list); expect the registry's tools.
// 4. `mcpb validate` on the manifest, `scripts/check-mcpb-secrets.mjs` on the
//    staged tree (it is exactly what gets packed), then `mcpb pack`.

import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const buildDir = path.join(root, "mcpb", "build");
const stageDir = path.join(buildDir, "extension");

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", cwd: root, ...opts });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status})`);
  }
}

const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const tgz = path.join(buildDir, `thingery-${version}.tgz`);
const artifact = path.join(buildDir, `thingery-${version}.mcpb`);

console.log(`[mcpb] version ${version}`);
rmSync(buildDir, { recursive: true, force: true });
mkdirSync(buildDir, { recursive: true });

// 1. Build + pack the repo (typecheck+build mirror npm publish's prepublishOnly;
//    tests are expected to have run in CI, not here).
console.log("[mcpb] npm run build");
run("npm", ["run", "build"]);
console.log("[mcpb] npm pack");
run("npm", ["pack", "--pack-destination", buildDir]);
if (!existsSync(tgz)) throw new Error(`expected tarball missing: ${tgz}`);

// 2. Stage the extension directory.
console.log("[mcpb] staging extension");
mkdirSync(stageDir, { recursive: true });
cpSync(path.join(root, "mcpb", "manifest.json"), path.join(stageDir, "manifest.json"));
cpSync(path.join(root, "mcpb", "mcp.js"), path.join(stageDir, "mcp.js"));
cpSync(path.join(root, "mcpb", "icons"), path.join(stageDir, "icons"), { recursive: true });
writeFileSync(
  path.join(stageDir, "package.json"),
  JSON.stringify(
    {
      name: "thingery-mcpb",
      version,
      private: true,
      type: "module",
      dependencies: { thingery: `file:${tgz}` },
    },
    null,
    2,
  ) + "\n",
);
run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: stageDir });

// 3. Smoke test: real MCP handshake over stdio against the staged bundle.
console.log("[mcpb] stdio smoke test");
await smoke(stageDir);

// 4. Validate + secret scan + pack.
const mcpb = path.join(root, "node_modules", ".bin", "mcpb");
console.log("[mcpb] mcpb validate");
run(mcpb, ["validate", path.join(stageDir, "manifest.json")]);
console.log("[mcpb] secret scan");
run("node", [path.join(root, "scripts", "check-mcpb-secrets.mjs"), stageDir]);
console.log("[mcpb] mcpb pack");
run(mcpb, ["pack", stageDir, artifact]);

console.log(`[mcpb] done: ${artifact}`);
if (process.platform === "linux" && existsSync("/usr/bin/unzip")) {
  // Approximate size reporting for the release notes (best effort).
  const { status } = spawnSync("/usr/bin/unzip", ["-l", artifact], { stdio: "ignore" });
  if (status === 0) console.log(`[mcpb] bundle: ${(statSync(artifact).size / 1048576).toFixed(1)} MB`);
}

async function smoke(dir) {
  const expectedTools = new Set(
    JSON.parse(readFileSync(path.join(root, "mcpb", "manifest.json"), "utf8")).tools.map((t) => t.name),
  );
  if (expectedTools.size === 0) throw new Error("manifest tools array empty — run npm run gen:mcpb-tools");

  const child = spawn(process.execPath, ["mcp.js"], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      // Unreachable DB on purpose: tools/list must not need one, and the
      // connection failure must not crash the server before the handshake.
      DATABASE_URL: "postgres://thingery:thingery@127.0.0.1:9/none",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));

  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 60_000);

  try {
    const replies = [];
    let buf = "";
    const toolsReply = await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => {
        buf += d;
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined) replies.push(msg);
            const toolsMsg = replies.find((m) => m.id === 3);
            if (toolsMsg) resolve(toolsMsg);
          } catch {
            /* non-JSON line — ignore */
          }
        }
      });
      child.on("exit", (code) =>
        reject(new Error(timedOut ? `smoke test timed out. stderr:\n${stderr}` : `server exited early (code ${code}). stderr:\n${stderr}`)),
      );

      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcpb-smoke", version: "0.0.0" } } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    });

    const names = toolsReply.result.tools.map((t) => t.name);
    if (!names.includes("search_items")) {
      throw new Error(`search_items missing from smoke tools/list (${names.length} tools)`);
    }
    const missing = [...expectedTools].filter((t) => !names.includes(t));
    if (missing.length > 0) {
      throw new Error(`smoke tools/list missing manifest tools: ${missing.join(", ")}`);
    }
    console.log(`[mcpb] smoke ok: ${names.length} tools, search_items present`);
  } finally {
    clearTimeout(timeout);
    child.kill("SIGTERM");
  }
}
