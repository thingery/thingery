#!/usr/bin/env node
/**
 * Mirror watchdog (THI-4468) — digest-drift + freshness detection for the
 * org's ghcr CI mirrors (`ghcr.io/thingery/{node,pgvector}`), the verbatim
 * copies of `node:22-alpine` and `pgvector/pgvector:pg16` kept by
 * `mirror-sync.yml` (THI-4401). Residual risk accepted in the THI-4420
 * review of PR #690: Docker Hub can re-publish a floating tag at any time,
 * leaving the mirror pointing at the OLD bits while every `FROM`/service
 * reference keeps working — silent supply-chain drift that only shows up
 * later as unexplained red CI. This watchdog makes that drift
 * **deliberately** visible instead.
 *
 *   Checks (daily, after the 04:17 UTC mirror-sync):
 *     1. Digest comparison per image — resolves the CURRENT upstream tag's
 *        digest set (index digest + every descendant manifest digest,
 *        recursive) and the mirror tag's digest set, and verifies the
 *        mirror's digests are a subset of upstream's. Exact index-digest
 *        equality is NOT required: the runners' docker image store re-
 *        publishes the mirror as the linux/amd64 platform manifest (observed
 *        live on 2026-12-17: ghcr.io/thingery/node:22-alpine =
 *        sha256:b68355f52e69…, the amd64 child of upstream's OCI index), so
 *        the invariant that matters for CI is "the mirror serves bytes that
 *        exist under the upstream tag right now". Upstream re-publishing the
 *        tag replaces the whole set → the old mirror digest drops out →
 *        drift finding.
 *     2. Mirror freshness — the newest successful `mirror-sync.yml` run must
 *        be younger than 24h (workflow missing or never-successful are their
 *        own findings). Run lists are fetched UNFILTERED and filtered
 *        client-side: GitHub's server-side status filter has been observed
 *        to omit completed runs (THI-2861, same lesson as
 *        check-pipeline-watchdog.mjs).
 *
 * Registry reads are ANONYMOUS token-authenticated (Docker Hub
 * auth.docker.io, ghcr.io token endpoint) — the same access CI's anonymous
 * pulls use, so the watchdog also fails when a ghcr package stops being
 * publicly pullable (mirror-unreachable), which is its own THI-4401
 * requirement.
 *
 * Alerts are appended to a "Mirror watchdog alerts" tracking issue
 * (created on first finding), deduplicated per fingerprint marker
 * (`mirror-watchdog-fp=…`, same machinery as the pipeline watchdog):
 * drift fingerprints include both digests, so a NEW upstream re-publish
 * re-alerts while the same drift state reports once; staleness reports once
 * per calendar day while it persists. Only bot-authored markers count toward
 * dedupe. Every run also writes a per-image verdict table to the job
 * summary — the ok/finding state of the fleet is recorded even when nothing
 * alerts.
 *
 * Drill inputs (workflow_dispatch only) prove the alert path end-to-end
 * without touching production: `--drill-drift node|pgvector` compares the
 * real mirror against an injected fake upstream set; `--drill-stale`
 * evaluates staleness against a zero threshold. Drill findings carry their
 * own fingerprint namespace (`drill|…`) so a drill can never burn the
 * production fingerprint a later real finding of the same shape would
 * compute (alert-suppression primitive, THI-2271 / THI-2263 Finding 2).
 *
 * Ownership: DevOps (Paperclip THI-4468). Runbook:
 * docs/mirror-watchdog.md. Ops tooling only — never deploys, never pushes
 * images (that is mirror-sync's job).
 *
 * Uses only the workflow's built-in GITHUB_TOKEN — no stored secrets.
 *
 * Usage:
 *   node scripts/check-mirror-watchdog.mjs [--dry-run] [--fail-on-findings]
 *       [--drill-drift node|pgvector] [--drill-stale] [--verbose]
 *
 * Exit codes: 0 ok (findings delivered or none), 1 findings with
 * --fail-on-findings (the workflow always passes it: first detection of a
 * condition = red run + alert issue; deduplicated repeats stay green), 2
 * operational error (bad args, registry/API failure — retried by the next
 * schedule; fail-closed, never misread as healthy).
 */

import { createHash } from "node:crypto";
import { appendFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const API = process.env.GITHUB_API_URL ?? "https://api.github.com";
const REPO = process.env.GITHUB_REPOSITORY ?? "";
const TOKEN = process.env.GITHUB_TOKEN ?? "";
const SYNC_WORKFLOW = process.env.MIRROR_SYNC_WORKFLOW ?? "mirror-sync.yml";
const STALE_MAX_MS = Number(process.env.MIRROR_STALE_MAX_H ?? 24) * 60 * 60 * 1000;
const TRACKING_TITLE = "Mirror watchdog alerts";
const MARKER = "mirror-watchdog-fp";

/** The watched fleet (THI-4401). Upstream and mirror tags are fixed here;
 * adding an image means adding it to mirror-sync.yml's matrix AND here. */
export const IMAGES = [
  {
    name: "node:22-alpine",
    upstream: { registry: "docker.io", repo: "library/node", tag: "22-alpine" },
    mirror: { registry: "ghcr.io", repo: "thingery/node", tag: "22-alpine" },
    drillKey: "node",
  },
  {
    name: "pgvector/pgvector:pg16",
    upstream: { registry: "docker.io", repo: "pgvector/pgvector", tag: "pg16" },
    mirror: { registry: "ghcr.io", repo: "thingery/pgvector", tag: "pg16" },
    drillKey: "pgvector",
  },
];

/** Hard fetch timeout in ms (WATCHDOG_FETCH_TIMEOUT_MS; zero/garbage → 30s).
 * Same fail-closed shape as check-pipeline-watchdog.mjs. */
export function fetchTimeoutMs() {
  const n = Number(process.env.WATCHDOG_FETCH_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

// ---------------------------------------------------------------- helpers

/** Pure: SHA-256 hex of a string (marker fingerprints only — no secrets in
 * this watchdog, but the hash discipline matches the sibling script). */
export function sha256hex(s) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** Pure: calendar-day key (UTC) — staleness re-alerts once per day while
 * the condition persists (same windowKey convention as billingFindings). */
export function dayKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

/** Pure: deterministic fake upstream digest for drift drills. Derived from
 * the image name so a drill is reproducible and can never collide with a
 * real upstream digest namespace (it is a sha256 of a fixed string, but it
 * replaces the SET, not a digest observed from the registry). */
export function drillDigest(name) {
  return `sha256:${sha256hex(`mirror-watchdog-drill:${name}`)}`;
}

export function parseArgs(argv) {
  const args = { dryRun: false, failOnFindings: false, verbose: false, drillDrift: null, drillStale: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--fail-on-findings") args.failOnFindings = true;
    else if (a === "--verbose") args.verbose = true;
    else if (a === "--drill-drift") args.drillDrift = argv[++i] ?? "";
    else if (a === "--drill-stale") args.drillStale = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  const keys = IMAGES.map((im) => im.drillKey);
  if (args.drillDrift !== null && !keys.includes(args.drillDrift)) {
    throw new Error(`--drill-drift must be one of: ${keys.join("|")} (got ${args.drillDrift})`);
  }
  return args;
}

// ---------------------------------------------------------------- pure core

/** Pure: digest findings for one image from pre-gathered registry facts.
 *
 * `upstream`: { tagDigest, allDigests: string[] } — the current upstream
 * tag digest plus every descendant manifest digest (recursive).
 * `mirror`: { tagDigest, childDigests: string[] } when readable, or
 * { error: { status } } when the anonymous fetch finally failed (401/403/404
 * only — other statuses are operational and never reach this function).
 *
 * Drill (`opts.driftImage === name`): upstream facts are REPLACED by an
 * injected fake set so the real mirror cannot be a subset → drift path, in
 * the `drill|` fingerprint namespace. Production fingerprints are:
 *   drift:       `mirror|drift|<image>|<mirrorTagDigest>|<upstreamTagDigest>`
 *   unreachable: `mirror|unreachable|<image>|<status>`
 * A new upstream re-publish produces a new upstreamTagDigest → fresh
 * fingerprint → re-alert; the same drift state reports once ever.
 */
export function imageFindings({ name, upstream, mirror }, opts = {}) {
  const drill = opts.driftImage === name;
  const ns = drill ? "drill|" : "";
  if (mirror.error) {
    return [{
      kind: "mirror-unreachable",
      image: name,
      status: mirror.error.status,
      fingerprint: sha256hex(`${ns}mirror|unreachable|${name}|${mirror.error.status}`),
    }];
  }
  const upstreamSet = new Set(drill ? [drillDigest(name)] : upstream.allDigests);
  const upstreamTagDigest = drill ? drillDigest(name) : upstream.tagDigest;
  const mirrorDigests = [mirror.tagDigest, ...(mirror.childDigests ?? [])];
  const foreign = mirrorDigests.filter((d) => !upstreamSet.has(d));
  if (foreign.length === 0) return [];
  return [{
    kind: "mirror-drift",
    image: name,
    drill,
    mirrorDigest: mirror.tagDigest,
    upstreamDigest: upstreamTagDigest,
    foreign,
    fingerprint: sha256hex(`${ns}mirror|drift|${name}|${mirror.tagDigest}|${upstreamTagDigest}`),
  }];
}

/** Pure: freshness findings from pre-gathered run history.
 * `workflowFound` false (mirror-sync.yml gone/renamed) and
 * `lastSuccessAtMs === null` (no successful sync ever) are distinct findings;
 * age > thresholdMs → mirror-stale. Drill (`opts.drillStale`) evaluates
 * against a zero threshold in the `drill|` namespace. Day-scoped
 * fingerprints (`mirror|stale|<YYYY-MM-DD>`) re-alert daily while stale. */
export function stalenessFindings({ workflowFound, lastSuccessAtMs, thresholdMs, key }, opts = {}) {
  const ns = opts.drillStale ? "drill|" : "";
  if (!workflowFound) {
    return [{ kind: "mirror-sync-missing", workflow: SYNC_WORKFLOW, fingerprint: sha256hex(`${ns}mirror|sync-missing|${key}`) }];
  }
  const never = lastSuccessAtMs === null;
  // no successful run yet → maximally stale; drill → always stale
  const stale = opts.drillStale || never || Date.now() - lastSuccessAtMs > thresholdMs;
  if (!stale) {
    return [];
  }
  return [{
    kind: "mirror-stale",
    lastSuccessAtMs,
    thresholdMs: opts.drillStale ? 0 : thresholdMs,
    fingerprint: sha256hex(`${ns}mirror|stale|${never && !opts.drillStale ? "never|" : ""}${key}`),
  }];
}

/** Pure: is this tracking-issue author the workflow bot? (house machinery) */
export function isBotAuthor(author) {
  return Boolean(author) && (author.type === "Bot" || author.login === "github-actions[bot]");
}

/** Pure: marker extraction from tracking-issue texts — only bot-authored
 * entries contribute; human quotes must never seed alert suppression. */
export function collectMarkers(entries) {
  const fps = new Set();
  for (const { author, text } of entries) {
    if (!isBotAuthor(author)) continue;
    for (const m of String(text ?? "").matchAll(new RegExp(`${MARKER}=([0-9a-f]{64})`, "g"))) fps.add(m[1]);
  }
  return { fps };
}

/** Pure: keep only findings whose fingerprint was never reported. */
export function selectNewFindings(markers, findings) {
  return findings.filter((f) => !markers.fps.has(f.fingerprint));
}

function runUrl() {
  return `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID ?? "0"}`;
}

export function alertBody(findings, opts = {}) {
  const out = [];
  out.push(`## Mirror watchdog alert`);
  out.push("");
  out.push(`- **Run:** ${new Date().toISOString().replace("T", " ").slice(0, 19)}Z ([workflow run](${runUrl()}))`);
  if (opts.drill) out.push("- **DRILL:** triggered via a drill input — production state was NOT changed; this alert proves the detection → alert path end-to-end (THI-4468 acceptance).");
  for (const f of findings) {
    out.push("");
    const marker = `<!-- ${MARKER}=${f.fingerprint} -->`;
    if (f.kind === "mirror-drift") {
      out.push(`### Mirror drift: \`${f.image}\`${f.drill ? " — [DRILL]" : ""}`);
      out.push("");
      out.push(`- mirror tag digest: \`${f.mirrorDigest}\``);
      out.push(`- current upstream tag digest: \`${f.upstreamDigest}\``);
      out.push(`- mirror-only digest(s) no longer present under the upstream tag: ${f.foreign.map((d) => `\`${d}\``).join(", ")}`);
      out.push(marker);
      out.push("");
      out.push("The upstream tag was re-published (or its architecture set changed) and the mirror still serves the old bits — the THI-4420 residual-risk window closed with real drift. First response: docs/mirror-watchdog.md §Mirror drift. Run `mirror-sync.yml` (workflow_dispatch); after a SUCCESSFUL sync re-run this watchdog — a persistent divergence after sync is an incident (sync pushing stale/foreign bytes), not a lag.");
    } else if (f.kind === "mirror-unreachable") {
      out.push(`### Mirror unreachable: \`${f.image}\` (HTTP ${f.status})`);
      out.push("");
      out.push(marker);
      out.push("");
      out.push(`The anonymous pull of the ghcr mirror failed — the package is no longer publicly pullable (401/403: visibility flipped; 404: deleted). CI service containers cannot authenticate, so this breaks the fleet silently at next pull. First response: docs/mirror-watchdog.md §Mirror unreachable.`);
    } else if (f.kind === "mirror-stale") {
      out.push(`### Stale mirror: last successful mirror-sync > ${Math.round(f.thresholdMs / 3600000)}h ago${opts.drillStale ? " — [DRILL]" : ""}`);
      out.push("");
      out.push(`- last successful sync: ${f.lastSuccessAtMs === null ? "never (no successful run found)" : `${Math.round((Date.now() - f.lastSuccessAtMs) / 360000) / 10}h ago`}`);
      out.push(marker);
      out.push("");
      out.push("The mirror is older than the freshness window — the THI-4401 rate-limit protection is degrading. First response: docs/mirror-watchdog.md §Stale mirror.");
    } else if (f.kind === "mirror-sync-missing") {
      out.push(`### Mirror-sync workflow missing: \`${f.workflow}\` not found`);
      out.push("");
      out.push(marker);
      out.push("");
      out.push("The sync workflow is gone or renamed — nothing refreshes the mirrors. First response: docs/mirror-watchdog.md §Mirror-sync missing.");
    }
  }
  out.push("");
  out.push(`Alerts deduplicate per fingerprint (\`${MARKER}=…\`): a NEW upstream re-publish re-alerts (drift fingerprints include both digests), a persistent drift reports once, staleness re-alerts once per calendar day. Only alerts posted by this workflow count toward dedupe. Runbook: docs/mirror-watchdog.md.`);
  return out.join("\n");
}

// ---------------------------------------------------------------- registry IO

/** Registry fetch failure that is FINAL (after retries): carries the HTTP
 * status. 401/403/404 on the MIRROR side become findings; everything else
 * (and anything on the UPSTREAM side) is operational — main throws → exit 2. */
class RegistryError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const REGISTRY_HOSTS = {
  // service= is required: without it Docker Hub still mints a token that the
  // manifest endpoint then rejects with 401 (observed 2026-12-17)
  "docker.io": { auth: "https://auth.docker.io/token?service=registry.docker.io", registry: "registry-1.docker.io" },
  "ghcr.io": { auth: "https://ghcr.io/token?service=ghcr.io", registry: "ghcr.io" },
};

const tokenCache = new Map();

async function registryToken(registry, repo) {
  const cacheKey = `${registry}|${repo}`;
  const hit = tokenCache.get(cacheKey);
  if (hit) return hit;
  const host = REGISTRY_HOSTS[registry];
  if (!host) throw new RegistryError(`unknown registry: ${registry}`, 0);
  const url = `${host.auth}&scope=repository:${repo}:pull`;
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(fetchTimeoutMs()) });
  } catch {
    throw new RegistryError(`token endpoint unreachable: ${registry}`, 0);
  }
  if (!res.ok) throw new RegistryError(`token endpoint HTTP ${res.status}: ${registry}`, res.status);
  const json = await res.json().catch(() => { throw new RegistryError(`token body unreadable: ${registry}`, 0); });
  if (!json.token) throw new RegistryError(`token body malformed: ${registry}`, 0);
  tokenCache.set(cacheKey, json.token);
  return json.token;
}

/** Registry path segments are interpolated unencoded (repo keeps its `/`);
 * a strict shape check keeps the interpolation inert. */
function assertRegistryShape(registry, repo, ref) {
  if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(repo)) throw new RegistryError(`malformed repo: ${repo}`, 0);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(ref)) throw new RegistryError(`malformed ref: ${ref}`, 0);
  if (!REGISTRY_HOSTS[registry]) throw new RegistryError(`unknown registry: ${registry}`, 0);
}

/** GET a manifest. Retries transient failures (429/5xx/network — Docker Hub
 * anonymous rate limits are per-IP, the exact class that motivated the
 * mirrors) with linear backoff; a final 401/403/404 throws RegistryError. */
async function fetchManifest(registry, repo, ref) {
  assertRegistryShape(registry, repo, ref);
  const host = REGISTRY_HOSTS[registry];
  const url = `https://${host.registry}/v2/${repo}/manifests/${ref}`;
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const token = await registryToken(registry, repo);
      const res = await fetch(url, {
        signal: AbortSignal.timeout(fetchTimeoutMs()),
        headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
      });
      if (res.ok) {
        const body = await res.arrayBuffer();
        return {
          digest: res.headers.get("Docker-Content-Digest") ?? "",
          type: (res.headers.get("Content-Type") ?? "").split(";")[0],
          bytes: body,
        };
      }
      lastErr = new RegistryError(`manifest HTTP ${res.status}: ${registry}/${repo}:${ref}`, res.status);
      if ([401, 403, 404].includes(res.status)) throw lastErr; // final: visibility/deletion, retries cannot help
    } catch (e) {
      if (e instanceof RegistryError && [401, 403, 404].includes(e.status)) throw e;
      lastErr = e;
    }
    if (attempt < 4) await new Promise((r) => setTimeout(r, attempt * 10_000));
  }
  throw new RegistryError(`manifest fetch failed after retries: ${registry}/${repo}:${ref} (${lastErr?.message ?? "unknown"})`, lastErr?.status ?? 0);
}

const INDEX_TYPES = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);

/** Resolve a tag into { tagDigest, childDigests, entries } — child manifests
 * are fetched and any nested index recursed (depth cap 3), so `allDigests`
 * covers the whole reachable set under the tag. Attestation-style entries
 * (unknown/unknown + vnd.docker.reference.type annotation) are included:
 * a verbatim copy carries them too. */
export async function resolveDigests(registry, repo, tag, depth = 0) {
  const m = await fetchManifest(registry, repo, tag);
  if (!m.digest) throw new RegistryError(`missing Docker-Content-Digest header: ${registry}/${repo}:${tag}`, 0);
  const entries = [{ digest: m.digest, kind: INDEX_TYPES.has(m.type) ? "index" : "manifest", ref: tag }];
  const childDigests = [];
  if (INDEX_TYPES.has(m.type) && depth < 3) {
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder().decode(m.bytes));
    } catch {
      throw new RegistryError(`index body malformed: ${registry}/${repo}:${tag}`, 0);
    }
    for (const child of parsed.manifests ?? []) {
      const platform = child.platform ? `${child.platform.os ?? "?"}/${child.platform.architecture ?? "?"}${child.platform.variant ? `/${child.platform.variant}` : ""}` : "unknown";
      const attestation = child.annotations?.["vnd.docker.reference.type"] === "attestation-manifest";
      const sub = await resolveDigests(registry, repo, child.digest, depth + 1);
      for (const e of sub.entries) entries.push({ ...e, platform: attestation ? "attestation" : platform, attestation });
      childDigests.push(child.digest, ...sub.childDigests);
    }
  }
  return { tagDigest: m.digest, childDigests, entries, allDigests: entries.map((e) => e.digest) };
}

// ---------------------------------------------------------------- GitHub IO

function api(path, opts = {}) {
  return fetch(`${API}${path}`, {
    ...opts,
    signal: AbortSignal.timeout(fetchTimeoutMs()),
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
  }).then(async (res) => {
    const json = await res.json().catch(() => {
      if (res.ok) throw new Error(`API body read failed after HTTP ${res.status}: ${path}`);
      return null;
    });
    return { ok: res.ok, status: res.status, json };
  });
}

/** Pure: newest successful mirror-sync run on the default branch. PR-branch
 * runs don't refresh production — only schedule/dispatch on main do. Listing
 * is unfiltered with client-side success filter (THI-2861: server-side
 * status filter has been observed to omit completed runs). */
export function newestSuccess(runs, defaultBranch) {
  const newest = (runs ?? [])
    .filter((r) => r.status === "completed" && r.conclusion === "success" && r.head_branch === defaultBranch)
    .reduce((acc, r) => Math.max(acc, Date.parse(r.run_started_at ?? 0)), 0);
  return newest > 0 ? newest : null;
}

/** Mirror-sync freshness: workflow existence + newest successful run age. */
export async function syncFreshness() {
  const wf = await api(`/repos/${REPO}/actions/workflows/${SYNC_WORKFLOW}`);
  if (wf.status === 404) return { workflowFound: false, lastSuccessAtMs: null };
  if (!wf.ok) throw new Error(`sync workflow GET -> HTTP ${wf.status}`);
  const repoRes = await api(`/repos/${REPO}`);
  if (!repoRes.ok) throw new Error(`repo GET -> HTTP ${repoRes.status}`);
  const defaultBranch = repoRes.json?.default_branch;
  const runs = await api(`/repos/${REPO}/actions/workflows/${SYNC_WORKFLOW}/runs?per_page=100`);
  if (!runs.ok) throw new Error(`sync runs GET -> HTTP ${runs.status}`);
  return { workflowFound: true, lastSuccessAtMs: newestSuccess(runs.json?.workflow_runs, defaultBranch) };
}

async function findTrackingIssue() {
  const res = await api(`/repos/${REPO}/issues?state=open&per_page=100`);
  if (!res.ok) throw new Error(`issues list -> HTTP ${res.status}`);
  const candidates = (res.json ?? []).filter(
    (i) => !i.pull_request && i.title === TRACKING_TITLE && (i.user?.type === "Bot" || i.user?.login === "github-actions[bot]"),
  );
  return candidates.sort((a, b) => b.number - a.number)[0] ?? null;
}

async function collectMarkersPaged(issue) {
  const res = await api(`/repos/${REPO}/issues/${issue.number}/comments?per_page=100`);
  if (!res.ok) throw new Error(`tracking comments -> HTTP ${res.status}`);
  return collectMarkers([
    { author: issue.user, text: issue.body ?? "" },
    ...(res.json ?? []).map((c) => ({ author: c.user, text: c.body ?? "" })),
  ]);
}

async function deliver(findings, opts, dryRun) {
  if (!findings.length) {
    console.log("mirror-watchdog: no findings");
    return false;
  }
  if (dryRun) {
    console.log(`mirror-watchdog: dry run — ${findings.length} finding(s), no issue writes`);
    for (const f of findings) console.log(`  - ${f.kind} ${f.image ?? ""} fp=${f.fingerprint.slice(0, 12)}`);
    return true;
  }
  const issue = await findTrackingIssue();
  const markers = issue ? await collectMarkersPaged(issue) : { fps: new Set() };
  const fresh = selectNewFindings(markers, findings);
  if (!fresh.length) {
    console.log(issue ? `mirror-watchdog: findings already reported on #${issue.number}` : "mirror-watchdog: nothing new to report");
    return false;
  }
  const body = alertBody(fresh, opts);
  if (!issue) {
    const res = await api(`/repos/${REPO}/issues`, { method: "POST", body: JSON.stringify({ title: TRACKING_TITLE, body }) });
    if (!res.ok) throw new Error(`issue create -> HTTP ${res.status}`);
    console.log(`mirror-watchdog: opened tracking issue #${res.json.number}`);
  } else {
    const res = await api(`/repos/${REPO}/issues/${issue.number}/comments`, { method: "POST", body: JSON.stringify({ body }) });
    if (!res.ok) throw new Error(`issue comment -> HTTP ${res.status}`);
    console.log(`mirror-watchdog: appended alert to tracking issue #${issue.number}`);
  }
  return true;
}

/** Per-run verdict table in the job summary — the recorded ok/finding state
 * of the fleet even when nothing alerts (observability-before-launch). */
function writeSummary(results, findings, freshness) {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (!path) return;
  const lines = [`## Mirror watchdog`];
  lines.push("");
  lines.push("| image | mirror digest | upstream digest (tag) | verdict |");
  lines.push("| --- | --- | --- | --- |");
  for (const r of results) {
    const finding = findings.find((f) => f.kind === "mirror-drift" && f.image === r.name) ?? findings.find((f) => f.kind === "mirror-unreachable" && f.image === r.name);
    const mirror = r.mirror.error ? `HTTP ${r.mirror.error.status}` : `\`${r.mirror.tagDigest.slice(0, 23)}…\``;
    const upstream = r.upstream ? `\`${r.upstream.tagDigest.slice(0, 23)}…\`` : "—";
    lines.push(`| ${r.name} | ${mirror} | ${upstream} | ${finding ? `**${finding.kind}**` : "ok"} |`);
  }
  const stale = findings.find((f) => f.kind === "mirror-stale" || f.kind === "mirror-sync-missing");
  const syncState = freshness.workflowFound
    ? freshness.lastSuccessAtMs === null
      ? "no successful run yet"
      : `last success ${Math.round((Date.now() - freshness.lastSuccessAtMs) / 360000) / 10}h ago`
    : "workflow not found";
  lines.push("");
  lines.push(`- mirror-sync (\`${SYNC_WORKFLOW}\`): ${syncState} — ${stale ? `**${stale.kind}**` : "fresh"}`);
  lines.push(`- findings: ${findings.length === 0 ? "none" : findings.map((f) => f.kind).join(", ")}`);
  appendFileSync(path, lines.join("\n") + "\n");
}

// ---------------------------------------------------------------- main

async function gatherImage(image, drillDrift) {
  const upstream = await resolveDigests(image.upstream.registry, image.upstream.repo, image.upstream.tag);
  let mirror;
  try {
    mirror = await resolveDigests(image.mirror.registry, image.mirror.repo, image.mirror.tag);
    mirror.error = null;
  } catch (e) {
    if (e instanceof RegistryError && [401, 403, 404].includes(e.status)) {
      mirror = { error: { status: e.status } };
    } else {
      throw e;
    }
  }
  return { name: image.name, upstream, mirror, drillDrift: drillDrift === image.drillKey };
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(`mirror-watchdog: ${e.message}`);
    return 2;
  }
  console.log(`mirror-watchdog: on ${REPO}${args.dryRun ? " (dry run)" : ""}${args.drillDrift ? ` [drill-drift ${args.drillDrift}]` : ""}${args.drillStale ? " [drill-stale]" : ""}`);
  if (!REPO) {
    console.error("mirror-watchdog: GITHUB_REPOSITORY not set");
    return 2;
  }
  try {
    const results = [];
    for (const image of IMAGES) results.push(await gatherImage(image, args.drillDrift));
    if (args.verbose) {
      for (const r of results) {
        console.log(`mirror-watchdog: ${r.name}`);
        console.log(`  upstream ${r.upstream.tagDigest} (${r.upstream.entries.length} manifest(s) in set)`);
        console.log(`  ${r.mirror.error ? `mirror HTTP ${r.mirror.error.status}` : `mirror ${r.mirror.tagDigest}`}`);
      }
    }
    const freshness = await syncFreshness();
    const findings = [];
    for (const r of results) {
      findings.push(...imageFindings({ name: r.name, upstream: r.upstream, mirror: r.mirror }, { driftImage: r.drillDrift ? r.name : null }));
    }
    findings.push(...stalenessFindings({ ...freshness, thresholdMs: STALE_MAX_MS, key: dayKey() }, { drillStale: args.drillStale }));
    writeSummary(results, findings, freshness);
    const reported = await deliver(findings, { drill: Boolean(args.drillDrift || args.drillStale), drillStale: args.drillStale }, args.dryRun);
    return args.failOnFindings && reported ? 1 : 0;
  } catch (e) {
    console.error(`mirror-watchdog: operational error: ${e.message}`);
    return 2;
  }
}

const invokedAsMain =
  process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invokedAsMain) {
  process.exit(await main());
}
