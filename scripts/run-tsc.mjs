#!/usr/bin/env node
// Runs the repo's tsc under a hard resident-memory cap.
//
// TypeScript 7 is a native binary, so Node heap flags (--max-old-space-size)
// do not limit it. On 2026-12-27 a single tsc program reached 11.8 GiB RSS on
// our 16 GiB dev host and took the machine down. This wrapper caps the
// compiler's RSS: a watchdog worker polls /proc for the compiler child and
// SIGKILLs it when it exceeds the cap, reporting the breach with a remedy
// message instead of letting the host thrash.
//
// Ported (adapted, MIT) from paperclipai/paperclip scripts/run-tsc.mjs
// (paperclipai/paperclip#27440), where the same guard was validated against
// the same TypeScript 7 native compiler.
//
// Cap resolution: --max-rss-bytes flag, then THINGERY_TSC_MAX_RSS_BYTES env,
// then the 4 GiB default. Bad env values fall back to the default — the guard
// can never be disabled by accident. Off Linux (no /proc) the wrapper runs
// tsc normally and warns that the cap is not enforced.
//
// Usage: node scripts/run-tsc.mjs [--max-rss-bytes <n>] [tsc arguments]

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_RSS_VARIABLE = "THINGERY_TSC_MAX_RSS_BYTES";
export const WATCHDOG_TOKEN_VARIABLE = "THINGERY_TSC_WATCHDOG_TOKEN";
export const WATCHDOG_DEBUG_VARIABLE = "THINGERY_TSC_WATCHDOG_DEBUG";
export const DEFAULT_MAX_RSS_BYTES = 4 * 1024 ** 3;

const TRIPPED_SLOT = 0;
const PEAK_KB_SLOT = 1;
const FAILED_SLOT = 2;

export function parseMaxRssFlag(args) {
  const tscArgs = [];
  let bytes;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--max-rss-bytes") {
      bytes = Number(args[++i]);
    } else if (arg.startsWith("--max-rss-bytes=")) {
      bytes = Number(arg.slice("--max-rss-bytes=".length));
    } else {
      tscArgs.push(arg);
    }
  }
  return { tscArgs, bytes };
}

export function isValidMaxRssBytes(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0;
}

export function resolveMaxRssBytes(env = process.env, flagBytes) {
  const raw = env[MAX_RSS_VARIABLE];
  if (raw !== undefined && raw !== "" && isValidMaxRssBytes(raw)) return Number(raw);
  if (isValidMaxRssBytes(flagBytes)) return flagBytes;
  return DEFAULT_MAX_RSS_BYTES;
}

const WATCHDOG_SOURCE = `
"use strict";
const { readdirSync, readFileSync, writeSync } = require("node:fs");
const { workerData } = require("node:worker_threads");
const { parentPid, capBytes, pollMs, token, shared, debug } = workerData;
const view = new Int32Array(shared);
const capKb = Math.ceil(capBytes / 1024);
let peakKb = 0;
let polls = 0;
function trace(line) {
  if (!debug) return;
  try {
    // Direct fd 2 write: worker process.stderr queues through the main thread,
    // which sits blocked in spawnSync, and queued lines are dropped on terminate.
    writeSync(2, "run-tsc[watchdog] " + line + "\\n");
  } catch {}
}
function readOr(path) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "unreadable";
  }
}
try {
  trace(
    "start parent=" + parentPid + " capKb=" + capKb + " pollMs=" + pollMs +
      " os=" + readOr("/proc/sys/kernel/osrelease") +
      " yama=" + readOr("/proc/sys/kernel/yama/ptrace_scope") +
      " uid=" + (readOr("/proc/self/status").match(/^Uid:\\s+(\\S+)/m) || ["", "?"])[1]
  );

function directChildren() {
  let entries;
  try {
    entries = readdirSync("/proc");
  } catch {
    Atomics.store(view, ${FAILED_SLOT}, 1);
    return null;
  }
  const children = [];
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    let status;
    try {
      status = readFileSync("/proc/" + entry + "/status", "utf8");
    } catch {
      continue;
    }
    const ppid = status.match(/^PPid:\\s+(\\d+)/m);
    if (!ppid || Number(ppid[1]) !== parentPid) continue;
    // RSS alone undercounts when the kernel swaps compiler pages out (CI
    // runners and swap-enabled hosts); swapped pages still belong to the
    // compiler, so charge VmSwap into the same budget as VmRSS.
    const rss = status.match(/^VmRSS:\\s+(\\d+)/m);
    const swap = status.match(/^VmSwap:\\s+(\\d+)/m);
    children.push({
      pid: Number(entry),
      rssKb: (rss ? Number(rss[1]) : 0) + (swap ? Number(swap[1]) : 0),
      swapKb: swap ? Number(swap[1]) : 0,
    });
  }
  return children;
}

function isCompiler(child) {
  let environ;
  try {
    environ = readFileSync("/proc/" + child.pid + "/environ").toString("utf8");
  } catch {
    return null;
  }
  return environ.split("\\u0000").includes("${WATCHDOG_TOKEN_VARIABLE}=" + token);
}

function compilerChildren(children) {
  const matched = children.filter((child) => isCompiler(child));
  if (matched.length > 0) return matched;
  return children.length === 1 && isCompiler(children[0]) === null ? children : [];
}

function poll() {
  polls += 1;
  const children = directChildren();
  if (children === null) {
    trace("readdir /proc failed at poll " + polls);
    return;
  }
  const mine = compilerChildren(children);
  const rssKb = mine.reduce((sum, child) => sum + child.rssKb, 0);
  if (rssKb > peakKb) peakKb = rssKb;
  if (debug && polls % 8 === 1) {
    const detail = children
      .map(function (child) {
        let envState;
        let allocInfo = "";
        try {
          const environ = readFileSync("/proc/" + child.pid + "/environ").toString("utf8");
          const parts = environ.split("\\u0000");
          envState = parts.includes("${WATCHDOG_TOKEN_VARIABLE}=" + token) ? 1 : 0;
          for (const part of parts) {
            if (part.indexOf("FAKE_TSC_ALLOC_BYTES=") === 0) allocInfo = ":alloc=" + part.slice(21);
          }
        } catch {
          envState = -1;
        }
        return child.pid + ":" + child.rssKb + "kb:s" + child.swapKb + "kb:e" + envState + allocInfo;
      })
      .join(",");
    trace(
      "poll " + polls + " children=" + children.length + " [" + detail + "]" +
        " mine=" + mine.length + " peakKb=" + peakKb
    );
  }
  if (rssKb > capKb && mine.length > 0) {
    trace("TRIP peakKb=" + peakKb + " capKb=" + capKb);
    Atomics.store(view, ${PEAK_KB_SLOT}, peakKb);
    Atomics.store(view, ${TRIPPED_SLOT}, 1);
    for (const child of mine) {
      try {
        process.kill(child.pid, "SIGKILL");
        trace("killed pid=" + child.pid);
      } catch (killError) {
        trace("kill failed pid=" + child.pid + " code=" + (killError && killError.code));
      }
    }
    return;
  }
  setTimeout(poll, pollMs);
}

poll();
} catch (error) {
  Atomics.store(view, ${FAILED_SLOT}, 1);
  trace("fatal " + ((error && error.stack) || String(error)));
}
`;

const DISABLED_WATCHDOG = {
  stop() {},
  failed: () => false,
  tripped: () => false,
  peakBytes: () => 0,
};

function startMemoryWatchdog({ capBytes, token, debug }) {
  if (process.platform !== "linux") return DISABLED_WATCHDOG;
  const shared = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT);
  let worker;
  try {
    worker = new Worker(WATCHDOG_SOURCE, {
      eval: true,
      workerData: { parentPid: process.pid, capBytes, pollMs: 250, token, shared, debug },
    });
  } catch (error) {
    process.stderr.write(`run-tsc: memory cap not enforced (watchdog failed to start: ${error.message})\n`);
    return DISABLED_WATCHDOG;
  }
  worker.on("error", (error) => {
    process.stderr.write(
      `run-tsc: memory cap not enforced (watchdog stopped: ${error.message})\n` +
        (debug ? `run-tsc[watchdog] error stack ${error.stack ?? ""}\n` : ""),
    );
  });
  worker.on("exit", (exitCode) => {
    if (debug) process.stderr.write(`run-tsc[watchdog] worker exit code ${exitCode}\n`);
  });
  return {
    stop() {
      void worker.terminate();
    },
    failed: () => Atomics.load(new Int32Array(shared), FAILED_SLOT) === 1,
    tripped: () => Atomics.load(new Int32Array(shared), TRIPPED_SLOT) === 1,
    peakBytes: () => Atomics.load(new Int32Array(shared), PEAK_KB_SLOT) * 1024,
  };
}

function reportMemoryCapKill({ capBytes, peakBytes, cwd, args }) {
  const gib = (bytes) => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  process.stderr.write(
    `run-tsc: tsc memory cap exceeded: killed with SIGKILL after ${gib(peakBytes)} observed RSS+swap (cap ${gib(capBytes)}; ` +
      `tsc ${args.join(" ")}; cwd ${cwd}).\n` +
      `Narrow the program scope (tsconfig include/exclude), or set ` +
      `${MAX_RSS_VARIABLE} higher only if this program legitimately needs more memory.\n`,
  );
}

export function runTsc(args, { cwd = process.cwd(), env = process.env, maxRssBytes } = {}) {
  const { tscArgs, bytes } = parseMaxRssFlag(args);
  const tsc = path.join(cwd, "node_modules", "typescript", "bin", "tsc");
  const capBytes = resolveMaxRssBytes(env, bytes ?? maxRssBytes);
  const token = randomUUID();
  const debug = env[WATCHDOG_DEBUG_VARIABLE] === "1";
  const childEnv = { ...env, [WATCHDOG_TOKEN_VARIABLE]: token };
  const watchdog = startMemoryWatchdog({ capBytes, token, debug });
  const result = spawnSync(process.execPath, [tsc, ...tscArgs], {
    cwd,
    env: childEnv,
    stdio: "inherit",
  });
  watchdog.stop();
  if (watchdog.failed()) {
    process.stderr.write("run-tsc: memory cap not enforced (watchdog stopped unexpectedly)\n");
  }
  if (debug) {
    process.stderr.write(
      `run-tsc[watchdog] final tripped=${watchdog.tripped()} failed=${watchdog.failed()} ` +
        `peakBytes=${watchdog.peakBytes()} tscStatus=${result.status} tscSignal=${result.signal}\n`,
    );
  }
  if (watchdog.tripped()) {
    reportMemoryCapKill({ capBytes, peakBytes: watchdog.peakBytes(), cwd, args });
    return { status: 1, signal: "SIGKILL" };
  }
  if (result.error) throw result.error;
  return { status: result.status ?? 1, signal: result.signal };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runTsc(process.argv.slice(2)).status;
}