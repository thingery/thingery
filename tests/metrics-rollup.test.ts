// End-to-end tests for scripts/metrics-rollup.sh (THI-723 PR-1).
//
// The rollup script turns one UTC day of `tool_call` / `tool_result` JSON
// lines (THI-371/THI-394 stdout emitters, optionally docker-prefixed) into
// the durable per-day rollup file the weekly activation funnel reads, so
// deploys that recreate the app container no longer blind the funnel.
//
// These tests drive the real script in --from-file replay mode (no docker,
// no drains) over fixture JSONL and pin the contract the spec fixes:
//   1. grouping: one line per (utc-day × type × tool × credential ×
//      sellerId-or-null), tool_result credential reported as null
//   2. dedupe by line equality across forms (compose-prefixed log line =
//      docker-timestamped drain line = bare line), so an event present in
//      two sources counts once
//   3. UTC day split: lines of neighboring days never leak across runs
//   4. page_view exclusion (keeps itemId out of the durable record)
//   5. first_ts/last_ts keep millisecond precision
//   6. coverage trailer: full only when sources span the whole UTC day,
//      partial otherwise; sources reflect what was actually read
//   7. re-run safety: regenerating a day atomically replaces the file and
//      leaves no temp files behind
//   8. arg validation fails loudly
//
// Pure shell+jq: no DB, no network. TZ is forced off-UTC in one test to pin
// UTC-explicit day handling.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../scripts/metrics-rollup.sh", import.meta.url));

const DAY = "2026-11-13";

let workDir = mkdtempSync(join(tmpdir(), "metrics-rollup-test-"));

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  workDir = mkdtempSync(join(tmpdir(), "metrics-rollup-test-"));
});

/** Run the script with THINGERY_METRICS_DIR pointed at the temp root. */
function run(args: string[], env: Record<string, string> = {}): string {
  return execFileSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, THINGERY_METRICS_DIR: join(workDir, "metrics"), ...env },
  });
}

function writeFixture(name: string, lines: string[]): string {
  const p = join(workDir, name);
  writeFileSync(p, lines.join("\n") + "\n");
  return p;
}

function readRollup(date: string): string[] {
  const raw = readFileSync(join(workDir, "metrics", "rollups", `tool-calls-${date}.jsonl`), "utf8");
  return raw.split("\n").filter((l) => l.length > 0);
}

type Bucket = Record<string, unknown>;

/** Parse a rollup file into data lines + the trailer (last line). */
function parseRollup(date: string): { buckets: Bucket[]; trailer: Bucket } {
  const lines = readRollup(date).map((l) => JSON.parse(l) as Bucket);
  expect(lines.length, "rollup file must end with a coverage trailer").toBeGreaterThan(0);
  const trailer = lines.pop() as Bucket;
  expect(trailer.coverage).toBeDefined();
  return { buckets: lines, trailer };
}

const toolCall = (tool: string, credential: string, sellerId: string | null, ts: string): string =>
  JSON.stringify({ ts, type: "tool_call", tool, credential, sellerId });

const toolResult = (tool: string, sellerId: string | null, ts: string, ok: boolean): string =>
  JSON.stringify({ ts, type: "tool_result", tool, sellerId, ok, ms: 12 });

const S1 = "0b5f2c7e-1111-4111-8111-000000000001";
const S2 = "0b5f2c7e-2222-4222-8222-000000000002";
const S3 = "0b5f2c7e-3333-4333-8333-000000000003";

describe("metrics-rollup.sh (--from-file)", () => {
  it("groups by day × type × tool × credential × sellerId, dedupes overlapping forms, keeps ms ts, excludes page_view", () => {
    const searchAnon1 = toolCall("search_items", "none", null, `${DAY}T00:00:00.000Z`);
    const fixture = [
      // live-log form: compose prefix + docker nanosecond timestamp
      `thingery-app-1  | 2026-11-13T00:00:00.123456789Z ${searchAnon1}`,
      // drain form of the SAME event: docker timestamp, no compose prefix
      `2026-11-13T00:00:00.123456789Z ${searchAnon1}`,
      // bare duplicate of the same event (replay convenience form)
      searchAnon1,
      // second anon search + a same-tool different-credential bucket
      toolCall("search_items", "none", null, `${DAY}T12:00:00.000Z`),
      toolCall("search_items", "session", S3, `${DAY}T06:00:00.000Z`),
      toolCall("get_item", "oauth", S1, `${DAY}T23:59:59.999Z`),
      toolCall("create_listing", "api_key", S2, `${DAY}T08:00:00.000Z`),
      toolResult("search_items", null, `${DAY}T00:00:01.000Z`, true),
      toolResult("get_item", S1, `${DAY}T12:30:00.000Z`, false),
      // excluded: page_view carries itemId and never enters the durable record
      JSON.stringify({ ts: `${DAY}T09:00:00.000Z`, type: "page_view", itemId: "aaaa-bbbb", owner: false, origin: "direct" }),
      // excluded: unparseable junk must not break the run
      "not json at all",
    ];
    const out = run(["--from-file", writeFixture("day13.jsonl", fixture), "--date", DAY]);
    expect(out).toContain("coverage=full");

    const { buckets, trailer } = parseRollup(DAY);
    // exact rollup lines, in the script's deterministic
    // (type, tool, credential, sellerId) order
    expect(buckets).toEqual([
      { date: DAY, type: "tool_call", tool: "create_listing", credential: "api_key", sellerId: S2, calls: 1, first_ts: `${DAY}T08:00:00.000Z`, last_ts: `${DAY}T08:00:00.000Z` },
      { date: DAY, type: "tool_call", tool: "get_item", credential: "oauth", sellerId: S1, calls: 1, first_ts: `${DAY}T23:59:59.999Z`, last_ts: `${DAY}T23:59:59.999Z` },
      { date: DAY, type: "tool_call", tool: "search_items", credential: "none", sellerId: null, calls: 2, first_ts: `${DAY}T00:00:00.000Z`, last_ts: `${DAY}T12:00:00.000Z` },
      { date: DAY, type: "tool_call", tool: "search_items", credential: "session", sellerId: S3, calls: 1, first_ts: `${DAY}T06:00:00.000Z`, last_ts: `${DAY}T06:00:00.000Z` },
      { date: DAY, type: "tool_result", tool: "get_item", credential: null, sellerId: S1, calls: 1, first_ts: `${DAY}T12:30:00.000Z`, last_ts: `${DAY}T12:30:00.000Z` },
      { date: DAY, type: "tool_result", tool: "search_items", credential: null, sellerId: null, calls: 1, first_ts: `${DAY}T00:00:01.000Z`, last_ts: `${DAY}T00:00:01.000Z` },
    ]);
    // the triple form of the same anon event was deduped to one
    const anonSearch = buckets[2];
    expect(anonSearch.calls).toBe(2);

    // coverage trailer: events sit on both day edges (00:00:00.000 and
    // 23:59:59.999) → the replayed span covers the entire UTC day
    expect(trailer).toMatchObject({ date: DAY, coverage: "full", sources: ["file"] });
    expect(String(trailer.generated_at)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("splits by UTC day: neighboring-day lines never leak across runs", () => {
    const fixture = [
      toolCall("search_items", "none", null, "2026-11-12T23:59:59.000Z"),
      toolCall("search_items", "none", null, "2026-11-13T00:00:30.000Z"),
      toolCall("get_item", "oauth", S1, "2026-11-14T00:00:30.000Z"),
    ];
    const f = writeFixture("two-days.jsonl", fixture);
    run(["--from-file", f, "--date", "2026-11-12"]);
    run(["--from-file", f, "--date", DAY]);

    const { buckets: d12 } = parseRollup("2026-11-12");
    expect(d12).toEqual([
      { date: "2026-11-12", type: "tool_call", tool: "search_items", credential: "none", sellerId: null, calls: 1, first_ts: "2026-11-12T23:59:59.000Z", last_ts: "2026-11-12T23:59:59.000Z" },
    ]);
    expect(parseRollup("2026-11-12").trailer).toMatchObject({ coverage: "partial" });

    const { buckets: d13 } = parseRollup(DAY);
    expect(d13.map((b) => b.tool)).toEqual(["search_items"]); // 11-14 line excluded
    expect(d13[0].calls).toBe(1);
    expect(parseRollup(DAY).trailer).toMatchObject({ coverage: "partial" });
  });

  it("reports coverage=partial when sources do not span the day, and omits sources that read nothing", () => {
    const fixture = [
      toolCall("search_items", "none", null, `${DAY}T08:00:00.000Z`),
      toolCall("get_item", "oauth", S1, `${DAY}T09:30:00.000Z`),
      // an unrelated-day line must not extend the day's proven span
      toolCall("search_items", "none", null, "2026-11-14T23:59:59.999Z"),
    ];
    run(["--from-file", writeFixture("midday.jsonl", fixture), "--date", DAY]);
    const { trailer } = parseRollup(DAY);
    expect(trailer).toMatchObject({ coverage: "partial", sources: ["file"] });
  });

  it("is re-run safe: regenerating a day atomically replaces the file, no temp leftovers", () => {
    const f1 = writeFixture("first.jsonl", [toolCall("search_items", "none", null, `${DAY}T10:00:00.000Z`)]);
    const f2 = writeFixture("second.jsonl", [
      toolCall("search_items", "none", null, `${DAY}T10:00:00.000Z`),
      toolCall("get_item", "oauth", S1, `${DAY}T11:00:00.000Z`),
    ]);
    const rollupsDir = join(workDir, "metrics", "rollups");
    run(["--from-file", f1, "--date", DAY]);
    run(["--from-file", f2, "--date", DAY]); // same day regenerated

    const { buckets } = parseRollup(DAY);
    expect(buckets).toHaveLength(2); // second run's content, fully replaced
    // only the canonical file remains — no .tmp/.XXXXXX leftovers
    expect(readdirSync(rollupsDir)).toEqual([`tool-calls-${DAY}.jsonl`]);
  });

  it("is UTC-explicit: a non-UTC host TZ must not move day boundaries", () => {
    const fixture = [
      // day-edge events: full coverage is only possible if both UTC
      // boundaries stay put under the host TZ
      toolCall("search_items", "none", null, `${DAY}T00:00:00.000Z`),
      toolCall("search_items", "none", null, `${DAY}T08:00:00.000Z`), // 17:00 JST — same UTC day
      toolCall("get_item", "oauth", S1, `${DAY}T23:59:59.999Z`),
    ];
    const out = run(
      ["--from-file", writeFixture("tz.jsonl", fixture), "--date", DAY],
      { TZ: "Asia/Tokyo" },
    );
    const { buckets, trailer } = parseRollup(DAY);
    expect(buckets).toEqual([
      { date: DAY, type: "tool_call", tool: "get_item", credential: "oauth", sellerId: S1, calls: 1, first_ts: `${DAY}T23:59:59.999Z`, last_ts: `${DAY}T23:59:59.999Z` },
      { date: DAY, type: "tool_call", tool: "search_items", credential: "none", sellerId: null, calls: 2, first_ts: `${DAY}T00:00:00.000Z`, last_ts: `${DAY}T08:00:00.000Z` },
    ]);
    expect(trailer).toMatchObject({ coverage: "full", sources: ["file"] });
    expect(out).toContain(`tool-calls-${DAY}.jsonl`);
  });

  it("writes an empty body with partial coverage when no in-day lines exist", () => {
    const fixture = [toolCall("search_items", "none", null, "2026-11-14T10:00:00.000Z")];
    run(["--from-file", writeFixture("other-day-only.jsonl", fixture), "--date", DAY]);
    const { buckets, trailer } = parseRollup(DAY);
    expect(buckets).toEqual([]);
    expect(trailer).toMatchObject({ date: DAY, coverage: "partial", sources: [] });
  });

  it("rejects invalid arguments loudly", () => {
    const bad = (args: string[]) =>
      expect(() => run(args)).toThrow();
    bad(["--date", "2026-13-40"]); // not a real date
    bad(["--date", "not-a-date"]);
    bad(["--wat"]); // unknown arg
    bad(["--from-file", join(workDir, "missing.jsonl")]); // no such file
    bad(["--date"]); // missing value
  });

  it("defaults --date to yesterday UTC", () => {
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
    const fixture = [toolCall("search_items", "none", null, `${yesterday}T10:00:00.000Z`)];
    const out = run(["--from-file", writeFixture("yday.jsonl", fixture)]);
    expect(out).toContain(`tool-calls-${yesterday}.jsonl`);
    expect(readRollup(yesterday).length).toBeGreaterThan(0);
  });
});
