// The production compose file passes env to the app one variable at a time, so
// a sign-in flag missing there never reaches the container even when it is set.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const compose = readFileSync(new URL("../docker-compose.prod.yml", import.meta.url), "utf8");

const authEnvNames = [
  "AUTH_EMAIL_CODE_ENABLED",
  "AUTH_PASSKEYS_ENABLED",
  "WEBAUTHN_RP_ID",
  "WEBAUTHN_ORIGIN",
];

describe("docker-compose.prod.yml sign-in env", () => {
  it.each(authEnvNames)("passes %s through to the app, empty by default", (name) => {
    expect(compose).toContain(`      ${name}: \${${name}:-}\n`);
  });
});
