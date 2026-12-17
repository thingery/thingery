import { describe, expect, test } from "vitest";

import {
  collectMarkers,
  dayKey,
  drillDigest,
  fetchTimeoutMs,
  IMAGES,
  imageFindings,
  isBotAuthor,
  newestSuccess,
  parseArgs,
  selectNewFindings,
  sha256hex,
  stalenessFindings,
} from "./check-mirror-watchdog.mjs";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// The observed live shape (2026-12-17): upstream tags are OCI indexes whose
// children are per-platform manifests (incl. unknown/unknown attestations);
// the ghcr mirror holds the linux/amd64 child manifest, not the index.
const NODE = IMAGES.find((i) => i.name === "node:22-alpine");
const PGVECTOR = IMAGES.find((i) => i.name === "pgvector/pgvector:pg16");

const UPSTREAM_NODE = {
  tagDigest: "sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400",
  allDigests: [
    "sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400", // index
    "sha256:b68355f52e69a1401b0dfa53f8655f4fe906cf92729e6a5a4b25966de109c975", // linux/amd64
    "sha256:d5a54478f3250000000000000000000000000000000000000000000000000000", // attestation
    "sha256:f07ae5cb45e7000000000000000000000000000000000000000000000000000", // linux/arm64
  ],
};
const HEALTHY_MIRROR_NODE = {
  tagDigest: "sha256:b68355f52e69a1401b0dfa53f8655f4fe906cf92729e6a5a4b25966de109c975",
  childDigests: [],
};

describe("mirror digest findings", () => {
  test("healthy: mirror = upstream platform manifest → no finding", () => {
    expect(imageFindings({ name: NODE.name, upstream: UPSTREAM_NODE, mirror: HEALTHY_MIRROR_NODE })).toEqual([]);
  });

  test("regression (THI-4420 residual risk): upstream tag re-publish → drift finding", () => {
    const republished = {
      tagDigest: "sha256:9999999999999999999999999999999999999999999999999999999999999999",
      allDigests: [
        "sha256:9999999999999999999999999999999999999999999999999999999999999999",
        "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ],
    };
    const f = imageFindings({ name: NODE.name, upstream: republished, mirror: HEALTHY_MIRROR_NODE });
    expect(f).toHaveLength(1);
    expect(f[0].kind).toBe("mirror-drift");
    expect(f[0].mirrorDigest).toBe(HEALTHY_MIRROR_NODE.tagDigest);
    expect(f[0].upstreamDigest).toBe(republished.tagDigest);
    expect(f[0].foreign).toEqual([HEALTHY_MIRROR_NODE.tagDigest]);
    // fingerprint binds BOTH digests: the same drift state reports once; a
    // NEW upstream re-publish produces a new fingerprint and re-alerts
    const again = imageFindings({ name: NODE.name, upstream: { ...republished, tagDigest: "sha256:8888888888888888888888888888888888888888888888888888888888888888" }, mirror: HEALTHY_MIRROR_NODE });
    expect(again[0].fingerprint).not.toBe(f[0].fingerprint);
  });

  test("mirror tag digest matching an OLD upstream index is still drift when upstream moved", () => {
    const f = imageFindings({ name: NODE.name, upstream: { ...UPSTREAM_NODE, allDigests: ["sha256:new", "sha256:newchild"] }, mirror: { tagDigest: UPSTREAM_NODE.tagDigest, childDigests: [] } });
    expect(f[0].kind).toBe("mirror-drift");
  });

  test("mirror as index with a foreign child → drift listing the foreign digest", () => {
    const mirror = { tagDigest: UPSTREAM_NODE.tagDigest, childDigests: ["sha256:foreign"] };
    const f = imageFindings({ name: NODE.name, upstream: UPSTREAM_NODE, mirror });
    expect(f).toHaveLength(1);
    expect(f[0].foreign).toEqual(["sha256:foreign"]);
  });

  test("mirror unreachable (401/403/404) is its own finding — visibility flip signature", () => {
    for (const status of [401, 403, 404]) {
      const f = imageFindings({ name: PGVECTOR.name, upstream: UPSTREAM_NODE, mirror: { error: { status } } });
      expect(f[0].kind).toBe("mirror-unreachable");
      expect(f[0].status).toBe(status);
    }
  });

  test("drill: injected upstream set forces drift in the drill namespace only", () => {
    const prod = imageFindings({ name: NODE.name, upstream: UPSTREAM_NODE, mirror: HEALTHY_MIRROR_NODE });
    expect(prod).toEqual([]); // healthy production facts
    const drill = imageFindings({ name: NODE.name, upstream: UPSTREAM_NODE, mirror: HEALTHY_MIRROR_NODE }, { driftImage: NODE.name });
    expect(drill).toHaveLength(1);
    expect(drill[0].kind).toBe("mirror-drift");
    expect(drill[0].drill).toBe(true);
    expect(drill[0].upstreamDigest).toBe(drillDigest(NODE.name));
    // a drill must never produce the fingerprint a real finding of the same
    // shape would compute (alert-suppression primitive, THI-2271)
    const real = imageFindings({ name: NODE.name, upstream: { tagDigest: drillDigest(NODE.name), allDigests: [drillDigest(NODE.name)] }, mirror: HEALTHY_MIRROR_NODE });
    expect(real[0].fingerprint).not.toBe(drill[0].fingerprint);
    // other images are not drilled
    expect(imageFindings({ name: PGVECTOR.name, upstream: UPSTREAM_NODE, mirror: HEALTHY_MIRROR_NODE }, { driftImage: NODE.name })).toEqual([]);
  });
});

describe("mirror freshness findings", () => {
  test("fresh sync (under threshold) → no finding", () => {
    const f = stalenessFindings({ workflowFound: true, lastSuccessAtMs: Date.now() - 2 * HOUR, thresholdMs: DAY, key: "2026-12-17" });
    expect(f).toEqual([]);
  });

  test("sync older than threshold → mirror-stale, once per calendar day", () => {
    const last = Date.now() - 25 * HOUR;
    const d1 = stalenessFindings({ workflowFound: true, lastSuccessAtMs: last, thresholdMs: DAY, key: "2026-12-17" });
    const d2 = stalenessFindings({ workflowFound: true, lastSuccessAtMs: last, thresholdMs: DAY, key: "2026-12-18" });
    expect(d1[0].kind).toBe("mirror-stale");
    expect(d2[0].fingerprint).not.toBe(d1[0].fingerprint); // next day re-alerts
    expect(stalenessFindings({ workflowFound: true, lastSuccessAtMs: last, thresholdMs: DAY, key: "2026-12-17" })).toEqual(d1);
  });

  test("workflow missing and never-successful are distinct findings", () => {
    const missing = stalenessFindings({ workflowFound: false, lastSuccessAtMs: null, thresholdMs: DAY, key: "2026-12-17" });
    const never = stalenessFindings({ workflowFound: true, lastSuccessAtMs: null, thresholdMs: DAY, key: "2026-12-17" });
    expect(missing[0].kind).toBe("mirror-sync-missing");
    expect(never[0].kind).toBe("mirror-stale");
    expect(never[0].lastSuccessAtMs).toBeNull();
    expect(missing[0].fingerprint).not.toBe(never[0].fingerprint);
  });

  test("newestSuccess: only default-branch successes count (THI-4468 false-fresh fix)", () => {
    const runs = [
      { status: "completed", conclusion: "success", head_branch: "ops/thi-4401-ci-registry-mirrors", run_started_at: "2026-12-16T21:07:49Z" }, // PR run must NOT count
      { status: "completed", conclusion: "success", head_branch: "main", run_started_at: "2026-12-17T04:20:00Z" },
      { status: "completed", conclusion: "failure", head_branch: "main", run_started_at: "2026-12-17T05:30:00Z" },
      { status: "in_progress", conclusion: null, head_branch: "main", run_started_at: "2026-12-17T06:00:00Z" },
    ];
    expect(newestSuccess(runs, "main")).toBe(Date.parse("2026-12-17T04:20:00Z"));
    expect(newestSuccess(runs, "ops/thi-4401-ci-registry-mirrors")).toBe(Date.parse("2026-12-16T21:07:49Z"));
    expect(newestSuccess([], "main")).toBeNull();
    expect(newestSuccess([{ status: "completed", conclusion: "failure", head_branch: "main", run_started_at: "2026-12-17T10:00:00Z" }], "main")).toBeNull();
  });

  test("drill-stale: always stale, zero threshold, drill namespace", () => {
    const facts = { workflowFound: true, lastSuccessAtMs: Date.now() - 2 * HOUR, thresholdMs: DAY, key: "2026-12-17" };
    const healthy = stalenessFindings(facts);
    const drill = stalenessFindings(facts, { drillStale: true });
    expect(healthy).toEqual([]);
    expect(drill[0].kind).toBe("mirror-stale");
    expect(drill[0].thresholdMs).toBe(0);
    const real = stalenessFindings(facts); // production fingerprint for the same day
    expect(real).toEqual([]); // facts are healthy — a drill marker must never suppress the real alert later
    const realStale = stalenessFindings({ ...facts, lastSuccessAtMs: Date.now() - 25 * HOUR });
    expect(selectNewFindings({ fps: new Set([drill[0].fingerprint]) }, realStale)).toEqual(realStale);
  });
});

describe("dedupe machinery", () => {
  const finding = { kind: "mirror-drift", image: NODE.name, fingerprint: sha256hex("mirror|drift|node:22-alpine|a|b") };

  test("bot-authored markers suppress; human-authored never do", () => {
    const bot = { author: { login: "github-actions[bot]", type: "Bot" }, text: `alert <!-- mirror-watchdog-fp=${finding.fingerprint} -->` };
    const human = { author: { login: "fedealconada", type: "User" }, text: `quote: <!-- mirror-watchdog-fp=${finding.fingerprint} -->` };
    const noAuthor = { author: null, text: `<!-- mirror-watchdog-fp=${finding.fingerprint} -->` };
    expect(selectNewFindings(collectMarkers([bot]), [finding])).toEqual([]);
    expect(selectNewFindings(collectMarkers([human, noAuthor]), [finding])).toEqual([finding]);
  });

  test("only 64-hex fingerprints count (footer mentions of the marker name never match)", () => {
    const bot = { author: { login: "github-actions[bot]", type: "Bot" }, text: "footer: `mirror-watchdog-fp=…`" };
    expect(collectMarkers([bot]).fps.size).toBe(0);
  });

  test("isBotAuthor follows the sibling watchdog's convention", () => {
    expect(isBotAuthor({ login: "github-actions[bot]", type: "Bot" })).toBe(true);
    expect(isBotAuthor({ login: "thingery-review-machine", type: "User" })).toBe(false);
    expect(isBotAuthor(null)).toBe(false);
  });
});

describe("alert body", () => {
  const findings = [
    { kind: "mirror-drift", image: NODE.name, drill: false, mirrorDigest: "sha256:m", upstreamDigest: "sha256:u", foreign: ["sha256:m"], fingerprint: "a".repeat(64) },
    { kind: "mirror-unreachable", image: PGVECTOR.name, status: 404, fingerprint: "b".repeat(64) },
    { kind: "mirror-stale", lastSuccessAtMs: null, thresholdMs: DAY, fingerprint: "c".repeat(64) },
    { kind: "mirror-sync-missing", workflow: "mirror-sync.yml", fingerprint: "d".repeat(64) },
  ];

  test("every finding carries its marker and the runbook pointer", async () => {
    const { alertBody } = await import("./check-mirror-watchdog.mjs");
    const text = alertBody(findings, { drill: false });
    for (const f of findings) expect(text).toContain(`<!-- mirror-watchdog-fp=${f.fingerprint} -->`);
    expect(text).toContain("docs/mirror-watchdog.md");
    expect(text).toContain("mirror-sync.yml");
    expect(text.includes("DRILL")).toBe(false); // non-drill runs never claim DRILL
  });

  test("drilled runs are labeled DRILL", async () => {
    const { alertBody } = await import("./check-mirror-watchdog.mjs");
    const text = alertBody([{ kind: "mirror-drift", image: NODE.name, drill: true, mirrorDigest: "sha256:m", upstreamDigest: drillDigest(NODE.name), foreign: ["sha256:m"], fingerprint: "a".repeat(64) }], { drill: true, drillStale: false });
    expect(text).toContain("DRILL");
  });
});

describe("args + env", () => {
  test("drill-drift validates against the configured image keys", () => {
    expect(parseArgs(["--drill-drift", "node"]).drillDrift).toBe("node");
    expect(parseArgs(["--drill-drift", "pgvector"]).drillDrift).toBe("pgvector");
    expect(() => parseArgs(["--drill-drift", "redis"])).toThrow(/node\|pgvector/);
    expect(() => parseArgs(["--bogus"])).toThrow(/unknown argument/);
  });

  test("fetch timeout is bounded and fail-closed", () => {
    expect(fetchTimeoutMs()).toBe(30_000);
    process.env.WATCHDOG_FETCH_TIMEOUT_MS = "5000";
    expect(fetchTimeoutMs()).toBe(5000);
    process.env.WATCHDOG_FETCH_TIMEOUT_MS = "0";
    expect(fetchTimeoutMs()).toBe(30_000);
    delete process.env.WATCHDOG_FETCH_TIMEOUT_MS;
  });

  test("dayKey is UTC calendar-day", () => {
    expect(dayKey(new Date("2026-12-17T23:59:59Z"))).toBe("2026-12-17");
    expect(dayKey(new Date("2026-12-18T00:00:01Z"))).toBe("2026-12-18");
  });
});
