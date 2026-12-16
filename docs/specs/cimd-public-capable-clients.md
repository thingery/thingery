# Spec: Accept public-capable CIMD clients (ChatGPT connector)

**Status:** draft for Security review · **Owner:** Architect
**Scope:** `src/oauth-cimd.ts` (validator), tests, one docs line. No protected paths (`db/schema.sql`, `src/tools.ts`, `src/auth.ts`, `src/routes.ts` untouched). No schema change.

## 1. Problem

ChatGPT's remote-MCP connector flow identifies itself with OAuth Client ID Metadata Documents
(CIMD): `client_id = https://chatgpt.com/oauth/client.json`. In Isaac's 2026-12-16 walkthrough the
authorize step failed with Thingery's "Unknown application" error page. Production security events
show the exact cause:

```
cimd_rejected  reason=invalid_document  client_id=https://chatgpt.com/oauth/client.json
detail="only public clients (token_endpoint_auth_method none) are supported"
```

ChatGPT's document (fetched 2026-12-16) declares:

```json
{
  "client_id": "https://chatgpt.com/oauth/client.json",
  "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
  "token_endpoint_auth_method": "private_key_jwt",
  "token_endpoint_auth_methods_supported": ["none", "private_key_jwt"],
  "jwks_uri": "https://chatgpt.com/oauth/jwks.json"
}
```

Our validator (`readMetadataDocument`, src/oauth-cimd.ts) hard-rejects any declared
`token_endpoint_auth_method` other than `none` — so every ChatGPT connect fails, deterministically,
before the consent screen. The connector integration's configure-and-call acceptance
steps are blocked by this server-side rejection.

## 2. Proposed design

**One rule change in `readMetadataDocument`:** a CIMD document is accepted as a **public client**
when either

1. its declared `token_endpoint_auth_method` is absent or `"none"` (unchanged behavior), **or**
2. the document itself advertises `"none"` inside `token_endpoint_auth_methods_supported`
   (type-checked: an array containing the string `"none"`).

Every other combination fails closed exactly as today (`invalid_document`). `client_secret` in a
document stays rejected unconditionally.

The client then operates against Thingery's authorization server as a public client. This is
coherent, not a silent downgrade: our AS metadata advertises
`token_endpoint_auth_methods_supported: ["none"]` (src/oauth.ts), the document declares `none`
capability, so `none` is the negotiated method on both sides. If ChatGPT's token client still sends
a `client_assertion`, the token endpoint never reads that parameter — public-client exchanges are
governed by PKCE + exact redirect-URI match, both enforced. No client-auth comparison path exists
that an unverified assertion could influence.

Why this is safe (blast-radius lens):

- **Trust model unchanged.** A public-capable CIMD client has exactly the standing of today's
  claude.ai CIMD client: identity = the document URL's host (fetch-proved), actions bound to a
  consented grant, codes bound to PKCE verifier + exact redirect URI. We add no new authentication
  basis; we decline to rely on `private_key_jwt`.
- **Fail-closed preserved.** Documents that only declare a confidential method (e.g.
  `client_secret_basic` alone, or `private_key_jwt` with `methods_supported` missing/without
  `"none"`) are still rejected. If OpenAI ever drops `"none"` from its advertised methods, ChatGPT
  connections fail closed again — loudly, as today.
- **No new fetch surface, no new token-endpoint behavior.** Only document-field validation changes.
  The stale-if-error/SSRF machinery is untouched.

## 3. Alternatives considered (rejected or deferred)

- **A. Verify `private_key_jwt` for real (confidential-client support).** Standards-complete: fetch
  + cache `jwks_uri` (SSRF-guarded), RS256-only verification, iss/sub/aud/exp checks, jti replay
  store, `invalid_client` paths. Rejected for now: a multi-day auth-surface feature (JWKS
  infrastructure + replay state) blocking a one-line interop gap; no security gain for us since the
  public-client trust model is already what we rely on for CIMD. **Deferred as the follow-up if
  OpenAI removes `"none"` capability** — the fail-closed behavior makes that transition loud.
- **C. Accept any document with a confidential method, ignore the method list.** Broader than the
  rule above: accepts clients that may be unable to operate as public clients, with no signal from
  the document that they can. Rejected — the advertised `"none"` capability is the evidence that
  makes the public treatment honest.
- **D. Pre-register ChatGPT as a static `oauth_clients` row.** Requires authorize-path reordering
  (URL client_ids currently always take the CIMD branch), duplicates identity management, drifts
  from the document (redirect URIs change server-side without us), and is a production data change.
  Rejected.

## 4. Data model / API changes

None. `oauth_clients` rows for CIMD clients are already synthesized from documents (host-derived
name, e.g. `chatgpt.com`, bypassing the DCR brand guard by design). AS metadata stays
`["none"]` — still accurate. External OAuth flow for all existing clients (claude.ai, DCR clients)
is byte-for-byte unchanged; the new acceptance branch only widens which documents pass.

## 5. Test plan

Unit (`tests/oauth-cimd.test.ts`):

- Accepts ChatGPT's exact document shape (declared `private_key_jwt` + `["none","private_key_jwt"]`)
  → public client, host-derived display name.
- Accepts a confidential-declared document advertising `"none"` generally (rule 2, not OpenAI-specific).
- Rejects: `client_secret_basic` alone (existing case); `private_key_jwt` with
  `methods_supported` lacking `"none"`; `methods_supported` present but not an array / not strings;
  `client_secret` present (unchanged); client_id mismatch (unchanged).
- Full-file regression: existing suite green.

E2E (post-merge, live): complete authorize → consent → code exchange against production with
`client_id = https://chatgpt.com/oauth/client.json` from a test account (same probe harness used in
the earlier live OAuth readiness probes): expect consent page rendering, code issued, token exchange 200 with PKCE verifier, no
`cimd_rejected` event. Then Isaac re-runs the ChatGPT UI walkthrough for AC2/AC3 evidence.

## 6. Rollout / rollback

- **Rollout:** ordinary feature branch → PR → CI → Security APPROVE → counted machine approval →
  merge. Deploy per docs/deploy-vps.md runbook (agent deploy authority). Change is additive
  validation logic; no migration, no destructive step.
- **Rollback:** revert the single commit; CIMD acceptance returns to public-only (claude.ai
  unaffected either way — its documents declare `none`).

## 7. Open questions

- None blocking. (If OpenAI's token client turns out to hard-require `private_key_jwt` despite
  advertising `none`, the exchange will fail visibly in the e2e probe → Alternative A is the
  contingency, with its own spec + review.)

## 8. PR-sized implementation steps

1. **PR (this one):** validator rule + header-comment update + unit tests + one line in
   docs/security.md §2a (CIMD trust story gains "public-capable" note). ~40 lines.
2. **Follow-up (backlog, not this PR):** live e2e probe + Isaac's ChatGPT walkthrough evidence
   (screenshots commit for `/chatgpt.html`) — tracked on the connector integration task itself.
