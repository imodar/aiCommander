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
Advisor tools over Commander's shared services (read, `readOnlyHint: true`): `get_capabilities`, `get_project_status`, `list_agents`, `get_agent_status`, `get_bottlenecks`, `get_pending_approvals`, `get_message_status`. Each answer carries `evidence` (source, observation time, confidence: verified / reported / inferred / unknown) and `unknowns`.

`list_my_messages` (read): the messages this connection sent, newest first, with their state, why they wait and the replies' text, so a new conversation finds the answers without a message id. Only this connection's own messages: a connector added again in ChatGPT is a new connection.

More read tools: `get_communication_health` {projectId} (per agent: can its current runtime read its inbox, verified / unverified / broken / not_connected with the reason and the exact missing tools; unread, read-not-started, actions in flight, last read; open communication incidents); `get_message_history` {projectId, agent?, limit?} (the project's messages as metadata: who to whom, authority, kind, priority, state, why it waits, action state, the four acknowledgments; the text only of this connection's own messages). `get_message_status` also returns the message's timeline (stored, wakes and results, hook notices, the receiver's read, replies, action reports, close, why it waits now).

Write tools (scope `commander:write`) are **off** unless the owner sets `AICOMMANDER_MCP_WRITE=1`; even then the token only gets the scope if the client asked for it and the owner approved it on the consent page, and an external client writes only to projects listed in `AICOMMANDER_MCP_WRITE_PROJECTS` (ids, comma-separated, or `*`):
- `send_to_agent` `{projectId, to, text, action?, idempotencyKey}`: through the same dispatcher as the agents and the owner ([COMMS.md](COMMS.md)). The message reaches the agent as **advice** from this client, never as an owner instruction. Returns a `messageId` at once; follow it with `get_message_status` (received, replied, action state, reply text). Never creates an agent: `orch` means the existing bound session.
- `request_account_switch` `{projectId, agent, toAccount, reason, idempotencyKey}`: files an owner approval (`direct.account_switch`, high risk); nothing switches until the owner approves and starts it.
- `append_session_message` (older, unchanged): appends to a conversation without delivering it to any runtime.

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
`mcp.oauth.listGrants(ownerId)` and `revokeGrantForOwner(ownerId, grantId)` are there for a settings screen. Behind a reverse proxy, forward the original `Host` header. A proxy that keeps `/.well-known/` for its own certificate checks (cPanel AutoSSL) must still pass `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource` to Commander, or ChatGPT reports that it cannot discover the OAuth settings; deploy/host writes those two rules above the exclusion.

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

Plan limits: **not verified** in this round. The OpenAI documentation hosts (platform.openai.com, help.openai.com) were unreachable from the environment that built this (network policy), so whether the owner's ChatGPT workspace can call write tools must be checked from the ChatGPT side (`get_capabilities` shows what the server offers this connection). The earlier note (custom connectors web-only; Pro read-only; Business/Enterprise/Edu write) is an unverified assumption.

## Not done

- CIMD client ids (ChatGPT also accepts DCR, which is implemented).
- Live test from ChatGPT. The round trip was shown with the MCP SDK client over the same OAuth flow (scripts/canary-roundtrip.ts), not from ChatGPT.

### Writes added for reliable communication

- `send_to_agent` takes `priority` (`high` | `normal` | `low`; critical is the owner's), `refs` (task ids, PR numbers) and `asOwnerDelegate`. With `asOwnerDelegate` the message is the owner's instruction (`owner-delegated`) only within a delegation the owner made for this connection in Commander (project, agents, kinds, highest priority, expiry; revocable; every use in the security log). Without a matching delegation it is refused, never sent as something else. A delegated message never lifts the owner's HOLD / FREEZE / STOP. `get_capabilities` lists the connection's delegations.
- `cancel_message` {messageId, reason?}: withdraws a message this connection sent that its receiver has not read yet.
- `request_recovery` {projectId, agent, action: `restart_session` | `enable_hooks`, reason, idempotencyKey}: files an owner approval (`direct.recovery`); nothing runs until the owner approves and runs it in Commander.

### Events

The MCP endpoint answers requests; it does not push. ChatGPT's connectors do not subscribe to server events, so an advisor learns of answers by asking (`list_my_messages`, `get_message_status`), and the owner is notified on their devices (Web Push) when an agent answers them or an advisor, or a message is stuck.

