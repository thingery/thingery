// The Claude Desktop bundle manifest (mcpb/manifest.json) is generated from
// the tool registry + package.json version. This fails when the registry or
// version moves without regenerating it (npm run gen:mcpb-manifest), or when
// the manifest references files that are not in the bundle. Pure metadata
// test — no DB needed. (THI-4229)

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildMcpbManifest } from "../scripts/gen-mcpb-manifest.js";

describe("mcpb bundle manifest", () => {
  const committed = JSON.parse(readFileSync("mcpb/manifest.json", "utf8"));

  it("matches the generated manifest (run `npm run gen:mcpb-manifest` after tool changes)", () => {
    expect(committed).toEqual(buildMcpbManifest());
  });

  it("tracks the package version", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(committed.version).toBe(pkg.version);
  });

  it("references only files that ship in the bundle", () => {
    expect(existsSync(`mcpb/${committed.server.entry_point}`)).toBe(true);
    expect(existsSync("mcpb/mcp-proxy.mjs")).toBe(true);
    // The icon is copied into the bundle at pack time from public assets.
    expect(existsSync("public/assets/marketplace-logo-400.png")).toBe(true);
    expect(committed.icon).toBe("icon.png");
  });

  it("declares no bundled secrets and an anonymous-capable default", () => {
    const raw = readFileSync("mcpb/manifest.json", "utf8");
    expect(raw).not.toMatch(/thg_[A-Za-z0-9]{8,}/);
    expect(raw).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
    const keyConfig = committed.user_config.THINGERY_API_KEY;
    expect(keyConfig.required).toBe(false);
    expect(keyConfig.sensitive).toBe(true);
    expect(committed.user_config.THINGERY_URL.default).toBe("https://thingery.dev/mcp");
  });

  it("registers the full default-flag tool surface as metadata", () => {
    const names = committed.tools.map((t: { name: string }) => t.name);
    expect(names.length).toBeGreaterThan(30);
    expect(names).toContain("search_items");
    expect(new Set(names).size).toBe(names.length);
  });
});
