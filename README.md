# AI Command Center (aiCommander)

Self-hosted multi-project control center. See the planning docs (ARCHITECTURE, SECURITY, DELIVERY) for scope.

This repository currently holds workstream B: shared data contracts and the durable file store. Details in [docs/STORAGE.md](docs/STORAGE.md).

The advisor → Claude relay (Codex advisor and a local Claude Code orchestrator, both on the owner's own logins, read-only) is in [docs/RELAY.md](docs/RELAY.md).

```sh
npm install
npm run check   # typecheck + all tests
```

Requires Node ≥ 22.12 on Linux for the full filesystem safety checks.
