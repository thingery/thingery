// The Claude Desktop bundle manifest (mcpb/manifest.json) must not drift from
// the repo it ships. Mirrors the docs:tools contract: version is released in
// lockstep with package.json, and the tools array is generated from the live
// tool registry (npm run gen:mcpb-tools). Pure registration test — no DB.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { collectTools } from "../scripts/gen-tool-docs.js";
import { mcpbTools } from "../scripts/gen-mcpb-tools.js";

const manifest = JSON.parse(readFileSync(new URL("../mcpb/manifest.json", import.meta.url), "utf8"));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

describe("mcpb manifest", () => {
  it("tracks the package version (release chore bumps both)", () => {
    expect(manifest.version).toBe(pkg.version);
  });

  it("declares the local stdio server entry point", () => {
    expect(manifest.manifest_version).toBe("0.3");
    expect(manifest.name).toBe("thingery");
    expect(manifest.server.type).toBe("node");
    expect(manifest.server.entry_point).toBe("mcp.js");
    expect(manifest.server.mcp_config.command).toBe("node");
    expect(manifest.server.mcp_config.args).toContain("${__dirname}/mcp.js");
  });

  it("ships no secrets: auth comes from user_config at install time", () => {
    expect(manifest.user_config.DATABASE_URL.required).toBe(true);
    expect(manifest.user_config.THINGERY_API_KEY.required).toBe(false);
    expect(manifest.user_config.THINGERY_API_KEY.sensitive).toBe(true);
    expect(manifest.server.mcp_config.env.DATABASE_URL).toBe("${user_config.DATABASE_URL}");
    expect(manifest.server.mcp_config.env.THINGERY_API_KEY).toBe("${user_config.THINGERY_API_KEY}");
  });

  it("matches the tool registry exactly (run npm run gen:mcpb-tools after registry changes)", () => {
    expect(manifest.tools).toEqual(mcpbTools());
    expect(manifest.tools.map((t) => t.name)).toEqual([...collectTools().keys()]);
  });

  it("advertises the seller-surface minimum a Claude user expects", () => {
    const names = manifest.tools.map((t) => t.name);
    expect(names).toContain("search_items");
    expect(names).toContain("get_item");
    expect(names).toContain("describe_category");
  });
});
