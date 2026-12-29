// Prints a new WEB_PUSH_PRIVATE_KEY (docs/specs/push-notifications.md). It is a secret: send it
// straight to the deployment's .env, not to a terminal someone else can see.
import crypto from "node:crypto";

const ecdh = crypto.createECDH("prime256v1");
ecdh.generateKeys();
// A key can start with zero bytes, which getPrivateKey() drops.
console.log(Buffer.from(ecdh.getPrivateKey("hex").padStart(64, "0"), "hex").toString("base64url"));
