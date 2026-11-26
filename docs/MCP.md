# MCP endpoint for external ChatGPT

Package `@aicommander/mcp`. Status: implemented and tested locally against the official MCP SDK client. **Not yet tested against ChatGPT itself**: that needs the endpoint on a public HTTPS hostname.

## What it serves

| Path | Purpose |
|---|---|
| `/.well-known/oauth-protected-resource[/mcp]` | RFC 9728 resource metadata (resource = `<base>/mcp`) |
| `/.well-known/oauth-authorization-server` | RFC 8414 metadata, S256 only |
| `/register` | Dynamic client registration (redirect URIs must be on the allowlist; default ChatGPT's two callback forms) |
| `/authorize` → `/oauth/consent` | Owner must be logged in (backend session) and press Approve on a server-rendered page |
| `/token`, `/revoke` | Code + PKCE exchange, rotating refresh tokens, revocation |
| `POST /mcp` | Streamable HTTP, stateless, JSON responses, bearer token bound to `<base>/mcp` |

Tools (all `readOnlyHint: true`, scope `commander:read`): `list_projects`, `get_project`, `list_sessions`, `get_conversation`, `get_project_document`.
Write tool `append_session_message` (scope `commander:write`) exists but is **off** unless `enableWriteTools: true`; even then the token only gets the scope if the client asked for it and the owner approved. Writes are idempotent with `idempotencyKey`, attributed to `external/mcp:<client_id>`, and refused for archived projects and closed sessions.

## Security properties (tested)

- No client secret, access token, refresh token or code is stored. Client secrets are HMAC(signingKey, client_id); tokens are kept as SHA-256. `system/mcp/oauth.json` is 0600 and written atomically before a token is returned.
- PKCE required; codes single-use, 60 s, bound to client and redirect URI; tokens bound to resource; foreign `resource` refused.
- Refresh rotation with token families (`<grantId>.<random>`): replaying any rotated refresh token, however old, revokes the whole grant.
- Consent: per-request CSRF token, same owner on GET and POST, cross-site Origin refused, CSP without scripts, `frame-ancestors 'none'`, escaped client name.
- Host header must equal the configured public host (421 otherwise). Rate limits on registration, consent and `/mcp`. Open registration is capped (stale unused clients are reclaimed after an hour).
- Tool output wrapped in `Observed` (source, observedAt, freshness); message and document content labeled untrusted. Audit callback gets one event per decision and tool call, never tokens or message text.

## Mounting in the backend

```ts
const mcp = await createMcpEndpoint(store, {
  publicBaseUrl: new URL("https://commander.example.com"),
  signingKey,                                    // ≥32 bytes from the secret store, not the data volume
  ownerAuth: (req) => sessions.ownerFrom(req),   // backend's real login
  loginUrl: (returnTo) => `/login?return=${encodeURIComponent(returnTo)}`,
  audit: (e) => auditLog.append(e),
});
app.use(mcp.app); // at the root: it owns /.well-known/*, /authorize, /token, /register, /revoke, /oauth/consent, /mcp
```
`mcp.oauth.listGrants(ownerId)` and `revokeGrantForOwner(ownerId, grantId)` are there for a settings screen. Behind a reverse proxy, forward the original `Host` header.

## Connecting ChatGPT (owner steps)

1. Run it on a public HTTPS hostname: mounted in the backend, or stand-alone with `packages/mcp/dev/serve.ts` behind your reverse proxy (its header lists the env vars; it prints a one-time owner login link).
2. ChatGPT web → Settings → Apps & Connectors → Advanced → Developer mode → Create. URL `https://<host>/mcp`, authentication OAuth.
3. ChatGPT opens the consent page; approve. Then ask it to "list my aiCommander projects".

### Testing from localhost with a tunnel (no public address yet)

Commander currently runs on localhost, so ChatGPT cannot reach it directly. The simplest test path is a temporary tunnel; nothing here sets one up for you.

```sh
cloudflared tunnel --url http://127.0.0.1:8787        # prints https://<random>.trycloudflare.com
DATA_DIR=... MCP_SIGNING_KEY_FILE=... PUBLIC_BASE_URL=https://<random>.trycloudflare.com \
  npx tsx packages/mcp/dev/serve.ts
```
Open the printed one-time login link in the browser you use for ChatGPT, then add `https://<random>.trycloudflare.com/mcp` as the connector. Stop the tunnel afterwards: while it runs, the OAuth endpoints are public (data still needs your consent and login). A quick-tunnel hostname changes every run, so ChatGPT's connector has to be re-created each time; a named tunnel or your real domain avoids that.

Plan limits (OpenAI help center, not verified here): custom MCP connectors are web-only; Pro allows read-only tools, Business/Enterprise/Edu allow write tools.

## Not done

- CIMD client ids (ChatGPT also accepts DCR, which is implemented).
- Live test from ChatGPT; independent review of this trust boundary (required before enabling write tools).
