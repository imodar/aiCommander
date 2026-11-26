# AI Command Center (aiCommander)

Self-hosted multi-project control center. See the planning docs (ARCHITECTURE, SECURITY, DELIVERY) for scope.

This repository currently holds workstream B: shared data contracts and the durable file store. Details in [docs/STORAGE.md](docs/STORAGE.md).

```sh
npm install
npm run check   # typecheck + all tests
```

Requires Node ≥ 22.12 on Linux for the full filesystem safety checks.
