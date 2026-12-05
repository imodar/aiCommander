# Factory Control Tower

One read-only, owner-only page per project (`/p/:projectId/tower`) that shows where the
agent factory stands. It shows only what was actually observed, from GitHub, the project's planning
files, the observer and the GLM lane. Every figure names its source, when it was observed and how
much it can be trusted (`verified`, `reported`, `inferred` or `unknown`). A value that was not
observed is `null` and the page shows **Unknown**, never 0.

Code: `apps/server/src/tower/` (collector, pure derivations, routes), `packages/contracts/src/tower.ts`
(the types and the settings schema), `apps/web/src/routes/Tower.tsx` and `apps/web/src/components/tower/`.

## What counts as done

| Evidence | Board state | Confidence |
|---|---|---|
| A PR linked to the task is merged | `merged` | verified |
| An open linked PR | its PR state (`ci-running`, `review-pending`, `changes-required`, `merge-ready`, `blocked` when its gate fails, ...) | verified |
| The task's branch is merged into the plan ref (GitHub compare says `behind` or `identical`) | `merged` | verified |
| A GLM lane round works on it, or waits for a slot | `building` / `assigned` | inferred |
| Only a pushed `task/<id>` branch | `integration-pending` | inferred |
| Otherwise, the task file's `status` | `backlog`, `ready`, `building`, `reviewing`, `blocked`, `merged`, ... | reported |

- A merged PR or merged branch wins over the task file. When the two disagree, the task shows a
  **conflict** (for example "the task file says todo"). The file is not changed.
- `ready` with an unmet `depends_on` is shown as `blocked`, with the dependencies it waits on.
- `todo` whose status comment names a spec is shown as `spec-required`.
- Nothing is ever derived as **accepted**. There is no acceptance record source yet, so
  "modules accepted" is Unknown. Specs, mock screens, task files and pushed branches never count as
  delivered. Modules with at least one merged task count as "partial".

PRs are linked to tasks by the `[<task id>]` title prefix first, then by branch (`task/<id>[-slug]`,
the longest known task id that prefixes the branch).

## Sources

| Section | Source | Cadence while viewed / in background |
|---|---|---|
| GitHub | the project's GitHub binding (the same token as the rest of Commander); open PRs, PRs closed recently, and per changed PR: reviews, check runs, commit statuses, mergeability | 20 s / 5 min |
| Planning | the plan ref's git tree (`taskDirs`, the modules file, the roadmap, `evidenceDirs`), read through the GitHub API, not a checkout | 60 s / 10 min |
| Agents | the observer's agents view plus Commander's lifecycle hooks (running subagents, permission waits) | 10 s / 60 s |
| GLM lane | the lane's heartbeat and round files (`direct.glmLane`) | 10 s / 60 s |
| Bottlenecks | the observer's open incidents. The tower raises none of its own, so nothing is notified twice | with the observer |

There is **one collector per project**, however many people view the page. A view extends a
3-minute lease that switches the collector to its fast cadence. When the lease expires, the
collector falls back to the slow cadence. Sources never overlap with themselves.

GitHub is read with conditional requests (ETag, so a 304 costs no rate limit), at most 40 PR detail
reads per pass. Only changed PRs are re-read, plus those with checks still pending, unknown
mergeability or details older than 10 minutes. After a rate limit or 503, GitHub is left alone for
5 minutes.

Task blobs are cached by blob SHA, so an unchanged file is never fetched again. Branch merge checks
cost at most 15 per pass. A "merged" result is cached by branch SHA. A "not merged" result is cached
by branch SHA plus plan commit.

The page updates through the owner event stream. The collector emits `tower.changed` (ids only)
when what it shows changed, and only while someone views the project. The page then refetches. A
60 s refresh runs only while the tab is visible. No tmux client is opened for any of this.

## State on disk

All files are written atomically and validated on read. Nothing is stored in a new database.

- `projects/<pid>/tower/state.json`: the PR index, the PR details last read, PR state transitions
  (bounded) with `watchedSince`, task state history, and branch merge results. This file is what
  survives a restart.
- `projects/<pid>/tower/capacity-YYYY-MM-DD.json`: one GLM lane sample per minute (configured,
  occupied, queued, ready-eligible, alive).
- `projects/<pid>/tower/settings.json`: the owner's settings, described below.
- `system/tower/task-cache.json`: parsed task files keyed by blob SHA and path.

**Durations.** The time a PR spent in each state is counted only from the moment Commander started
watching it (`watchedSince`). Earlier time is unknown and is not counted. Each state is put in a
category:

| Category | States |
|---|---|
| execution | draft, CI running |
| waiting-author | CI failed, changes requested, conflict |
| waiting-review | review pending, gate failed |
| waiting-merge | merge-blocked, merge-ready |

A task's "time in state" is null until a change of state was seen.

**Capacity.** Utilization counts slot-minutes:
- used;
- idle;
- idle while ready work or a queued request was waiting. This is the avoidable loss, as opposed to
  theoretical capacity.

A gap between samples is unknown, never idle.

## Settings (owner, `PUT .../settings`, needs the write scope too)

| Field | Default | |
|---|---|---|
| `planRef` | the default branch | the branch that holds the live plan (plusINTRANET: `task/INT-PHASE-2`) |
| `taskDirs` | `.plan/*/tasks` | folders of task files (`*` = one folder) |
| `modulesFile` | `scripts/boundaries/modules.mjs` | the module list (`["c01","platform"], // C01 Tenant`) |
| `deadline` | read from `roadmapFile` | `YYYY-MM-DD` |
| `roadmapFile` | `.plan/ROADMAP.md` | where a deadline line is looked for |
| `evidenceDirs` | `.doc/reviews`, `.doc/proposals`, `.doc/orders`, `.doc/decisions`, `docs/decisions`, `.doc/briefings`, `.doc/reports` | the evidence explorer's folders |
| `gateNames` | `review-gate` | statuses or checks shown as the merge gate (kept apart from CI) |
| `laneCapacity` | from the lane's `parallel` | overrides the configured GLM slots |

## Endpoints (owner only, read-only except settings)

| Route | |
|---|---|
| `GET /api/tower/projects/:pid` | the snapshot: freshness and error of each section, overview (deadline, phase, modules, tasks by state, PRs, agents, incidents, forecast with its basis and assumptions), modules, PRs, agents, the GLM lane, incidents, what is not observable |
| `GET /api/tower/projects/:pid/tasks` | every task with its derived state, source, confidence, conflict, linked PRs, waiting-on, time in state |
| `GET /api/tower/projects/:pid/tasks/:taskId` | one task: the raw task file (the page renders it as sanitized Markdown), linked PRs, evidence files, lane rounds, state history |
| `GET /api/tower/projects/:pid/pulls/:number` | one PR: checks, reviews (on the head or an older commit), state history and durations, evidence |
| `GET /api/tower/projects/:pid/evidence?path=` | one evidence file (review, security review, debate, proposal, decision, ...) with its parsed `REVIEW-GATE:` line. Only paths in the evidence index or task files are served |
| `GET`/`PUT /api/tower/projects/:pid/settings` | the settings above and the effective repo |

## Security

- **Access.** Every route checks owner access on the server. The token never leaves the server, and
  responses carry no credentials. The tests assert that the snapshot contains no token-shaped
  strings.
- **Untrusted content.** Repository content (task files, reviews, PR titles) is treated as untrusted
  data. It is shown as text or as sanitized Markdown, never executed. Ids, paths and refs are
  validated, and the evidence route serves indexed files only.
- **No side effects.** The tower writes nothing to GitHub, never runs a shell command, never types
  into a session, and never restarts anything.

## Forecast

The ETA divides the tasks not yet delivered by the rate of task PRs merged in the last 14 days. With
fewer than 3 such merges it stays Unknown. The forecast lists its assumptions:
- every task takes one PR;
- tasks merged by branch are not counted in the rate;
- tasks not written yet are not counted;
- capacity, scope and review policy stay as they are.

## Turning it off

`AICOMMANDER_TOWER_BACKGROUND=0` stops the background watch. The collector then starts only when the
page is opened. `AICOMMANDER_OBSERVE_SECONDS=0` also turns the background watch off.

## Not in this slice

- Host infrastructure health: zombie processes, a container's init process, stale tmux clients. This
  needs host bridge commands, which change what the bridge may run and so need the owner's approval.
- GitHub webhooks, with signature verification. Today GitHub is polled.
- Historical analytics beyond PR and task history and 48 h of lane samples.
- An acceptance record source.
- Parsing the Team Lead's status line.
- Tower-specific bottleneck rules. The observer's rules are shown as they are.
