// THI-4759 — external listing `description` columns are plain text only.
// The raw payload (with any HTML) is retained in `raw` JSONB (THI-4574 spec
// §2); normalized descriptions go through plainText() at the adapter.
import { describe, expect, it } from "vitest";
import { plainText } from "../src/external/html.js";

describe("plainText — allow-nothing HTML stripping (THI-4759)", () => {
  it("strips the Reverb-style seller copy markers (prod case: <p>/<b>/<strong>)", () => {
    expect(plainText("<p>Excellent shape, <b>played at home</b> only. <strong>Comes with OHSC.</strong></p>")).toBe(
      "Excellent shape, played at home only. Comes with OHSC.",
    );
  });

  it("drops script/style tags with their position marked by a single space — no markup survives", () => {
    const out = plainText("Nice <script>alert('x')</script>guitar<br/>with <img src=\"https://x/y.jpg\" alt=\"p\">photo");
    expect(out).not.toContain("<");
    expect(out).not.toContain(">");
    expect(out).toContain("alert"); // text content is kept; only markup is removed
    expect(out).toBe("Nice alert('x') guitar\nwith photo");
  });

  it("decodes the common named entities", () => {
    expect(plainText("Fender &amp; Co &quot;Mint&quot; &lt;sold&gt; it&#39;s M&#233;xico")).toBe(
      "Fender & Co \"Mint\" <sold> it's México",
    );
  });

  it("keeps paragraph breaks: block tags and <br> become newlines, blank runs capped (THI-4765)", () => {
    expect(plainText("<p>First para</p>\n<p>Second <b>para</b></p>\nthird line")).toBe(
      "First para\nSecond para\nthird line",
    );
    expect(plainText("<p>First para</p><p>Second para</p>")).toBe("First para\nSecond para");
    expect(plainText("line1<br>line2")).toBe("line1\nline2");
    expect(plainText("line1<br><br>line2")).toBe("line1\n\nline2"); // double break = paragraph gap
    expect(plainText("<p>\n  Line one\n  <br>  line two\n</p>\n")).toBe("Line one\nline two");
  });

  it("returns empty string for non-string and empty inputs (adapter maps '' → undefined)", () => {
    expect(plainText(undefined)).toBe("");
    expect(plainText(null)).toBe("");
    expect(plainText(42)).toBe("");
    expect(plainText("")).toBe("");
    expect(plainText("<p></p>")).toBe("");
  });

  it("does not double-decode: &amp;lt; stays as the literal text &lt;", () => {
    expect(plainText("&amp;lt;tag&amp;gt;")).toBe("&lt;tag&gt;");
  });

  it("rejects control-character and out-of-range numeric entities", () => {
    expect(plainText("a&#0;b&#x7f;c&#999999999999;d")).toBe("a b c d");
  });
});
