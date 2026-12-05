import type { TowerSection, TowerSnapshot } from "@aicommander/contracts";
import { useCallback, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import type { StreamStatus } from "../api/events";
import { towerApi, type TowerTasksResponse } from "../api/tower";
import { streamTone } from "../components/Shell";
import { AgentsTab } from "../components/tower/Agents";
import { BottlenecksTab } from "../components/tower/Bottlenecks";
import { PullDrawer, TaskDrawer } from "../components/tower/Details";
import { Overview } from "../components/tower/Overview";
import { PullsTab } from "../components/tower/Pulls";
import { SettingsDrawer } from "../components/tower/Settings";
import { dateTime, FreshBadge, rel, usePlainLoad, useVisibleInterval } from "../components/tower/shared";
import { TasksTab } from "../components/tower/Tasks";
import { Badge, Button, ErrorState, Icon, Loading, PageHeader } from "../components/ui";
import { useNow, useOwnerEvents } from "../lib/hooks";

/*
 * Factory Control Tower: one read-only view of where delivery stands, built only from evidence. Every value
 * carries its source; what nobody can observe is shown as Unknown, never as zero. The snapshot is refetched on
 * `tower.changed` owner events, on every (re)connect of the owner stream, and every minute while visible
 * (which also keeps the server's collectors leased).
 */

const TABS = [
  ["overview", "Overview"],
  ["tasks", "Tasks"],
  ["pulls", "Pull requests"],
  ["agents", "Agents & lanes"],
  ["bottlenecks", "Bottlenecks"],
] as const;
type Tab = (typeof TABS)[number][0];

const SECTIONS: Array<[keyof TowerSnapshot["sections"], string]> = [
  ["github", "GitHub"],
  ["planning", "Planning files"],
  ["agents", "Agents"],
  ["lane", "GLM lane"],
  ["incidents", "Incidents"],
];

const liveLabel: Record<StreamStatus, string> = { live: "Live", connecting: "Connecting", reconnecting: "Reconnecting", offline: "Offline" };
const SNAPSHOT_POLL_MS = 60_000;

function SectionChip({ name, s, now }: { name: string; s: TowerSection; now: number }) {
  return (
    <li className="flex flex-wrap items-center gap-gutter-xs rounded bg-surface-container-lowest px-gutter-sm py-1" title={`observed ${dateTime(s.observedAt)}`}>
      <span className="font-label text-label-md">{name}</span>
      <FreshBadge f={s.freshness} />
      <span className="font-label text-label-sm text-on-surface-variant">{s.observedAt ? `updated ${rel(s.observedAt, now)}` : "never read"}</span>
      {s.error && <span className="font-label text-label-sm text-error">{s.error}</span>}
    </li>
  );
}

export function Tower() {
  const { projectId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const now = useNow(15_000);
  const [stream, setStream] = useState<StreamStatus>("connecting");
  const [settingsOpen, setSettingsOpen] = useState(false);

  const tab: Tab = (TABS.find(([t]) => t === params.get("tab"))?.[0] ?? "overview") as Tab;
  const p = (k: string) => params.get(k) ?? "";

  const set = useCallback(
    (patch: Record<string, string | null>, push = false) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === "") next.delete(k);
            else next.set(k, v);
          }
          return next;
        },
        { replace: !push },
      ),
    [setParams],
  );

  const [snapLoad, reloadSnap] = usePlainLoad<TowerSnapshot>((s) => towerApi.snapshot(projectId, s), [projectId]);
  const wantTasks = tab === "tasks";
  const [tasksLoad, reloadTasks] = usePlainLoad<TowerTasksResponse>(wantTasks ? (s) => towerApi.tasks(projectId, s) : null, [projectId]);

  const refresh = useCallback(() => {
    reloadSnap();
    if (wantTasks) reloadTasks();
  }, [reloadSnap, reloadTasks, wantTasks]);

  useOwnerEvents(
    (type, data) => {
      if (type === "ready") refresh();
      else if (type === "tower.changed" && (data as { projectId?: unknown } | null)?.projectId === projectId) refresh();
    },
    setStream,
  );
  useVisibleInterval(reloadSnap, SNAPSHOT_POLL_MS);

  const snap = snapLoad.data;

  // Drill-down: switch tab (a history entry) and replace the target tab's filters with the preset.
  const drill = (patch: Record<string, string | null>) => {
    const reset: Record<string, null> = { q: null, state: null, phase: null, module: null, lane: null, agent: null, conflicts: null, pstate: null, pview: null, afilter: null, owner: null, view: null };
    set({ ...reset, ...patch }, true);
  };
  const openTask = (id: string) => set({ task: id, pr: null }, true);
  const openPull = (n: number) => set({ pr: String(n), task: null }, true);
  const closeDrawer = () => set({ task: null, pr: null });

  const prNum = Number(p("pr"));
  const subtitle = snap ? (
    <span className="flex flex-wrap items-center gap-gutter-xs">
      <span className="font-mono">{snap.repo ?? "no repository linked"}</span>
      <span aria-hidden="true">·</span>
      <span>
        plan ref <span className="font-mono">{snap.planRef ?? "default branch"}</span>
      </span>
      <span aria-hidden="true">·</span>
      <span title={dateTime(snap.generatedAt)}>generated {rel(snap.generatedAt, now)}</span>
    </span>
  ) : (
    "Where delivery stands, from evidence only."
  );

  return (
    <div className="max-w-[100rem] mx-auto flex flex-col gap-gutter-md">
      <PageHeader
        title="Factory Control Tower"
        subtitle={subtitle}
        actions={
          <>
            <Badge tone={streamTone[stream]} dot title="Owner event stream">
              {liveLabel[stream]}
            </Badge>
            <Button onClick={refresh} aria-label="Refresh now">
              <Icon name="sync" /> Refresh
            </Button>
            <Button onClick={() => setSettingsOpen(true)}>
              <Icon name="edit" /> Settings
            </Button>
          </>
        }
      />

      {snapLoad.state === "loading" && <Loading label="Reading the tower…" />}
      {snapLoad.state === "error" && !snap && <ErrorState error={snapLoad.error} onRetry={reloadSnap} what="the control tower" />}
      {snapLoad.state === "error" && snap && (
        <p role="alert" className="font-body text-body-sm text-error">
          The last refresh failed ({snapLoad.error.message}). Showing the snapshot from {rel(snap.generatedAt, now)}.
        </p>
      )}

      {snap && (
        <>
          <ul className="flex flex-wrap gap-gutter-xs" aria-label="Sources">
            {SECTIONS.map(([k, name]) => (
              <SectionChip key={k} name={name} s={snap.sections[k]} now={now} />
            ))}
          </ul>
          {SECTIONS.some(([k]) => snap.sections[k].error) && (
            <section role="status" aria-label="What the tower cannot read" className="rounded bg-warning-container text-on-warning-container p-gutter-sm flex flex-col gap-gutter-xs font-body text-body-sm">
              <span className="font-semibold">Parts of this page show Unknown because the tower cannot read them yet:</span>
              <ul className="flex flex-col gap-0.5">
                {SECTIONS.filter(([k]) => snap.sections[k].error).map(([k, name]) => (
                  <li key={k} className="break-words">
                    <span className="font-semibold">{name}:</span> {snap.sections[k].error}{" "}
                    {(k === "github" || /github/i.test(snap.sections[k].error ?? "")) && (
                      <Link className="underline" to={`/p/${encodeURIComponent(projectId)}/setup`}>
                        Fix the GitHub link
                      </Link>
                    )}
                    {k === "planning" && !/github/i.test(snap.sections[k].error ?? "") && (
                      <button type="button" className="underline" onClick={() => setSettingsOpen(true)}>
                        Set the planning files
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <div role="tablist" aria-label="Control tower views" className="flex flex-wrap gap-gutter-xs border-b border-outline-variant">
            {TABS.map(([t, label]) => (
              <button
                key={t}
                role="tab"
                type="button"
                id={`tower-tab-${t}`}
                aria-selected={tab === t}
                aria-controls="tower-panel"
                onClick={() => set({ tab: t === "overview" ? null : t }, true)}
                className={`px-gutter-md py-gutter-xs font-label text-label-md border-b-2 -mb-px ${tab === t ? "border-primary text-on-surface" : "border-transparent text-on-surface-variant hover:text-on-surface"}`}
              >
                {label}
              </button>
            ))}
          </div>

          <div role="tabpanel" id="tower-panel" aria-labelledby={`tower-tab-${tab}`} className="min-w-0">
            {tab === "overview" && <Overview snap={snap} mstate={p("mstate")} drill={drill} onFilterModules={(s) => set({ mstate: s || null })} />}
            {tab === "tasks" && (
              <TasksTab
                load={tasksLoad.data}
                error={tasksLoad.error ? tasksLoad.error.message : null}
                filters={{ q: p("q"), state: p("state"), phase: p("phase"), module: p("module"), lane: p("lane"), agent: p("agent"), conflicts: p("conflicts") === "1" }}
                view={p("view") === "board" ? "board" : "table"}
                set={set}
                openTask={openTask}
                openPull={openPull}
                now={now}
              />
            )}
            {tab === "pulls" && (
              <PullsTab
                pulls={snap.pulls}
                view={p("pview") === "closed" ? "closed" : "open"}
                state={p("pstate")}
                set={set}
                openPull={openPull}
                openTask={openTask}
                now={now}
                githubError={snap.sections.github.error}
              />
            )}
            {tab === "agents" && (
              <AgentsTab
                agents={snap.agents}
                lane={snap.lane}
                filter={p("afilter")}
                set={set}
                projectId={projectId}
                openTask={openTask}
                openPull={openPull}
                now={now}
                sections={{ agents: snap.sections.agents, lane: snap.sections.lane }}
                generatedAt={snap.generatedAt}
              />
            )}
            {tab === "bottlenecks" && (
<BottlenecksTab notObservable={snap.notObservable} projectId={projectId} />
            )}
          </div>
        </>
      )}

      {p("task") && <TaskDrawer key={`t-${projectId}-${p("task")}`} projectId={projectId} taskId={p("task")} onClose={closeDrawer} onOpenPull={openPull} />}
      {!p("task") && Number.isInteger(prNum) && prNum > 0 && (
        <PullDrawer key={`p-${projectId}-${prNum}`} projectId={projectId} number={prNum} onClose={closeDrawer} onOpenTask={openTask} />
      )}
      {settingsOpen && <SettingsDrawer key={projectId} projectId={projectId} onClose={() => setSettingsOpen(false)} onSaved={reloadSnap} />}
    </div>
  );
}
