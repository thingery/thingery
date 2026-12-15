// Secret scan for the Thingery MCPB bundle (THI-4229). Runs on the staged
// extension tree — the exact content mcpb pack zips — and fails on anything
// that looks like a credential. The bundle must ship zero secrets: auth
// happens via user_config at install time.
//
//   node scripts/check-mcpb-secrets.mjs <directory>
//
// Allowlists (documented, not secret):
// - postgres://thingery:thingery@… — the self-host demo default that appears
//   in the bundled README/CHANGELOG and dist/db.js.
// - thg_YOUR_KEY / thg_YOUR-KEY placeholders — too short to match the key
//   pattern (≥16 chars after thg_).

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const target = process.argv[2];
if (!target || !statSync(target).isDirectory()) {
  console.error("usage: node scripts/check-mcpb-secrets.mjs <directory>");
  process.exit(2);
}

// Files that must never exist in a bundle regardless of content.
const forbiddenNames = [/^\.env/, /\.pem$/i, /\.key$/i, /^id_rsa/, /credentials\.json$/i, /^\.npmrc$/i];

const patterns = [
  // `deep: true` = enforced everywhere in the bundle, including the installed
  // dependencies (they ARE the shipped payload here). Without it, the pattern
  // only runs on the authored files — kept for doc-noise patterns like DB
  // URLs that dependency READMEs legitimately contain as examples.
  { name: "thingery API key", re: /thg_[A-Za-z0-9_-]{16,}/, deep: true },
  { name: "OpenAI-style key", re: /sk-[A-Za-z0-9]{20,}/, deep: true },
  { name: "Anthropic key", re: /sk-ant-[A-Za-z0-9_-]{16,}/, deep: true },
  { name: "GitHub token", re: /gh[pousr]_[A-Za-z0-9]{20,}/, deep: true },
  { name: "GitHub fine-grained PAT", re: /github_pat_[A-Za-z0-9_]{20,}/, deep: true },
  { name: "Stripe key", re: /[sk]k_(test|live)_[A-Za-z0-9]{16,}/, deep: true },
  { name: "Stripe webhook secret", re: /whsec_[A-Za-z0-9]{16,}/, deep: true },
  { name: "AWS access key", re: /AKIA[0-9A-Z]{16}/, deep: true },
  { name: "Google API key", re: /AIza[0-9A-Za-z_-]{30,}/, deep: true },
  { name: "Slack token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/, deep: true },
  { name: "npm token", re: /npm_[A-Za-z0-9]{30,}/, deep: true },
  // Full PEM block (header + body + footer), not a lone header string —
  // libraries like jose legitimately contain the header as a format detector.
  { name: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]{100,}?-----END [A-Z ]*PRIVATE KEY-----/, deep: true },
  {
    name: "credentialed database URL",
    re: /postgres(?:ql)?:\/\/[^\s"'<>]+:[^\s"'<>]+@/,
    allow: /postgres(?:ql)?:\/\/thingery:thingery@/,
  },
];

// Text-ish files only; skip anything big (no credential lives in a minified
// 3MB map we would misread anyway) and known binary formats.
const textExt = new Set([".js", ".mjs", ".cjs", ".ts", ".json", ".md", ".txt", ".svg", ".html", ".css", ".yml", ".yaml", ".sql", ".map", ".jsonl", ""]);
const maxBytes = 3 * 1024 * 1024;

let files = 0;
const findings = [];

function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".git")) continue;
      scan(full);
      continue;
    }
    if (entry.isSymbolicLink()) continue;
    files++;
    if (forbiddenNames.some((re) => re.test(entry.name))) {
      findings.push(`${full}: forbidden file name`);
      continue;
    }
    if (!textExt.has(path.extname(entry.name).toLowerCase())) continue;
    if (statSync(full).size > maxBytes) continue;
    const content = readFileSync(full, "utf8");
    const inNodeModules = full.includes(`${path.sep}node_modules${path.sep}`);
    for (const { name, re, allow, deep } of patterns) {
      if (inNodeModules && !deep) continue;
      const matches = content.match(new RegExp(re.source, "g")) ?? [];
      for (const m of matches) {
        if (allow && allow.test(m)) continue;
        findings.push(`${full}: ${name} (${m.slice(0, 12)}…)`);
      }
    }
  }
}

scan(target);
console.log(`[secrets] scanned ${files} files in ${target}`);
if (findings.length > 0) {
  console.error(`[secrets] FAIL — ${findings.length} finding(s):`);
  for (const f of findings) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("[secrets] clean");
