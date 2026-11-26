# AI Command Center (aiCommander)

Self-hosted multi-project control center. See the planning docs (ARCHITECTURE, SECURITY, DELIVERY) for scope.

Packages: data contracts and durable file store ([docs/STORAGE.md](docs/STORAGE.md)); authenticated MCP endpoint for external ChatGPT ([docs/MCP.md](docs/MCP.md)).

```sh
npm install
npm run check   # typecheck + all tests
```

Requires Node ≥ 22.12 on Linux for the full filesystem safety checks.
