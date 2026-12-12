// PayPal direct payments — P3-a config slice (THI-3706 P2 spec §5.4 + the
// pure module from §5.2; tests per §9 P3-a). Pure — no DB, no network.
//
// Covers: PAYPAL_DIRECT_ENABLED parse matrix, PAYPAL_SELLER_COUNTRIES
// country-list matrix (+ fail-closed error assertions), the exact specced
// boot-log lines, the paypalDirectOrderability truth table with each ∧ term
// isolated, flag-on + empty-list inertness, and the paypal.me link shape.

import { afterEach, describe, expect, it, vi } from "vitest";
import { orderFlowConfig, logConfigBootReport } from "../src/config.js";
import {
  PAYPAL_ME_USERNAME_RE,
  paypalDirectOrderability,
  paypalMeLink,
  type PaypalDirectConfig,
  type PaypalDirectOrderInput,
} from "../src/paypal-direct.js";

const KEYS = ["PAYPAL_DIRECT_ENABLED", "PAYPAL_SELLER_COUNTRIES"] as const;

afterEach(() => {
  for (const k of KEYS) delete process.env[k];
  vi.restoreAllMocks();
});

describe("PAYPAL_DIRECT_ENABLED parse matrix (§9 P3-a)", () => {
  it("unset / 0 / junk / empty → off", () => {
    // unset
    expect(orderFlowConfig().paypalDirectEnabled).toBe(false);
    for (const bad of ["0", "false", "FALSE", "yes", "on", "junk", "", "   "]) {
      process.env.PAYPAL_DIRECT_ENABLED = bad;
      expect(orderFlowConfig().paypalDirectEnabled, `value ${JSON.stringify(bad)} must parse OFF`).toBe(false);
    }
  });

  it("1 / true / TRUE / True → on (case-insensitive, SELLER_MANUAL_PAYOUTS parse)", () => {
    for (const good of ["1", "true", "TRUE", "True", "tRuE"]) {
      process.env.PAYPAL_DIRECT_ENABLED = good;
      expect(orderFlowConfig().paypalDirectEnabled, `value ${JSON.stringify(good)} must parse ON`).toBe(true);
    }
  });
});

describe("PAYPAL_SELLER_COUNTRIES parse matrix (§9 P3-a)", () => {
  it("unset / empty → empty set (INERT, not unrestricted — never null)", () => {
    expect(orderFlowConfig().paypalSellerCountries.size).toBe(0);
    process.env.PAYPAL_SELLER_COUNTRIES = "";
    expect(orderFlowConfig().paypalSellerCountries.size).toBe(0);
    process.env.PAYPAL_SELLER_COUNTRIES = "  ,  ";
    expect(orderFlowConfig().paypalSellerCountries.size).toBe(0);
  });

  it("IT / it / ' IT ' → exactly {IT} (trim + uppercase)", () => {
    for (const raw of ["IT", "it", "  IT  ", " it "]) {
      process.env.PAYPAL_SELLER_COUNTRIES = raw;
      expect([...orderFlowConfig().paypalSellerCountries], `list ${JSON.stringify(raw)}`).toEqual(["IT"]);
    }
  });

  it("IT,FR → exactly {IT, FR}", () => {
    process.env.PAYPAL_SELLER_COUNTRIES = "IT,FR";
    expect([...orderFlowConfig().paypalSellerCountries].sort()).toEqual(["FR", "IT"]);
  });

  it("IT,XX → IT kept, XX dropped WITH a boot error naming the token (fail-closed)", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.env.PAYPAL_SELLER_COUNTRIES = "IT,XX";
      const cfg = orderFlowConfig();
      expect([...cfg.paypalSellerCountries]).toEqual(["IT"]);
      expect(
        err.mock.calls.some((args) => args.join(" ").includes("PAYPAL_SELLER_COUNTRIES entry \u0022XX\u0022")),
      ).toBe(true);
    } finally {
      err.mockRestore();
    }
  });

  it("IT,IT → deduped to exactly {IT}", () => {
    process.env.PAYPAL_SELLER_COUNTRIES = "IT,IT,it";
    expect([...orderFlowConfig().paypalSellerCountries]).toEqual(["IT"]);
  });

  it("XX only → empty set + boot error (invalid tokens never widen the list)", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.env.PAYPAL_SELLER_COUNTRIES = "XX,NLD";
      const cfg = orderFlowConfig();
      expect(cfg.paypalSellerCountries.size).toBe(0);
      expect(err.mock.calls.length).toBe(2);
    } finally {
      err.mockRestore();
    }
  });

  it("invalid tokens are boot errors even with the flag off (parse is unconditional)", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.env.PAYPAL_SELLER_COUNTRIES = "XX";
      orderFlowConfig();
      expect(err.mock.calls.some((args) => args.join(" ").includes("PAYPAL_SELLER_COUNTRIES"))).toBe(true);
    } finally {
      err.mockRestore();
    }
  });
});

describe("paypal_direct boot logs (§5.4 exact lines)", () => {
  it("flag off → '[config] paypal_direct: disabled (default)'", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logConfigBootReport();
      expect(log.mock.calls.some((args) => args[0] === "[config] paypal_direct: disabled (default)")).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it("flag on + IT → '[config] paypal_direct: enabled, seller countries: IT'", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      process.env.PAYPAL_DIRECT_ENABLED = "true";
      process.env.PAYPAL_SELLER_COUNTRIES = "IT";
      logConfigBootReport();
      expect(
        log.mock.calls.some((args) => args[0] === "[config] paypal_direct: enabled, seller countries: IT"),
      ).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it("flag on + IT,FR → sorted comma list in the enabled line", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      process.env.PAYPAL_DIRECT_ENABLED = "1";
      process.env.PAYPAL_SELLER_COUNTRIES = "IT,FR";
      logConfigBootReport();
      expect(
        log.mock.calls.some((args) => args[0] === "[config] paypal_direct: enabled, seller countries: FR,IT"),
      ).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it("flag on + empty list → the exact inert warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      process.env.PAYPAL_DIRECT_ENABLED = "true";
      logConfigBootReport();
      expect(
        warn.mock.calls.some(
          (args) =>
            args[0] ===
            "[config] paypal_direct: enabled but PAYPAL_SELLER_COUNTRIES empty — inert; add countries to enable",
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

// --- Pure predicate (src/paypal-direct.ts, §5.2/§5.4) -----------------------

function cfg(partial: Partial<PaypalDirectConfig>): PaypalDirectConfig {
  return { paypalDirectEnabled: true, paypalSellerCountries: new Set(["IT"]), ...partial };
}

function order(partial: Partial<PaypalDirectOrderInput>): PaypalDirectOrderInput {
  return {
    paypalCountry: "IT",
    username: "somebody",
    attestedAt: new Date("2026-12-12T00:00:00Z"),
    currency: "EUR",
    ...partial,
  };
}

describe("paypalDirectOrderability truth table (§9 P3-a: each ∧ term isolated)", () => {
  it("all terms true → true", () => {
    expect(paypalDirectOrderability(cfg({}), order({}))).toBe(true);
  });

  it("flag off ⇒ false for a fully eligible seller (kill switch)", () => {
    expect(paypalDirectOrderability(cfg({ paypalDirectEnabled: false }), order({}))).toBe(false);
  });

  it("username absent/empty ⇒ false", () => {
    expect(paypalDirectOrderability(cfg({}), order({ username: null }))).toBe(false);
    expect(paypalDirectOrderability(cfg({}), order({ username: undefined }))).toBe(false);
    expect(paypalDirectOrderability(cfg({}), order({ username: "" }))).toBe(false);
  });

  it("attestation missing ⇒ false (attestedAt != null term)", () => {
    expect(paypalDirectOrderability(cfg({}), order({ attestedAt: null }))).toBe(false);
    expect(paypalDirectOrderability(cfg({}), order({ attestedAt: undefined }))).toBe(false);
  });

  it("country unset or outside the allowlist ⇒ false", () => {
    expect(paypalDirectOrderability(cfg({}), order({ paypalCountry: null }))).toBe(false);
    expect(paypalDirectOrderability(cfg({}), order({ paypalCountry: "DE" }))).toBe(false);
    expect(paypalDirectOrderability(cfg({}), order({ paypalCountry: "XX" }))).toBe(false);
  });

  it("non-EUR currency ⇒ false (strict equality, EUR-only is P2 scope)", () => {
    expect(paypalDirectOrderability(cfg({}), order({ currency: "USD" }))).toBe(false);
    expect(paypalDirectOrderability(cfg({}), order({ currency: "eur" }))).toBe(false);
    expect(paypalDirectOrderability(cfg({}), order({ currency: null }))).toBe(false);
  });
});

describe("inertness: flag on + empty enablement list ⇒ predicate false everywhere", () => {
  const inert = cfg({ paypalSellerCountries: new Set() });
  it("no country — not even an allowlisted-looking one — gets the arm", () => {
    for (const country of ["IT", "DE", "GB", "US"]) {
      expect(paypalDirectOrderability(inert, order({ paypalCountry: country }))).toBe(false);
    }
  });
});

describe("paypalMeLink shape (§9 P3-a: dot notation, 2 decimals, EUR suffix)", () => {
  it("5 cents → 0.05EUR", () => {
    expect(paypalMeLink("somebody", 5)).toBe("https://paypal.me/somebody/0.05EUR");
  });

  it("1234567 cents → 12345.67EUR", () => {
    expect(paypalMeLink("somebody", 1234567)).toBe("https://paypal.me/somebody/12345.67EUR");
  });

  it("zero → 0.00EUR; whole euros keep two decimals", () => {
    expect(paypalMeLink("somebody", 0)).toBe("https://paypal.me/somebody/0.00EUR");
    expect(paypalMeLink("somebody", 100)).toBe("https://paypal.me/somebody/1.00EUR");
  });

  it("the stored handle rides the link verbatim (case preserved, no rewriting)", () => {
    expect(paypalMeLink("MyHandle", 2500)).toBe("https://paypal.me/MyHandle/25.00EUR");
  });

  it("always ends in EUR with exactly two decimals", () => {
    for (const cents of [1, 99, 100, 12345, 999999999]) {
      const m = paypalMeLink("u", cents).match(/^https:\/\/paypal\.me\/u\/(\d+\.\d{2})EUR$/);
      expect(m, `cents ${cents}`).not.toBeNull();
      expect(m![1]).toBe((cents / 100).toFixed(2));
    }
  });
});

describe("PAYPAL_ME_USERNAME_RE (PayPal charset — write-time gate, URL-safety pin)", () => {
  it("accepts 1–20 ASCII letters/digits", () => {
    expect(PAYPAL_ME_USERNAME_RE.test("a")).toBe(true);
    expect(PAYPAL_ME_USERNAME_RE.test("Z9")).toBe(true);
    expect(PAYPAL_ME_USERNAME_RE.test("12345678901234567890")).toBe(true);
    expect(PAYPAL_ME_USERNAME_RE.test("abcdefghijabcdefghij")).toBe(true); // exactly 20
  });

  it("rejects empty, 21 chars, spaces, symbols and non-ASCII", () => {
    expect(PAYPAL_ME_USERNAME_RE.test("")).toBe(false);
    expect(PAYPAL_ME_USERNAME_RE.test("abcdefghijabcdefghija")).toBe(false); // 21
    expect(PAYPAL_ME_USERNAME_RE.test("has space")).toBe(false);
    expect(PAYPAL_ME_USERNAME_RE.test("user.name")).toBe(false);
    expect(PAYPAL_ME_USERNAME_RE.test("user-name")).toBe(false);
    expect(PAYPAL_ME_USERNAME_RE.test("user/name")).toBe(false);
    expect(PAYPAL_ME_USERNAME_RE.test("café")).toBe(false);
    expect(PAYPAL_ME_USERNAME_RE.test("用户")).toBe(false);
  });
});
