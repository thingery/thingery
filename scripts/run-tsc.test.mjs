import { describe, expect, test } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_MAX_RSS_BYTES,
  isValidMaxRssBytes,
  MAX_RSS_VARIABLE,
  parseMaxRssFlag,
  resolveMaxRssBytes,
  runTsc,
  WATCHDOG_DEBUG_VARIABLE,
} from "./run-tsc.mjs";

const MIB = 1024 ** 2;
const linuxOnly = process.platform === "linux";

function writeFakeTsc(root) {
  mkdirSync(path.join(root, "node_modules", "typescript", "bin"), {
    recursive: true,
  });
  writeFileSync(
    path.join(root, "node_modules", "typescript", "bin", "tsc"),
    [
      "#!/usr/bin/env node",
      "const bytes = Number(process.env.FAKE_TSC_ALLOC_BYTES || 0);",
      "let keep = null;",
      "if (bytes > 0) {",
      "  keep = Buffer.allocUnsafe(bytes);",
      "  keep.fill(1);",
      "  if (keep[0] !== 1) process.exit(2);",
      "}",
      "// Hold the allocation via the lifetime timer closure: once the -e body",
      "// ends, a block-scoped buffer is unreachable garbage and V8 frees it,",
      "// collapsing RSS before the watchdog can observe the breach.",
      "if (process.env.FAKE_TSC_EXIT_AFTER_MS) {",
      "  setTimeout(() => { if (keep && keep[0] !== 1) process.exit(3); process.exit(0); }, Number(process.env.FAKE_TSC_EXIT_AFTER_MS));",
      "} else if (process.env.FAKE_TSC_HANG === '1') {",
      "  setInterval(() => { if (keep && keep[0] !== 1) process.exit(3); }, 1000);",
      "}",
      "",
    ].join("\n"),
  );
}

function scratchDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), `${prefix}-${process.pid}-`));
}

function captureStderr(run) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    chunks.push(chunk.toString());
    return true;
  };
  try {
    return { result: run(), output: chunks.join("") };
  } finally {
    process.stderr.write = original;
  }
}

describe("parseMaxRssFlag", () => {
  test("strips the flag and keeps tsc arguments", () => {
    expect(parseMaxRssFlag(["-b"])).toEqual({ tscArgs: ["-b"], bytes: undefined });
    expect(parseMaxRssFlag(["--max-rss-bytes", "5", "-b"])).toEqual({
      tscArgs: ["-b"],
      bytes: 5,
    });
    expect(parseMaxRssFlag(["--max-rss-bytes=7", "-p", "tsconfig.json"])).toEqual({
      tscArgs: ["-p", "tsconfig.json"],
      bytes: 7,
    });
    expect(parseMaxRssFlag(["--max-rss-bytes"])).toEqual({ tscArgs: [], bytes: Number.NaN });
  });
});

describe("isValidMaxRssBytes", () => {
  test("accepts only positive integers", () => {
    expect(isValidMaxRssBytes("1")).toBe(true);
    expect(isValidMaxRssBytes(512 * MIB)).toBe(true);
    expect(isValidMaxRssBytes("")).toBe(false);
    expect(isValidMaxRssBytes("0")).toBe(false);
    expect(isValidMaxRssBytes("-5")).toBe(false);
    expect(isValidMaxRssBytes("1.5")).toBe(false);
    expect(isValidMaxRssBytes("big")).toBe(false);
    expect(isValidMaxRssBytes(undefined)).toBe(false);
  });
});

describe("resolveMaxRssBytes", () => {
  test("defaults to 4 GiB", () => {
    expect(resolveMaxRssBytes({})).toBe(DEFAULT_MAX_RSS_BYTES);
    expect(resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "" })).toBe(DEFAULT_MAX_RSS_BYTES);
  });

  test("honors a positive integer override", () => {
    expect(resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: `${512 * MIB}` })).toBe(512 * MIB);
  });

  test("falls back to the default on a bad override instead of disabling the guard", () => {
    expect(resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "0" })).toBe(DEFAULT_MAX_RSS_BYTES);
    expect(resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "-5" })).toBe(DEFAULT_MAX_RSS_BYTES);
    expect(resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "big" })).toBe(DEFAULT_MAX_RSS_BYTES);
    expect(resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "1.5" })).toBe(DEFAULT_MAX_RSS_BYTES);
  });

  test("prefers the environment over the flag and the flag over the default", () => {
    expect(resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: `${512 * MIB}` }, 256 * MIB)).toBe(512 * MIB);
    expect(resolveMaxRssBytes({}, 256 * MIB)).toBe(256 * MIB);
    expect(resolveMaxRssBytes({ [MAX_RSS_VARIABLE]: "bad" }, 256 * MIB)).toBe(256 * MIB);
    expect(resolveMaxRssBytes({}, Number.NaN)).toBe(DEFAULT_MAX_RSS_BYTES);
  });
});

test(
  "runTsc runs a compiler that stays under the cap to completion",
  { skip: linuxOnly ? false : "watchdog requires Linux /proc" },
  () => {
    const root = scratchDir("run-tsc-under-cap");
    try {
      writeFakeTsc(root);
      const env = {
        ...process.env,
        FAKE_TSC_ALLOC_BYTES: `${64 * MIB}`,
        [MAX_RSS_VARIABLE]: `${512 * MIB}`,
      };

      const { result, output } = captureStderr(() => runTsc([], { cwd: root, env }));

      expect(result.status).toBe(0);
      expect(result.signal).toBe(null);
      expect(output).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "runTsc kills a compiler that passes the cap and reports the breach",
  { skip: linuxOnly ? false : "watchdog requires Linux /proc" },
  () => {
    const root = scratchDir("run-tsc-over-cap");
    try {
      writeFakeTsc(root);
      const env = {
        ...process.env,
        FAKE_TSC_ALLOC_BYTES: `${384 * MIB}`,
        FAKE_TSC_EXIT_AFTER_MS: "15000",
        [MAX_RSS_VARIABLE]: `${128 * MIB}`,
        [WATCHDOG_DEBUG_VARIABLE]: "1",
      };

      const { result, output } = captureStderr(() => runTsc([], { cwd: root, env }));

      expect(result.status).toBe(1);
      expect(result.signal).toBe("SIGKILL");
      expect(output).toMatch(/memory cap exceeded/);
      expect(output).toContain(MAX_RSS_VARIABLE);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "runTsc honors a maxRssBytes option as an explicit cap",
  { skip: linuxOnly ? false : "watchdog requires Linux /proc" },
  () => {
    const root = scratchDir("run-tsc-option-cap");
    try {
      writeFakeTsc(root);
      const env = {
        ...process.env,
        FAKE_TSC_ALLOC_BYTES: `${384 * MIB}`,
        FAKE_TSC_EXIT_AFTER_MS: "15000",
        [WATCHDOG_DEBUG_VARIABLE]: "1",
      };
      delete env[MAX_RSS_VARIABLE];

      const { result, output } = captureStderr(() => runTsc([], { cwd: root, env, maxRssBytes: 128 * MIB }));

      expect(result.status).toBe(1);
      expect(result.signal).toBe("SIGKILL");
      expect(output).toMatch(/memory cap exceeded/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("runTsc reports a missing compiler as a nonzero status instead of throwing", () => {
  const root = scratchDir("run-tsc-missing-tsc");
  try {
    const { result } = captureStderr(() => runTsc([], { cwd: root, env: {} }));
    expect(result.status).toBe(1);
    expect(result.signal).toBe(null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});