import { TASK_BOARD_STATES, type TowerIncident, type TowerModule, type TowerSnapshot } from "@aicommander/contracts";
import type { ReactNode } from "react";
import { Panel } from "../OpsKit";
import { Badge, type Tone } from "../ui";
import { age, dateOnly, dateTime, Empty, linkBtn, provenance, sectionTitle, taskTone } from "./shared";

export type Drill = (patch: Record<string, string | null>) => void;

const moduleTone: Record<TowerModule["state"], Tone> = { accepted: "success", partial: "primary", "not-started": "neutral", unknown: "warning" };
export const severityTone = (s: string): Tone => (/crit|high|p0|sev1/i.test(s) ? "error" : /med|warn|p1|sev2/i.test(s) ? "warning" : "neutral");
const severityRank = (s: string) => (/crit|p0|sev1/i.test(s) ? 0 : /high/i.test(s) ? 1 : /med|warn|p1|sev2/i.test(s) ? 2 : 3);
export const sortIncidents = (list: TowerIncident[]) => [...list].sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || a.firstObservedAt.localeCompare(b.firstObservedAt));

/** One clickable figure. `value: null` is Unknown (never 0); `title` carries its source. */
export function KpiTile({ label, value, caption, title, onClick, tone }: { label: string; value: ReactNode | null; caption?: ReactNode; title: string; onClick: () => void; tone?: "error" | "warning" | undefined }) {
  const unknown = value === null || value === undefined;
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="text-start rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-0.5 min-w-0 hover:bg-surface-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
    >
      <span className="font-label text-label-sm text-on-surface-variant truncate">{label}</span>
      <span
        className={`font-headline text-headline-md tabular-nums truncate ${unknown ? "text-on-surface-variant" : tone === "error" ? "text-error" : tone === "warning" ? "text-warning" : "text-on-surface"}`}
        data-kpi-value
      >
        {unknown ? "Unknown" : value}
      </span>
      {caption && <span className="font-label text-label-sm text-on-surface-variant truncate">{caption}</span>}
    </button>
  );
}

const nonZero = (v: number | null): "error" | undefined => (v !== null && v > 0 ? "error" : undefined);

export function Overview({ snap, mstate, drill, onFilterModules }: { snap: TowerSnapshot; mstate: string; drill: Drill; onFilterModules: (s: string) => void }) {
  const o = snap.overview;
  const gh = sectionTitle("GitHub", snap.sections.github);
  const plan = sectionTitle("planning files", snap.sections.planning);
  const ag = sectionTitle("agents", snap.sections.agents);
  const inc = sectionTitle("incidents", snap.sections.incidents);
  const m = o.modules;
  const moduleCaption = `of ${m.total.value ?? "Unknown"} modules`;
  const modules = mstate ? snap.modules.filter((x) => x.state === mstate) : snap.modules;
  const states = TASK_BOARD_STATES.filter((s) => (o.tasks.byState[s] ?? 0) > 0);
  const stateTotal = states.reduce((a, s) => a + (o.tasks.byState[s] ?? 0), 0);
  const forecastTitle = [`basis: ${o.forecast.basis}`, ...o.forecast.assumptions.map((a) => `assumes: ${a}`)].join("\n");
  const top = sortIncidents(snap.incidents).slice(0, 5);

  return (
    <div className="flex flex-col gap-gutter-md">
      <div className="grid gap-gutter-sm grid-cols-2 md:grid-cols-4 xl:grid-cols-6" aria-label="Key figures">
        <KpiTile
          label="Deadline"
          value={o.deadline.value ? dateOnly(o.deadline.value) : null}
          caption={o.daysLeft === null ? "days left Unknown" : `${o.daysLeft} days left`}
          title={provenance(o.deadline)}
          tone={o.daysLeft !== null && o.daysLeft < 0 ? "error" : undefined}
          onClick={() => drill({ tab: "tasks" })}
        />
        <KpiTile label="Phase" value={o.phase.value} caption={`${o.phase.source} · ${o.phase.confidence}`} title={provenance(o.phase)} onClick={() => drill({ tab: "tasks", phase: o.phase.value })} />
        <KpiTile label="Modules accepted" value={m.accepted.value} caption={moduleCaption} title={provenance(m.accepted)} onClick={() => onFilterModules("accepted")} />
        <KpiTile label="Modules partial" value={m.partial.value} caption={moduleCaption} title={provenance(m.partial)} onClick={() => onFilterModules("partial")} />
        <KpiTile label="Modules not started" value={m.notStarted.value} caption={moduleCaption} title={provenance(m.notStarted)} onClick={() => onFilterModules("not-started")} />
        <KpiTile label="Modules unknown" value={m.unknown.value} caption="no task evidence links to them" title={provenance(m.unknown)} onClick={() => onFilterModules("unknown")} />

        <KpiTile label="Tasks" value={o.tasks.total} caption={`${o.tasks.conflicts} conflicting with evidence`} title={plan} onClick={() => drill({ tab: "tasks" })} />
        <KpiTile label="Task conflicts" value={o.tasks.conflicts} caption="task file vs evidence" title={plan} tone={o.tasks.conflicts > 0 ? "warning" : undefined} onClick={() => drill({ tab: "tasks", conflicts: "1" })} />
        <KpiTile label="Open PRs" value={o.pulls.open} caption="GitHub" title={gh} onClick={() => drill({ tab: "pulls", pview: "open" })} />
        <KpiTile label="CI running" value={o.pulls.ciRunning} caption="GitHub checks" title={gh} onClick={() => drill({ tab: "pulls", pview: "open", pstate: "ci-running" })} />
        <KpiTile label="Merge ready" value={o.pulls.mergeReady} caption="GitHub" title={gh} onClick={() => drill({ tab: "pulls", pview: "open", pstate: "merge-ready" })} />
        <KpiTile label="PRs blocked" value={o.pulls.blocked} caption="with a blocker" title={gh} tone={nonZero(o.pulls.blocked)} onClick={() => drill({ tab: "pulls", pview: "open", pstate: "blocked" })} />

        <KpiTile label="Active agents" value={o.agents.active} caption={`of ${o.agents.total ?? "Unknown"} known`} title={ag} onClick={() => drill({ tab: "agents", afilter: "active" })} />
        <KpiTile label="Subagents running" value={o.agents.subagentsRunning} caption="from lifecycle hooks" title={ag} onClick={() => drill({ tab: "agents", afilter: "subagents" })} />
        <KpiTile label="Open incidents" value={o.incidents.open} caption="observer" title={inc} tone={nonZero(o.incidents.open)} onClick={() => drill({ tab: "bottlenecks" })} />
        <KpiTile label="Needs owner" value={o.incidents.needsOwner} caption="only you can unblock" title={inc} tone={nonZero(o.incidents.needsOwner)} onClick={() => drill({ tab: "bottlenecks", owner: "1" })} />
        <KpiTile
          label="Forecast ETA"
          value={o.forecast.eta ? dateOnly(o.forecast.eta) : null}
          caption={`${o.forecast.remaining ?? "Unknown"} remaining · ${o.forecast.perDay === null ? "Unknown" : o.forecast.perDay.toFixed(1)}/day`}
          title={forecastTitle}
          tone={o.forecast.eta && o.deadline.value && o.forecast.eta.slice(0, 10) > o.deadline.value.slice(0, 10) ? "warning" : undefined}
          onClick={() => drill({ tab: "tasks" })}
        />
      </div>

      <details className="rounded-md bg-surface-container-lowest px-gutter-md py-gutter-sm font-body text-body-sm">
        <summary className="cursor-pointer font-label text-label-md text-on-surface-variant">How the forecast is computed</summary>
        <p className="mt-gutter-xs">Basis: {o.forecast.basis}</p>
        {o.forecast.assumptions.length > 0 && (
          <ul className="list-disc ps-gutter-lg">
            {o.forecast.assumptions.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        )}
      </details>

      <Panel title="Tasks by state" actions={<span className="font-label text-label-sm text-on-surface-variant">{o.tasks.total === null ? "Total Unknown" : `${o.tasks.total} tasks`}</span>}>
        {o.tasks.total === null ? (
          <Empty>The planning files could not be read: task counts are Unknown.</Empty>
        ) : states.length === 0 ? (
          <Empty>No tasks found in the planning files.</Empty>
        ) : (
          <>
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-surface-container" aria-hidden="true">
              {states.map((s) => (
                <span key={s} className={toneBar[taskTone[s]]} style={{ width: `${((o.tasks.byState[s] ?? 0) / stateTotal) * 100}%` }} />
              ))}
            </div>
            <div className="flex flex-wrap gap-gutter-xs">
              {states.map((s) => (
                <button key={s} type="button" onClick={() => drill({ tab: "tasks", state: s })} className="rounded-full hover:opacity-80" aria-label={`${s}: ${o.tasks.byState[s]} tasks`}>
                  <Badge tone={taskTone[s]} dot>
                    {s} {o.tasks.byState[s]}
                  </Badge>
                </button>
              ))}
            </div>
          </>
        )}
      </Panel>

      <Panel
        title="Modules"
        actions={
          <div role="group" aria-label="Filter modules" className="flex flex-wrap gap-gutter-xs">
            {["", "accepted", "partial", "not-started", "unknown"].map((s) => (
              <button
                key={s || "all"}
                type="button"
                aria-pressed={mstate === s}
                onClick={() => onFilterModules(s)}
                className={`px-gutter-sm py-0.5 rounded-full font-label text-label-sm ${mstate === s ? "bg-primary text-on-primary" : "bg-surface-container text-on-surface-variant"}`}
              >
                {s || "all"}
              </button>
            ))}
          </div>
        }
      >
        {snap.modules.length === 0 ? (
          <Empty>No modules file was read (set it in the settings).</Empty>
        ) : modules.length === 0 ? (
          <Empty>No module is {mstate}.</Empty>
        ) : (
          <div id="tower-modules" className="grid gap-gutter-sm grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {modules.map((mod) => (
              <button
                key={mod.code}
                type="button"
                onClick={() => drill({ tab: "tasks", module: mod.code })}
                title={`source: ${mod.source}`}
                className="text-start rounded bg-surface-container-low hover:bg-surface-container p-gutter-sm flex flex-col gap-gutter-xs min-w-0"
              >
                <span className="flex items-center justify-between gap-gutter-xs min-w-0">
                  <span className="font-mono text-mono-sm truncate">{mod.code}</span>
                  <Badge tone={moduleTone[mod.state]} dot>
                    {mod.state}
                  </Badge>
                </span>
                <span className="font-body text-body-sm truncate">{mod.name}</span>
                <span className="flex h-1.5 w-full overflow-hidden rounded-full bg-surface-container" aria-hidden="true">
                  {mod.tasks > 0 && <span className="bg-success" style={{ width: `${(mod.merged / mod.tasks) * 100}%` }} />}
                </span>
                <span className="font-label text-label-sm text-on-surface-variant">
                  {mod.merged}/{mod.tasks} tasks merged · {mod.open} open{mod.layer ? ` · ${mod.layer}` : ""}
                </span>
              </button>
            ))}
          </div>
        )}
      </Panel>

      <Panel title="Top incidents" actions={<button type="button" className={linkBtn} onClick={() => drill({ tab: "bottlenecks" })}>All bottlenecks</button>}>
        {snap.sections.incidents.freshness === "unknown" && snap.incidents.length === 0 ? (
          <Empty>Incidents are Unknown: the observer has not reported.</Empty>
        ) : top.length === 0 ? (
          <Empty>Nothing stuck among what Commander can observe.</Empty>
        ) : (
          <ul className="flex flex-col gap-gutter-xs">
            {top.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-gutter-xs font-body text-body-sm">
                <Badge tone={severityTone(i.severity)}>{i.severity}</Badge>
                {i.needsOwner && <Badge tone="error">needs owner</Badge>}
                <span className="font-semibold">{i.title}</span>
                <span className="text-on-surface-variant" title={dateTime(i.firstObservedAt)}>
                  for {age(Date.parse(snap.generatedAt) - Date.parse(i.firstObservedAt))} · {i.responsible}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

const toneBar: Record<Tone, string> = {
  neutral: "bg-outline",
  primary: "bg-primary",
  success: "bg-success",
  warning: "bg-warning",
  error: "bg-error",
  tertiary: "bg-tertiary",
};
