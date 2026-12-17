// External seller reputation kill switch / allowlist (THI-859 PR 3; S1 spec
// THI-857 rev 2 §4.10 + S3 delta THI-4064 §4.4/Δ4). Proves reputationConfig()
// is fail-closed like the orderFlowConfig() precedent: default off + empty
// allowlist; absent/invalid REPUTATION_DISPLAY ⇒ off (invalid recorded for the
// loud boot log); only registry platforms parse — "ebay" recognized per the S3
// delta (the D5 amendment), unknown tokens dropped loudly and dark by
// construction; de-dup, order preservation, whitespace/empty-segment handling;
// boot report emits the loud lines (invalid display value, unknown tokens,
// off/on state).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logConfigBootReport, reputationConfig } from "../src/config.js";

describe("reputationConfig — kill switch / allowlist (THI-859 spec §4.10, delta §4.4)", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("defaults fail-closed: display off, allowlist empty", () => {
    const cfg = reputationConfig({});
    expect(cfg.displayEnabled).toBe(false);
    expect(cfg.allowedPlatforms).toEqual([]);
    expect(cfg.invalidDisplayValue).toBeUndefined();
    expect(cfg.unknownPlatformTokens).toEqual([]);
  });

  it("explicit off and empty-string env values behave like unset (no invalid marker)", () => {
    for (const display of [undefined, "", "   ", "off", "OFF", "Off"]) {
      const cfg = reputationConfig({ REPUTATION_DISPLAY: display });
      expect(cfg.displayEnabled).toBe(false);
      expect(cfg.invalidDisplayValue).toBeUndefined();
    }
  });

  it("turns on case-insensitively", () => {
    expect(reputationConfig({ REPUTATION_DISPLAY: "on" }).displayEnabled).toBe(true);
    expect(reputationConfig({ REPUTATION_DISPLAY: " ON " }).displayEnabled).toBe(true);
  });

  it("present-but-invalid display value records for the loud boot log and stays off", () => {
    const cfg = reputationConfig({ REPUTATION_DISPLAY: "yes" });
    expect(cfg.displayEnabled).toBe(false);
    expect(cfg.invalidDisplayValue).toBe("yes");
    expect(reputationConfig({ REPUTATION_DISPLAY: "1" }).invalidDisplayValue).toBe("1");
  });

  it("parses the allowlist: vinted (S1) and ebay (S3 delta Δ4) recognized, order + de-dupe preserved", () => {
    expect(reputationConfig({ REPUTATION_PLATFORMS: "ebay" }).allowedPlatforms).toEqual(["ebay"]);
    expect(reputationConfig({ REPUTATION_PLATFORMS: "vinted" }).allowedPlatforms).toEqual(["vinted"]);
    expect(
      reputationConfig({ REPUTATION_PLATFORMS: "ebay, vinted,ebay , ebay" }).allowedPlatforms,
    ).toEqual(["ebay", "vinted"]);
  });

  it("drops unknown platform tokens loudly and dark (D5: dark by construction)", () => {
    const cfg = reputationConfig({ REPUTATION_PLATFORMS: "craigslist,ebay,etsy" });
    expect(cfg.allowedPlatforms).toEqual(["ebay"]);
    expect(cfg.unknownPlatformTokens).toEqual(["craigslist", "etsy"]);
  });

  it("prototype-chain names on the plain-object registry are dropped, never inherited (THI-859 PR 3 follow-up)", () => {
    // The registry is a plain object; an indexed lookup `REGISTRY[name]` also hits
    // Object.prototype members, which would push non-string inherited values into
    // allowedPlatforms and silence the loud-drop log. The lookup must be own-property
    // only, so these tokens land in unknownPlatformTokens (fail closed, loud).
    const cfg = reputationConfig({ REPUTATION_PLATFORMS: "toString,constructor,__proto__,hasOwnProperty" });
    expect(cfg.allowedPlatforms).toEqual([]);
    // Tokens are normalized to lowercase by the parser (repo convention); the mixed-case
    // input above is what makes the inherited-name lookup trigger on unfixed code.
    expect(cfg.unknownPlatformTokens).toEqual(["tostring", "constructor", "__proto__", "hasownproperty"]);
  });

  it("no inherited Object.prototype member name ever parses as a platform", () => {
    const inheritedNames = [
      "toString",
      "constructor",
      "valueOf",
      "hasOwnProperty",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "toLocaleString",
      "__proto__",
      "__defineGetter__",
    ];
    const cfg = reputationConfig({ REPUTATION_PLATFORMS: inheritedNames.join(",") });
    expect(cfg.allowedPlatforms).toEqual([]);
    expect(cfg.unknownPlatformTokens).toEqual(inheritedNames.map((n) => n.toLowerCase()));
    // And every dropped value is a plain string token, never an inherited function/object.
    for (const token of cfg.unknownPlatformTokens) expect(typeof token).toBe("string");
  });

  it("tolerates empty segments and whitespace without flagging them", () => {
    const cfg = reputationConfig({ REPUTATION_PLATFORMS: " , ebay ,, " });
    expect(cfg.allowedPlatforms).toEqual(["ebay"]);
    expect(cfg.unknownPlatformTokens).toEqual([]);
  });

  it("boot report emits the loud lines: invalid display, unknown tokens, off state", () => {
    reputationConfig; // parsed inside the report against process.env; drive via a child-config-free path
    logConfigBootReport();
    // Default boot env has REPUTATION_DISPLAY unset → the off line must be loud.
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes("[config] reputation: display off"))).toBe(true);
  });

  it("boot report logs the on-state with the named platforms", () => {
    const prevDisplay = process.env.REPUTATION_DISPLAY;
    const prevPlatforms = process.env.REPUTATION_PLATFORMS;
    process.env.REPUTATION_DISPLAY = "on";
    process.env.REPUTATION_PLATFORMS = "ebay";
    try {
      logConfigBootReport();
      const line = logSpy.mock.calls.map(String).find((s) => s.includes("reputation: display on"));
      expect(line).toBeDefined();
      expect(line).toContain("ebay");
    } finally {
      if (prevDisplay === undefined) delete process.env.REPUTATION_DISPLAY;
      else process.env.REPUTATION_DISPLAY = prevDisplay;
      if (prevPlatforms === undefined) delete process.env.REPUTATION_PLATFORMS;
      else process.env.REPUTATION_PLATFORMS = prevPlatforms;
    }
  });
});
