# AI Command Center (aiCommander)

Self-hosted multi-project control center. See the planning docs (ARCHITECTURE, SECURITY, DELIVERY) for scope.

Packages: shared data contracts and the durable file store ([docs/STORAGE.md](docs/STORAGE.md)); read-only server and Docker monitoring through a restricted host bridge ([docs/MONITORING.md](docs/MONITORING.md)).

```sh
npm install
npm run check   # typecheck + all tests
```

Requires Node ≥ 22.12 on Linux for the full filesystem safety checks.
