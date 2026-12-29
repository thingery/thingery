// The Web Push protocol against the worked example of RFC 8291, and the rules on where the server
// may post. No database.

import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { webPushConfig } from "../src/config.js";
import {
  encryptPush,
  isPushServiceUrl,
  isValidPushTarget,
  sendWebPush,
  vapidAuthorization,
  webPushKeys,
} from "../src/notify/web-push.js";

const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  senderPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  senderPublic:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  header:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  ciphertext: "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
};
const target = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: RFC.p256dh, auth: RFC.auth };
const keys = webPushKeys(RFC.senderPrivate, "mailto:support@example.test")!;

const answering = (status: number) => vi.fn<typeof fetch>(async () => new Response(null, { status }));

describe("encryption (RFC 8291, appendix A)", () => {
  it("produces the example's exact bytes", () => {
    const body = encryptPush(target, Buffer.from(RFC.plaintext), {
      privateKey: Buffer.from(RFC.senderPrivate, "base64url"),
      salt: Buffer.from(RFC.salt, "base64url"),
    });
    expect(body.subarray(0, 86).toString("base64url")).toBe(RFC.header);
    expect(body.subarray(86).toString("base64url")).toBe(RFC.ciphertext);
  });

  it("uses a new key and salt every time", () => {
    const first = encryptPush(target, Buffer.from("x"));
    expect(first.equals(encryptPush(target, Buffer.from("x")))).toBe(false);
  });
});

describe("the server's keys", () => {
  it("derives the public key, and refuses anything that is not a key", () => {
    expect(keys.publicKey).toBe(RFC.senderPublic);
    expect(webPushKeys("short", "mailto:a@b.test")).toBeNull();
    expect(webPushKeys(Buffer.alloc(32).toString("base64url"), "mailto:a@b.test")).toBeNull();
  });

  it("is off without a key, and off without printing it when the key is wrong", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(webPushConfig({})).toBeNull();
    expect(webPushConfig({ WEB_PUSH_PRIVATE_KEY: "  " })).toBeNull();
    expect(logged).not.toHaveBeenCalled();
    expect(webPushConfig({ WEB_PUSH_PRIVATE_KEY: "not-a-key" })).toBeNull();
    expect(logged).toHaveBeenCalledOnce();
    expect(String(logged.mock.calls[0])).not.toContain("not-a-key");
    logged.mockRestore();
    expect(webPushConfig({ WEB_PUSH_PRIVATE_KEY: RFC.senderPrivate })?.publicKey).toBe(RFC.senderPublic);
  });

  it("signs a token for the push service's origin that its public key verifies", () => {
    const now = new Date("2027-01-01T00:00:00Z");
    const [, token, publicKey] = /^vapid t=(.+), k=(.+)$/.exec(vapidAuthorization(keys, target.endpoint, now))!;
    expect(publicKey).toBe(RFC.senderPublic);
    const [header, claims, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: now.getTime() / 1000 + 12 * 3600,
      sub: "mailto:support@example.test",
    });
    const valid = crypto.verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key: crypto.createPublicKey(keys.signingKey), dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    );
    expect(valid).toBe(true);
  });
});

describe("where it may post", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/abc",
    "https://wns2-par02p.notify.windows.com/w/?token=abc",
  ])("accepts %s", (url) => expect(isPushServiceUrl(url)).toBe(true));

  it.each([
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/abc",
    "https://user:pass@fcm.googleapis.com/abc",
    "https://fcm.googleapis.com.evil.test/abc",
    "https://evilpush.apple.com.test/",
    "https://notpush.apple.com/abc",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/abc",
    "not a url",
  ])("refuses %s", (url) => expect(isPushServiceUrl(url)).toBe(false));

  it("refuses keys it could not encrypt to", () => {
    expect(isValidPushTarget(target)).toBe(true);
    expect(isValidPushTarget({ ...target, auth: "AAAA" })).toBe(false);
    expect(isValidPushTarget({ ...target, p256dh: "AAAA" })).toBe(false);
    const offCurve = Buffer.alloc(65, 1);
    offCurve[0] = 4;
    expect(isValidPushTarget({ ...target, p256dh: offCurve.toString("base64url") })).toBe(false);
  });

  it("never sends to a stored address outside the list", async () => {
    const request = answering(201);
    expect(await sendWebPush(keys, { ...target, endpoint: "https://localhost/x" }, {}, request)).toBe("rejected");
    expect(request).not.toHaveBeenCalled();
  });
});

describe("the push service's answer", () => {
  it.each([
    [201, "sent"],
    [404, "gone"],
    [410, "gone"],
    [429, "retry"],
    [503, "retry"],
    [403, "rejected"],
  ])("%i → %s, without logging the device's address", async (status, result) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = answering(status);
    expect(await sendWebPush(keys, target, { title: "x" }, request)).toBe(result);
    expect(request.mock.calls[0][1]).toMatchObject({ method: "POST", redirect: "error" });
    expect(JSON.stringify(logged.mock.calls)).not.toContain("/fcm/send/abc");
    logged.mockRestore();
  });

  it("tries again when the request fails", async () => {
    const down = vi.fn<typeof fetch>(async () => Promise.reject(new Error("down")));
    expect(await sendWebPush(keys, target, {}, down)).toBe("retry");
  });
});
