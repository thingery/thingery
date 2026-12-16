// Regression tests for the .mcpb bundle secret-scan gate (THI-4309): the
// scanner must fail closed. A credential-shaped string inside a *binary*
// bundle member (the packed icon is a PNG) must trip the scan even though
// `grep -I` historically skipped binary files, a grep/unpack error must count
// as dirty rather than clean, and a clean bundle must still pass. The fixture
// is a real zip so the script's unzip path is exercised. Pure shell test —
// no DB needed.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const SCRIPT = "scripts/check-mcpb-secrets.sh";
// Assembled at runtime: the committed source must carry no credential-shaped
// literal — the repo gitleaks rule (thg_ + ≥20 chars) scans all refs, and a
// matching literal here would fail the Secret scan job for every open PR
// (same mechanism as the fixture allowlist history in .gitleaks.toml). The
// bundle scanner under test still sees the full pattern in the packed bytes.
const SECRET = ["thg_", "regt", "est0123456789abcdef"].join("");
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "mcpb-scan-test-"));
  dirs.push(dir);
  return dir;
}

/** Stages files and packs them into a zip, mimicking the .mcpb artifact layout. */
function packBundle(files: Record<string, Buffer>): string {
  const dir = makeTmp();
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  const bundle = `${dir}.mcpb`;
  spawnSync("zip", ["-q", "-r", join(bundle, ""), "."], { cwd: dir });
  return bundle;
}

function runScan(bundle: string) {
  return spawnSync("bash", [SCRIPT, bundle], { encoding: "utf8" });
}

/** PNG-shaped binary bytes with NULs, so grep classifies the member as binary. */
function binaryFixtureWith(secret: string): Buffer {
  const chunks = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  for (let i = 0; i < 64; i++) chunks.push(Buffer.alloc(64, 0x00));
  chunks.push(Buffer.from(`\x00\x01\x02${secret}\x03\x04\x05`));
  for (let i = 0; i < 32; i++) chunks.push(Buffer.alloc(128, 0xff));
  return Buffer.concat(chunks);
}

const textProxy = 'const DEFAULT_REMOTE = "https://thingery.dev/mcp";\n';

describe("check-mcpb-secrets.sh (fail closed)", () => {
  it("fails when a credential-shaped string hides in a binary member (old grep -I skipped it)", () => {
    const bundle = packBundle({
      "icon.png": binaryFixtureWith(SECRET),
      "mcp-proxy.mjs": Buffer.from(textProxy, "utf8"),
    });
    const result = runScan(bundle);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("FAIL");
  });

  it("still fails on a credential-shaped string in a text member", () => {
    const bundle = packBundle({
      "icon.png": binaryFixtureWith("no secret here, just bytes"),
      "mcp-proxy.mjs": Buffer.from(`const key = "${SECRET}";\n`, "utf8"),
    });
    const result = runScan(bundle);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("FAIL");
  });

  it("passes a clean bundle containing binary members", () => {
    const bundle = packBundle({
      "icon.png": binaryFixtureWith("clean bytes, no credential shapes"),
      "mcp-proxy.mjs": Buffer.from(textProxy, "utf8"),
    });
    const result = runScan(bundle);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("bundle contents clean");
  });

  it("treats an unpackable bundle as dirty, not clean", () => {
    const dir = makeTmp();
    const bundle = join(dir, "corrupt.mcpb");
    writeFileSync(bundle, Buffer.from("this is not a zip archive"));
    const result = runScan(bundle);
    expect(result.status).not.toBe(0);
  });

  it("rejects invocation without a bundle argument", () => {
    const result = spawnSync("bash", [SCRIPT], { encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage");
  });
});
