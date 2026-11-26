# @aicommander/web

React + TypeScript frontend for the AI Command Center. The Stitch export (`design/stitch_markdown_interface_builder.zip`) is the visual source; its shared Tailwind tokens are generated into `src/tokens.css` and its design guide is kept as `DESIGN.md`.

```sh
npm install                 # at the repo root
npm run dev:web             # http://127.0.0.1:5173, proxies /api to 127.0.0.1:8787 (AICOMMANDER_API overrides)
npm run build:web           # typecheck + production bundle in apps/web/dist
npm test -w @aicommander/web
```

## What talks to what
- All data comes from the backend over same-origin `/api` (cookie session, `X-CSRF-Token` on writes). There is no fixture or demo data in the app. When an endpoint is missing or unreachable, the screen says "not connected" or "disconnected".
- Live events: one `EventSource` per project on `/api/projects/:pid/events`. Platform events are validated against `EventEnvelope` from `@aicommander/contracts` and de-duplicated by event id; after any reconnect, views refetch their snapshot.
- Sending a message generates the message id in the browser, so a retry after a lost response reuses it and the server returns the stored copy instead of a duplicate.
- Imported Markdown (Project Brain) is untrusted: raw HTML is escaped and the output is sanitized with an allowlist (no images, scripts, styles or `javascript:` links).

## Screens
| Route | Stitch reference | State |
|---|---|---|
| `/login` | none drawn | connected to `/api/auth/*` |
| `/` Projects | `home_multi_project_overview` | list + create |
| `/p/:pid/chat[/:sid]` Command Room | `command_room_desktop`, `_mobile`, `_dark_theme`, `_arabic_rtl` | sessions, durable chat, context; mobile tabs |
| `/p/:pid/ops` Live Operations | `live_operations_center_*` | live event timeline and operation intents/results; agent status not connected yet |
| `/p/:pid/brain[/:docId]` Project Brain | `project_brain_markdown_workspace` | read-only import viewer |
| `/infra` Servers & Docker | `project_environments_server_health`, `docker_containers_compose_stacks` | host metrics, containers, stacks |

Not built yet (no backend for them): approvals, agent studio, providers/runtimes, connections, audit, backup, wizard.

## Icons
Only the Material Symbols listed in `src/icons.ts` ship, subset into a 34 KB font (full font is 4 MB). After adding a name, run `python3 scripts/subset-icons.py` (needs `pip install fonttools brotli`).

## Provisional types
`src/api/types.ts`, and the view types in `routes/Brain.tsx` and `routes/Infra.tsx`, mirror shapes agreed with the backend and monitoring work. Replace them with the shared contracts once those branches merge.
