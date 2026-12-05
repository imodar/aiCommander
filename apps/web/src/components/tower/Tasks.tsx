import { TASK_BOARD_STATES, type TaskBoardState, type TowerTask } from "@aicommander/contracts";
import { useMemo, useState } from "react";
import type { TowerTasksResponse } from "../../api/tower";
import { Panel } from "../OpsKit";
import { Badge, Icon } from "../ui";
import { age, Empty, linkBtn, rel, selectClass, TaskStateBadge, tdClass, thClass } from "./shared";

export interface TaskFilters {
  q: string;
  state: string;
  phase: string;
  module: string;
  lane: string;
  agent: string;
  conflicts: boolean;
}

const PAGE = 200;
const BOARD_CAP = 40;

export function filterTasks(tasks: TowerTask[], f: TaskFilters): TowerTask[] {
  const q = f.q.trim().toLowerCase();
  return tasks.filter(
    (t) =>
      (!q || t.id.toLowerCase().includes(q) || t.title.toLowerCase().includes(q)) &&
      (!f.state || t.state === f.state) &&
      (!f.phase || t.phase === f.phase) &&
      (!f.module || t.module === f.module) &&
      (!f.lane || t.lane === f.lane) &&
      (!f.agent || t.agent === f.agent || t.coder === f.agent) &&
      (!f.conflicts || !!t.conflict),
  );
}

const uniq = (xs: Array<string | null>, keep: string) => [...new Set([...xs.filter((x): x is string => !!x), ...(keep ? [keep] : [])])].sort();

export function TimeInState({ since, now }: { since: string | null; now: number }) {
  if (!since) return <span className="text-on-surface-variant">since before watching</span>;
  return <span title={new Date(since).toLocaleString()}>{age(now - Date.parse(since))}</span>;
}

export function TasksTab({
  load,
  error,
  filters,
  view,
  set,
  openTask,
  openPull,
  now,
}: {
  load: TowerTasksResponse | undefined;
  error: string | null;
  filters: TaskFilters;
  view: "table" | "board";
  set: (patch: Record<string, string | null>) => void;
  openTask: (id: string) => void;
  openPull: (n: number) => void;
  now: number;
}) {
  const [limit, setLimit] = useState(PAGE);
  const tasks = load?.tasks ?? [];
  const shown = useMemo(() => filterTasks(tasks, filters), [tasks, filters]);
  const opts = useMemo(
    () => ({
      phase: uniq(tasks.map((t) => t.phase), filters.phase),
      module: uniq(tasks.map((t) => t.module), filters.module),
      lane: uniq(tasks.map((t) => t.lane), filters.lane),
      agent: uniq(tasks.flatMap((t) => [t.agent, t.coder]), filters.agent),
    }),
    [tasks, filters.phase, filters.module, filters.lane, filters.agent],
  );
  const active = filters.q || filters.state || filters.phase || filters.module || filters.lane || filters.agent || filters.conflicts;

  const select = (key: "state" | "phase" | "module" | "lane" | "agent", label: string, values: readonly string[]) => (
    <label className="flex flex-col gap-0.5">
      <span className="font-label text-label-sm text-on-surface-variant">{label}</span>
      <select className={selectClass} value={filters[key]} onChange={(e) => set({ [key]: e.target.value || null })} aria-label={`Filter by ${label.toLowerCase()}`}>
        <option value="">All</option>
        {values.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <Panel
      title="Tasks"
      actions={
        <>
          <span className="font-label text-label-sm text-on-surface-variant">
            {load ? `${shown.length} of ${tasks.length}` : ""}
            {load ? ` · plan ${load.planRef ?? "default branch"} · read ${rel(load.observedAt, now)}` : ""}
          </span>
          <div role="tablist" aria-label="Task view" className="flex gap-gutter-xs">
            {(["table", "board"] as const).map((v) => (
              <button
                key={v}
                role="tab"
                type="button"
                aria-selected={view === v}
                onClick={() => set({ view: v === "table" ? null : v })}
                className={`px-gutter-sm py-0.5 rounded font-label text-label-md ${view === v ? "bg-primary text-on-primary" : "bg-surface-container text-on-surface-variant"}`}
              >
                {v === "table" ? "Table" : "Board"}
              </button>
            ))}
          </div>
        </>
      }
    >
      <div className="flex flex-wrap items-end gap-gutter-sm">
        <label className="flex flex-col gap-0.5 grow min-w-48">
          <span className="font-label text-label-sm text-on-surface-variant">Search</span>
          <input
            type="search"
            className={selectClass}
            placeholder="Task id or title"
            aria-label="Search tasks"
            value={filters.q}
            onChange={(e) => set({ q: e.target.value || null })}
          />
        </label>
        {select("state", "State", TASK_BOARD_STATES)}
        {select("phase", "Phase", opts.phase)}
        {select("module", "Module", opts.module)}
        {select("lane", "Lane", opts.lane)}
        {select("agent", "Agent", opts.agent)}
        <label className="flex items-center gap-gutter-xs font-body text-body-sm py-1">
          <input type="checkbox" checked={filters.conflicts} onChange={(e) => set({ conflicts: e.target.checked ? "1" : null })} />
          Only conflicts
        </label>
        {active && (
          <button type="button" className={linkBtn} onClick={() => set({ q: null, state: null, phase: null, module: null, lane: null, agent: null, conflicts: null })}>
            Clear filters
          </button>
        )}
      </div>

      {error && <p className="font-body text-body-sm text-error">Could not read the tasks: {error}</p>}
      {!load && !error && <Empty>Loading tasks…</Empty>}
      {load && tasks.length === 0 && <Empty>No task files were found in the plan ref.</Empty>}
      {load && tasks.length > 0 && shown.length === 0 && <Empty>No task matches these filters.</Empty>}

      {load && shown.length > 0 && view === "table" && (
        <div className="overflow-x-auto">
          <table className="w-full font-body text-body-sm">
            <thead>
              <tr>
                <th className={thClass}>Task</th>
                <th className={thClass}>Module</th>
                <th className={thClass}>Phase</th>
                <th className={thClass}>Agent</th>
                <th className={thClass}>Lane</th>
                <th className={thClass}>Branch</th>
                <th className={thClass}>PRs</th>
                <th className={thClass}>Waiting on</th>
                <th className={thClass}>State</th>
                <th className={thClass}>In state</th>
                <th className={thClass}>Block reason</th>
              </tr>
            </thead>
            <tbody>
              {shown.slice(0, limit).map((t) => (
                <tr key={t.id} className="border-t border-outline-variant hover:bg-surface-container-low" data-testid="task-row">
                  <td className={`${tdClass} min-w-56`}>
                    <button type="button" className={`${linkBtn} font-mono`} onClick={() => openTask(t.id)}>
                      {t.id}
                    </button>
                    {t.conflict && (
                      <span className="ms-1 text-warning" title={`Conflict: ${t.conflict}`} role="img" aria-label={`Conflict: ${t.conflict}`}>
                        <Icon name="warning" size={14} />
                      </span>
                    )}
                    <div className="text-on-surface">{t.title}</div>
                    {t.declared.status && <div className="font-label text-label-sm text-on-surface-variant">file says: {t.declared.status}</div>}
                  </td>
                  <td className={tdClass}>{t.module ?? "–"}</td>
                  <td className={tdClass}>{t.phase ?? "–"}</td>
                  <td className={tdClass}>{t.agent ?? t.coder ?? "–"}</td>
                  <td className={tdClass}>{t.lane ?? "–"}</td>
                  <td className={`${tdClass} font-mono text-mono-sm max-w-40 truncate`} title={t.branch ?? undefined}>
                    {t.branch ?? "–"}
                  </td>
                  <td className={tdClass}>
                    {t.prs.length === 0
                      ? "–"
                      : t.prs.map((p) => (
                          <button key={p} type="button" className={`${linkBtn} me-1`} onClick={() => openPull(p)}>
                            #{p}
                          </button>
                        ))}
                  </td>
                  <td className={tdClass} title={t.waitingOn.join(", ") || undefined}>
                    {t.waitingOn.length ? `${t.waitingOn.length} of ${t.dependsOn.length}` : t.dependsOn.length ? "none" : "–"}
                  </td>
                  <td className={tdClass}>
                    <TaskStateBadge state={t.state} source={t.stateSource} confidence={t.stateConfidence} since={t.stateSince} />
                    <div className="font-label text-label-sm text-on-surface-variant">{t.stateConfidence}</div>
                  </td>
                  <td className={`${tdClass} whitespace-nowrap`}>
                    <TimeInState since={t.stateSince} now={now} />
                  </td>
                  <td className={`${tdClass} text-error`}>{t.blockReason ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {shown.length > limit && (
            <button type="button" className={`${linkBtn} mt-gutter-sm`} onClick={() => setLimit((l) => l + PAGE)}>
              Show {Math.min(PAGE, shown.length - limit)} more of {shown.length - limit}
            </button>
          )}
        </div>
      )}

      {load && shown.length > 0 && view === "board" && <Board tasks={shown} openTask={openTask} set={set} />}
    </Panel>
  );
}

function Board({ tasks, openTask, set }: { tasks: TowerTask[]; openTask: (id: string) => void; set: (patch: Record<string, string | null>) => void }) {
  const cols = new Map<TaskBoardState, TowerTask[]>(TASK_BOARD_STATES.map((s) => [s, []]));
  for (const t of tasks) cols.get(t.state)?.push(t);
  return (
    <div className="flex gap-gutter-sm overflow-x-auto pb-gutter-sm" aria-label="Task board">
      {TASK_BOARD_STATES.map((s) => {
        const list = cols.get(s) ?? [];
        return (
          <section key={s} aria-label={`${s} column`} className="w-56 shrink-0 rounded bg-surface-container-low p-gutter-xs flex flex-col gap-gutter-xs">
            <h3 className="flex items-center justify-between gap-gutter-xs px-1">
              <TaskStateBadge state={s} />
              <span className="font-label text-label-sm text-on-surface-variant">{list.length}</span>
            </h3>
            {list.slice(0, BOARD_CAP).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => openTask(t.id)}
                className="text-start rounded bg-surface-container-lowest hover:bg-surface-container p-gutter-xs flex flex-col gap-0.5 min-w-0"
                title={`${t.stateSource} · ${t.stateConfidence}`}
              >
                <span className="flex items-center gap-gutter-xs font-mono text-mono-sm">
                  {t.id}
                  {t.conflict && (
                    <span className="text-warning" title={`Conflict: ${t.conflict}`}>
                      <Icon name="warning" size={14} />
                    </span>
                  )}
                </span>
                <span className="font-body text-body-sm line-clamp-2">{t.title}</span>
                <span className="font-label text-label-sm text-on-surface-variant truncate">
                  {[t.module, t.agent ?? t.coder, t.prs.length ? t.prs.map((p) => `#${p}`).join(" ") : null].filter(Boolean).join(" · ")}
                </span>
                {t.blockReason && <Badge tone="error">{t.blockReason}</Badge>}
              </button>
            ))}
            {list.length > BOARD_CAP && (
              <button type="button" className={`${linkBtn} px-1`} onClick={() => set({ view: null, state: s })}>
                {list.length - BOARD_CAP} more in the table
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}
