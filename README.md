# AI Command Center (aiCommander)

Self-hosted multi-project control center. See the planning docs (ARCHITECTURE, SECURITY, DELIVERY) for scope.

- `packages/contracts`: shared data contracts. `packages/filestore`: durable single-writer file store ([docs/STORAGE.md](docs/STORAGE.md)).
- `apps/server`: HTTP API (REST + SSE), owner authentication, service tokens and read-only brain import ([docs/SERVER.md](docs/SERVER.md)).
- `packages/hostbridge`, `packages/monitoring`: read-only server and Docker monitoring through a restricted host bridge ([docs/MONITORING.md](docs/MONITORING.md)).
- `packages/mcp`: authenticated MCP endpoint for external ChatGPT ([docs/MCP.md](docs/MCP.md)).

The advisor → Claude relay (Codex advisor and a local Claude Code orchestrator, both on the owner's own logins, read-only) is in [docs/RELAY.md](docs/RELAY.md).

```sh
npm install
npm run check   # typecheck + all tests
```

Requires Node ≥ 22.12 on Linux for the full filesystem safety checks.
