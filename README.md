# AI Command Center (aiCommander)

Self-hosted multi-project control center. See the planning docs (ARCHITECTURE, SECURITY, DELIVERY) for scope.

Packages so far:

- `contracts`, `filestore`: shared data contracts and the durable file store ([docs/STORAGE.md](docs/STORAGE.md)).
- `relay`: owner → OpenAI advisor → Claude orchestrator → owner, with every hop persisted ([docs/RELAY.md](docs/RELAY.md)).

```sh
npm install
npm run check   # typecheck + all tests
```

Requires Node ≥ 22.12 on Linux for the full filesystem safety checks.
