import { describe, expect, it } from "vitest";
import { CONTACT_MASK, maskContactInfo } from "../src/contact-scrub.js";

describe("maskContactInfo", () => {
  it.each([
    ["Call +351 912 345 678 today", `Call ${CONTACT_MASK} today`],
    ["ana@example.com is mine", `${CONTACT_MASK} is mine`],
    ["see https://pay.example/x?y=1 ok", `see ${CONTACT_MASK} ok`],
    ["wa.me/351912345678", CONTACT_MASK],
    ["my shop is example.com", `my shop is ${CONTACT_MASK}`],
    ["I am @ana_shop there", `I am ${CONTACT_MASK} there`],
    // Full-width digits and a zero-width space are the usual ways around a plain match.
    ["９１２３４５６７８", CONTACT_MASK],
    ["912\u200B345678", CONTACT_MASK],
    ["two: 912345678 and b@c.pt", `two: ${CONTACT_MASK} and ${CONTACT_MASK}`],
  ])("covers the contact in %j", (raw, shown) => {
    expect(maskContactInfo(raw)).toBe(shown);
  });

  it.each([
    "Would you take €26? Size 42, worn twice.",
    "I can pick them up on 30.12.2026 18:30",
    "Free from 2026-12-30",
    "They look great.it works for me",
    "The WhatsApp icon is scratched ½ way",
    "Line one\n\nLine two",
  ])("leaves %j exactly as written", (raw) => {
    expect(maskContactInfo(raw)).toBe(raw);
  });
});
