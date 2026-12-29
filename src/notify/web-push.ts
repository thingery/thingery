// The Web Push protocol: message encryption (RFC 8291, aes128gcm), the server's signature
// (VAPID, RFC 8292) and the request to the browser maker's push service (RFC 8030). Built on
// node:crypto; tests/notify-web-push.test.ts checks it against the RFC's own worked example.

import crypto from "node:crypto";

export interface WebPushKeys {
  /** Uncompressed P-256 point, base64url. Browsers need it to subscribe; it is not a secret. */
  publicKey: string;
  signingKey: crypto.KeyObject;
  /** A contact the push service can reach, `mailto:` or `https:`. */
  subject: string;
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** `gone`: the browser dropped the subscription. `rejected`: sending it again cannot help. */
export type PushResult = "sent" | "gone" | "rejected" | "retry";

const base64url = (value: string) => Buffer.from(value, "base64url");

/** Reads the private key (32 bytes, base64url) and derives the public one. Null when invalid. */
export function webPushKeys(privateKey: string, subject: string): WebPushKeys | null {
  try {
    const secret = base64url(privateKey);
    if (secret.length !== 32) return null;
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(secret);
    const point = ecdh.getPublicKey();
    const signingKey = crypto.createPrivateKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        d: secret.toString("base64url"),
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33).toString("base64url"),
      },
    });
    return { publicKey: point.toString("base64url"), signingKey, subject };
  } catch {
    return null;
  }
}

// The server posts to an address the client supplies, so only the browser makers' own push
// services are accepted: anything else would let an account aim requests at internal hosts.
const PUSH_SERVICES = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge on Android, Samsung Internet, Brave, Opera
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, // Firefox
  /^([a-z0-9-]+\.)*push\.apple\.com$/, // Safari and every browser on iPhone
  /^([a-z0-9-]+\.)*notify\.windows\.com$/, // Edge
];

export function isPushServiceUrl(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    PUSH_SERVICES.some((host) => host.test(url.hostname))
  );
}

/** Whether the browser's keys can be encrypted to: a real curve point and a 16-byte secret. */
export function isValidPushTarget({ endpoint, p256dh, auth }: PushTarget): boolean {
  if (!isPushServiceUrl(endpoint) || base64url(auth).length !== 16) return false;
  const point = base64url(p256dh);
  if (point.length !== 65 || point[0] !== 4) return false;
  try {
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.generateKeys();
    ecdh.computeSecret(point);
    return true;
  } catch {
    return false;
  }
}

const RECORD_SIZE = 4096;

/** One encrypted record. `fixed` exists for the RFC's test example only. */
export function encryptPush(
  target: Pick<PushTarget, "p256dh" | "auth">,
  plaintext: Buffer,
  fixed?: { privateKey: Buffer; salt: Buffer },
): Buffer {
  const receiver = base64url(target.p256dh);
  const ecdh = crypto.createECDH("prime256v1");
  if (fixed) ecdh.setPrivateKey(fixed.privateKey);
  else ecdh.generateKeys();
  const sender = ecdh.getPublicKey();
  const salt = fixed?.salt ?? crypto.randomBytes(16);
  const derive = (ikm: Buffer, saltBytes: Buffer, info: Buffer, length: number) =>
    Buffer.from(crypto.hkdfSync("sha256", ikm, saltBytes, info, length));

  const ikm = derive(
    ecdh.computeSecret(receiver),
    base64url(target.auth),
    Buffer.concat([Buffer.from("WebPush: info\0"), receiver, sender]),
    32,
  );
  const key = derive(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = derive(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = crypto.createCipheriv("aes-128-gcm", key, nonce);
  // 0x02 marks the last record.
  const body = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  salt.copy(header);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(sender.length, 20);
  return Buffer.concat([header, sender, body]);
}

const TOKEN_LIFETIME_SECONDS = 12 * 3600; // Push services refuse more than 24 h.

/** The Authorization header that proves which server is sending. */
export function vapidAuthorization(keys: WebPushKeys, endpoint: string, now: Date): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(now.getTime() / 1000) + TOKEN_LIFETIME_SECONDS,
    sub: keys.subject,
  };
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part(claims)}`;
  const signature = crypto
    .sign("sha256", Buffer.from(unsigned), { key: keys.signingKey, dsaEncoding: "ieee-p1363" })
    .toString("base64url");
  return `vapid t=${unsigned}.${signature}, k=${keys.publicKey}`;
}

/** How long the push service keeps a notification for a device that is off. */
const TTL_SECONDS = 24 * 3600;
const TIMEOUT_MS = 10_000;

export async function sendWebPush(
  keys: WebPushKeys,
  target: PushTarget,
  message: object,
  fetchImplementation: typeof fetch = fetch,
): Promise<PushResult> {
  // Checked again at the moment of use: the stored address must never widen where we post.
  if (!isPushServiceUrl(target.endpoint)) return "rejected";
  let status: number;
  try {
    const response = await fetchImplementation(target.endpoint, {
      method: "POST",
      headers: {
        authorization: vapidAuthorization(keys, target.endpoint, new Date()),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(TTL_SECONDS),
        urgency: "high",
      },
      body: new Uint8Array(encryptPush(target, Buffer.from(JSON.stringify(message)))),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = response.status;
    await response.body?.cancel();
  } catch {
    return "retry";
  }
  if (status >= 200 && status < 300) return "sent";
  if (status === 404 || status === 410) return "gone";
  if (status === 429 || status >= 500) return "retry";
  // The endpoint identifies a person's device, so only the service's host is logged.
  console.error(`[notify-push] ${new URL(target.endpoint).host} answered ${status}`);
  return "rejected";
}
