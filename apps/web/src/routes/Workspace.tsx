import type { GitHubPull, ProjectGitHub, Task } from "@aicommander/contracts";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { directApi, type LaneRound, type LaneScreen as LaneScreenData, type LaneView, type LiveSession, type LiveView, liveApi, type NativeAccount } from "../api/direct";
import { api } from "../api/endpoints";
import { type IssueThread, type RemoteAgentView, remoteApi } from "../api/remote";
import { DirectTerminal } from "../components/DirectTerminal";
import { commsApi, type SwitchOperation, switchApi } from "../api/comms";
import { ControlBar, IncidentsPanel, MessagesPanel, OpenSwitches, SwitchProgress } from "../components/ProjectOps";
import { NotifyCard } from "../components/NotifyCard";
import { DelegationPanel } from "../components/DelegationPanel";
import { TransferPanel } from "../components/Transfer";
import { SecretaryPanel } from "../components/Secretary";
import { AgentTreePanel } from "../components/AgentTree";
import { Board } from "../components/Board";
import { usePersistentState } from "../lib/hooks";
import { Badge, Button, Icon, Loading, StateBox, type Tone } from "../components/ui";
import type { IconName } from "../icons";
import { relativeTime } from "../lib/format";

/*
 * The project screen: one place to work in a project.
 *
 * - The big area is the selected Claude Code session's own terminal, with a composer under it.
 *   What the owner types goes to that session exactly as typed (Direct mode: no model in between).
 * - The column beside it is a live view of everything else: every session Commander can see in
 *   the project (Commander's own, configured sources, and tmux servers found by themselves in the
 *   project's linked containers), what each one is doing and its last lines, the agent channel,
 *   tasks, branches and pull requests. A session that starts anywhere shows up within seconds.
 *
 * The other pages stay reachable from the menu; nothing here needs a form.
 */

const LIVE_MS = 3000;
const SLOW_MS = 20000;

const stateTone: Record<LiveSession["state"], Tone> = { working: "primary", waiting: "warning", idle: "success", stopped: "neutral", unknown: "neutral" };
const stateText: Record<LiveSession["state"], string> = { working: "Working", waiting: "Needs you", idle: "Ready", stopped: "Stopped", unknown: "Running" };

const keyOf = (s: Pick<LiveSession, "source" | "name">) => `${s.source}/${s.name}`;

/** Polls while the page is visible; a hidden tab stops asking. */
function usePoll<T>(fetcher: (signal: AbortSignal) => Promise<T>, ms: number, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const ref = useRef(fetcher);
  ref.current = fetcher;
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ac: AbortController | null = null;
    const run = () => {
      timer = null;
      if (stop) return;
      if (document.visibilityState === "hidden") {
        timer = setTimeout(run, ms);
        return;
      }
      ac = new AbortController();
      ref
        .current(ac.signal)
        .then(
          (d) => {
            if (stop) return;
            setData(d);
            setError(null);
          },
          (e: unknown) => {
            if (stop || ac?.signal.aborted) return;
            setError(e instanceof ApiRequestError ? e.message : String(e));
          },
        )
        .finally(() => {
          if (!stop) timer = setTimeout(run, ms);
        });
    };
    run();
    const vis = () => {
      if (document.visibilityState === "visible" && timer) {
        clearTimeout(timer);
        run();
      }
    };
    document.addEventListener("visibilitychange", vis);
    return () => {
      stop = true;
      ac?.abort();
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", vis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, ms]);
  return { data, error, refresh: useCallback(() => setTick((t) => t + 1), []) };
}

function storedPick(pid: string): string | null {
  try {
    return localStorage.getItem(`ac.work.${pid}`);
  } catch {
    return null;
  }
}
function storePick(pid: string, key: string | null) {
  try {
    if (key) localStorage.setItem(`ac.work.${pid}`, key);
    else localStorage.removeItem(`ac.work.${pid}`);
  } catch {
    /* private window */
  }
}

/** The session to show when the owner has not picked one: the last one used, else orch, else the first Claude Code session. */
export function defaultPick(sessions: LiveSession[], remembered: string | null): LiveSession | null {
  const usable = sessions.filter((s) => s.running || s.direct);
  return (
    usable.find((s) => keyOf(s) === remembered) ??
    usable.find((s) => s.claude && s.name === "orch") ??
    usable.find((s) => s.claude && s.running) ??
    usable.find((s) => s.claude) ??
    null
  );
}

export function Workspace() {
  const { projectId = "" } = useParams();
  const live = usePoll((signal) => liveApi.live(projectId, signal), LIVE_MS, [projectId]);
  const tasks = usePoll((signal) => api.tasks(projectId, signal).then((o) => o.data?.tasks ?? []), SLOW_MS, [projectId]);
  const gh = usePoll((signal) => api.projectGitHub(projectId, signal).then((o) => ({ data: o.data, why: o.errors?.[0]?.message ?? null })), SLOW_MS * 3, [projectId]);
  const [picked, setPicked] = useState<string | null>(() => storedPick(projectId));
  const [mobileTab, setMobileTab] = useState<"work" | "overview">("work");
  /** The main area shows the picked session's terminal or the project board. */
  const [mainView, setMainView] = usePersistentState<"terminal" | "board">("ac.workView", "terminal");

  const sessions = live.data?.sessions ?? [];
  const remote = usePoll((signal) => remoteApi.list(projectId, signal), SLOW_MS * 3, [projectId]);
  const comms = usePoll((signal) => commsApi.messages(projectId, signal), 4000, [projectId]);
  const commsAgents = usePoll((signal) => commsApi.agents(projectId, signal), 20_000, [projectId]);
  const agentNames = (commsAgents.data ?? []).map((a) => a.name).filter((n) => !n.includes("~"));
  const laneTarget = picked?.startsWith("glm/") && live.data?.lane ? picked.slice(4) : null;
  const remoteTarget = picked?.startsWith("remote/")
    ? (() => {
        const [, name = "", n = ""] = picked.split("/");
        const agent = remote.data?.find((a) => a.name === name);
        return agent && Number(n) > 0 ? { agent, issue: Number(n) } : null;
      })()
    : null;
  const current = live.data && picked !== "none" && !laneTarget && !picked?.startsWith("remote/") ? defaultPick(sessions, picked) : null;
  const openRemote = (name: string, n: number) => {
    setMainView("terminal");
    setPicked(`remote/${name}/${n}`);
    storePick(projectId, `remote/${name}/${n}`);
    setMobileTab("work");
  };
  const openLane = (target: string) => {
    setMainView("terminal");
    setPicked(`glm/${target}`);
    storePick(projectId, `glm/${target}`);
    setMobileTab("work");
  };

  const pick = (s: LiveSession) => {
    setMainView("terminal");
    setPicked(keyOf(s));
    storePick(projectId, keyOf(s));
    setMobileTab("work");
  };
  /** Opens a session's terminal from the agent tree or a secretary request (by source and tmux name). */
  const openByName = (source: string, name: string) => {
    const s = sessions.find((x) => x.source === source && x.name === name);
    if (s) pick(s);
    else {
      setMainView("terminal");
      setPicked(`${source}/${name}`);
      storePick(projectId, `${source}/${name}`);
      setMobileTab("work");
      live.refresh();
    }
  };

  if (!live.data && live.error) {
    return (
      <StateBox icon="cloud_off" tone="warning" title="Could not load this project" action={<Button onClick={live.refresh}>Retry</Button>}>
        {live.error}
      </StateBox>
    );
  }
  if (!live.data) return <Loading label="Looking for sessions…" />;

  const needsYou = sessions.filter((s) => s.state === "waiting").length;
  return (
    <div className="flex flex-col gap-gutter-sm lg:h-[calc(100vh-7.5rem)] min-h-0">
      <div className="lg:hidden flex gap-gutter-xs" role="tablist" aria-label="Project screen">
        <TabButton
          active={mobileTab === "work" && mainView === "terminal"}
          onClick={() => {
            setMobileTab("work");
            setMainView("terminal");
          }}
          icon="terminal"
          label={current ? current.title : "Work"}
        />
        <TabButton
          active={mobileTab === "work" && mainView === "board"}
          onClick={() => {
            setMobileTab("work");
            setMainView("board");
          }}
          icon="grid_view"
          label="Board"
        />
        <TabButton active={mobileTab === "overview"} onClick={() => setMobileTab("overview")} icon="monitoring" label={`Everything (${sessions.length})`} badge={needsYou} />
      </div>
      {live.data.paused && (
        <p role="status" className="p-gutter-sm rounded bg-warning-container text-on-warning-container font-body text-body-sm">
          AI actions are paused (Backup &amp; Recovery): sessions open watch-only.
        </p>
      )}
      <div className="hidden lg:flex gap-gutter-xs" role="tablist" aria-label="Main area">
        <TabButton active={mainView === "terminal"} onClick={() => setMainView("terminal")} icon="terminal" label={current ? current.title : "Terminal"} />
        <TabButton active={mainView === "board"} onClick={() => setMainView("board")} icon="grid_view" label="Board" />
      </div>
      <div className="flex-1 min-h-0 flex flex-col lg:flex-row gap-gutter-md">
        <section
          className={`${mobileTab === "work" ? "flex" : "hidden"} lg:flex lg:flex-1 min-w-0 h-[calc(100dvh-14rem)] min-h-[20rem] lg:h-auto lg:min-h-0 flex-col rounded-md bg-surface-container-lowest overflow-hidden`}
          aria-label="Work"
        >
          {mainView === "board" ? (
            <Board
              projectId={projectId}
              onOpenSession={(name) => {
                const s = sessions.find((x) => x.name === name || x.title === name);
                if (!s) return false;
                pick(s);
                return true;
              }}
            />
          ) : remoteTarget ? (
            <IssueScreen
              key={`${remoteTarget.agent.name}/${remoteTarget.issue}`}
              projectId={projectId}
              agent={remoteTarget.agent}
              issue={remoteTarget.issue}
              onOpen={openRemote}
              onClose={() => {
                setPicked("none");
                storePick(projectId, null);
              }}
            />
          ) : laneTarget ? (
            <LaneScreenView
              key={laneTarget}
              projectId={projectId}
              target={laneTarget}
              lane={live.data.lane!}
              onOpen={openLane}
              onClose={() => {
                setPicked("none");
                storePick(projectId, null);
              }}
            />
          ) : current ? (
            <DirectTerminal
              key={keyOf(current)}
              projectId={projectId}
              source={current.source}
              session={current.name}
              label={`${current.title} · ${current.sourceKind === "commander" ? "started here" : current.sourceLabel}`}
              watchOnly={false}
              bigComposer
              onClose={() => {
                setPicked("none");
                storePick(projectId, null);
                live.refresh();
              }}
            />
          ) : (
            <NoSession
              projectId={projectId}
              disabled={live.data.paused}
              onStarted={(name) => {
                const k = `commander/${name}`;
                setPicked(k);
                storePick(projectId, k);
                live.refresh();
              }}
            />
          )}
        </section>
        <aside
          className={`${mobileTab === "overview" ? "flex" : "hidden"} lg:flex w-full lg:w-[26rem] shrink-0 flex-col gap-gutter-md min-h-0 lg:overflow-y-auto`}
          aria-label="Everything in this project"
        >
          <SecretaryPanel projectId={projectId} agents={agentNames} onOpenSession={(name) => openByName("commander", name)} />
          <AgentTreePanel projectId={projectId} onOpen={openByName} />
          <TransferPanel projectId={projectId} sessions={sessions} paused={live.data.paused} onChanged={live.refresh} />
          <Agents view={live.data} current={current} onPick={pick} projectId={projectId} onChanged={live.refresh} laneTarget={laneTarget} onOpenLane={openLane} remote={remote.data} remoteError={remote.error} remotePicked={remoteTarget ? remoteTarget.agent.name : null} onOpenRemote={openRemote} onRemoteChanged={remote.refresh} />
          <OpenSwitches projectId={projectId} accountName={(c) => accountName(c, null)} />
          <Problems view={live.data} />
          <HelperUpdate command={live.data.helperUpdate ?? null} />
          <IncidentsPanel projectId={projectId} />
          <MessagesPanel projectId={projectId} paused={live.data.paused} msgs={comms} />
          <NotifyCard />
          <DelegationPanel projectId={projectId} />
          <ControlBar projectId={projectId} control={comms.data?.control ?? null} onChanged={comms.refresh} />
          <Channel view={live.data} />
          <Tasks tasks={tasks.data} error={tasks.error} projectId={projectId} />
          <Code view={live.data} gh={gh.data} ghError={gh.error} projectId={projectId} />
          <Link
            to={`/p/${encodeURIComponent(projectId)}/more`}
            className="press self-start flex items-center gap-gutter-xs px-gutter-md py-2 rounded-full font-label text-label-md text-on-surface-variant hover:bg-surface-container"
          >
            <Icon name="more_horiz" /> All other pages
          </Link>
        </aside>
      </div>
    </div>
  );
}

function TabButton({ active, onClick, icon, label, badge = 0 }: { active: boolean; onClick: () => void; icon: IconName; label: string; badge?: number }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`flex-1 min-w-0 flex items-center justify-center gap-gutter-xs px-gutter-sm py-2 rounded-full font-label text-label-md ${active ? "bg-primary text-on-primary" : "bg-surface-container-low text-on-surface-variant"}`}
    >
      <Icon name={icon} size={16} />
      <span className="truncate">{label}</span>
      {badge > 0 && <span className="min-w-5 h-5 px-1 rounded-full bg-warning text-on-warning text-[11px] leading-5">{badge}</span>}
    </button>
  );
}

function Panel({ title, icon, children, aside }: { title: string; icon: IconName; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-sm" aria-label={title}>
      <div className="flex items-center justify-between gap-gutter-sm">
        <h2 className="flex items-center gap-gutter-xs font-title text-title-sm">
          <Icon name={icon} size={18} /> {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** No session yet: one button starts Claude Code in the project's folder. */
function NoSession({ projectId, disabled, onStarted }: { projectId: string; disabled: boolean; onStarted: (name: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <StateBox
      icon="terminal"
      title="Start working"
      action={
        <Button
          variant="primary"
          disabled={busy || disabled}
          onClick={() => {
            setBusy(true);
            setError(null);
            directApi.start(projectId, { accountId: null, title: "Claude Code" }).then(
              (r) => onStarted(r.name),
              (e: unknown) => {
                setBusy(false);
                setError(e instanceof ApiRequestError ? e.message : String(e));
              },
            );
          }}
        >
          <Icon name="play_arrow" /> Start Claude Code here
        </Button>
      }
    >
      Pick a session on the right, or start Claude Code in this project&apos;s folder. What you type goes to it directly, exactly as typed.
      {error && (
        <span role="alert" className="block mt-gutter-sm text-error">
          {error}
        </span>
      )}
    </StateBox>
  );
}

const RANK = ["orch", "tl"];
/** Needs you first, then orch and tl, then other Claude Code sessions, then the rest. */
export function sortSessions(sessions: LiveSession[]): LiveSession[] {
  const r = (s: LiveSession) => (RANK.includes(s.name) ? RANK.indexOf(s.name) : RANK.length);
  return [...sessions].sort(
    (a, b) => Number(b.state === "waiting") - Number(a.state === "waiting") || r(a) - r(b) || Number(b.claude) - Number(a.claude) || Number(b.running) - Number(a.running) || a.title.localeCompare(b.title),
  );
}

function Agents({
  view,
  current,
  onPick,
  projectId,
  onChanged,
  laneTarget,
  onOpenLane,
  remote,
  remoteError,
  remotePicked,
  onOpenRemote,
  onRemoteChanged,
}: {
  view: LiveView;
  current: LiveSession | null;
  onPick: (s: LiveSession) => void;
  projectId: string;
  onChanged: () => void;
  laneTarget: string | null;
  onOpenLane: (target: string) => void;
  remote: RemoteAgentView[] | null;
  remoteError: string | null;
  remotePicked: string | null;
  onOpenRemote: (name: string, n: number) => void;
  onRemoteChanged: () => void;
}) {
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = sortSessions(view.sessions);
  // Containers Commander can read but where nothing runs yet: said once, so a missing agent is explained.
  const empty = [...new Set(view.sources.filter((src) => src.kind === "docker" && src.state === "ok" && !view.sessions.some((x) => x.source === src.id)).map((src) => src.label.replace(/ \(user .*\)$/, "")))].filter(
    (c) => !view.sessions.some((x) => x.sourceLabel.replace(/ \(user .*\)$/, "") === c),
  );
  return (
    <Panel
      title={`Agents & sessions (${list.length})`}
      icon="smart_toy"
      aside={
        <Button
          className="py-1 px-gutter-sm"
          title="Start another Claude Code session in this project's folder"
          disabled={starting || view.paused}
          onClick={() => {
            setStarting(true);
            setError(null);
            directApi.start(projectId, { accountId: null, title: `Claude Code ${list.filter((s) => s.sourceKind === "commander").length + 1}` }).then(
              () => {
                setStarting(false);
                onChanged();
              },
              (e: unknown) => {
                setStarting(false);
                setError(e instanceof ApiRequestError ? e.message : String(e));
              },
            );
          }}
        >
          <Icon name="add" size={16} /> New
        </Button>
      }
    >
      {error && (
        <p role="alert" className="font-body text-body-sm text-error">
          {error}
        </p>
      )}
      {list.length === 0 && !view.lane && !(remote ?? []).length && <p className="font-body text-body-sm text-on-surface-variant">No sessions yet. Sessions in this project&apos;s containers appear here by themselves as soon as they start.</p>}
      <ul className="flex flex-col gap-gutter-xs">
        {list.map((s) => (
          <AgentCard key={keyOf(s)} s={s} selected={!!current && keyOf(current) === keyOf(s)} onPick={() => onPick(s)} projectId={projectId} onChanged={onChanged} />
        ))}
      </ul>
      {view.lane && <LaneCard lane={view.lane} selected={laneTarget} onOpen={onOpenLane} />}
      {(remote ?? []).map((a) => (
        <RemoteCard key={a.name} agent={a} selected={remotePicked === a.name} onOpen={onOpenRemote} />
      ))}
      <AddRemote projectId={projectId} existing={remote ?? []} error={remoteError} onChanged={onRemoteChanged} />
      {empty.length > 0 && (
        <p className="font-body text-body-sm text-on-surface-variant" dir="auto">
          No tmux sessions in {empty.join(", ")} right now. They show up here when one starts.
        </p>
      )}
    </Panel>
  );
}

const roundTone: Record<LaneRound["state"], Tone> = { working: "primary", queued: "warning", answered: "success" };
const roundText: Record<LaneRound["state"], string> = { working: "Working", queued: "Waiting", answered: "Answered" };

/** The GLM coder lane: a service, not a session. Its rounds are the GLM sub-agents at work. */
function LaneCard({ lane, selected, onOpen }: { lane: LaneView; selected: string | null; onOpen: (target: string) => void }) {
  const working = lane.rounds.filter((r) => r.state === "working");
  const queued = lane.rounds.filter((r) => r.state === "queued");
  const status = lane.paused ? `Paused: ${lane.paused}` : lane.alive === false ? `No sign of the service since ${lane.heartbeatAt ? relativeTime(lane.heartbeatAt) : "?"}` : working.length ? `${working.length} round${working.length === 1 ? "" : "s"} at work` : "Waiting for requests";
  const dot = lane.paused || lane.alive === false ? "bg-warning" : working.length ? "bg-primary animate-pulse" : "bg-success";
  return (
    <div className={`enter-up rounded bg-surface-container-low p-gutter-sm flex flex-col gap-1 ${selected ? "ring-2 ring-primary" : ""}`}>
      <button type="button" onClick={() => onOpen("serve")} className="text-start flex items-center justify-between gap-gutter-xs" aria-label={`Open the ${lane.name} service log`}>
        <span className="flex items-center gap-gutter-xs min-w-0">
          <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${dot}`} aria-hidden="true" />
          <span className="font-title text-title-sm truncate">{lane.name}</span>
        </span>
        <Badge tone={lane.paused || lane.alive === false ? "warning" : working.length ? "primary" : "success"}>{working.length ? "Working" : lane.paused ? "Paused" : "Ready"}</Badge>
      </button>
      <span className="font-body text-body-sm text-on-surface-variant">
        GLM coder lane · {status}
        {lane.dailyCap ? ` · today ${lane.startedToday}/${lane.dailyCap}` : ""}
        {lane.parallel ? ` · up to ${lane.parallel} at once` : ""}
        {queued.length ? ` · ${queued.length} waiting` : ""}
      </span>
      <ul className="flex flex-col gap-1">
        {lane.rounds.slice(0, 8).map((r) => (
          <li key={r.id} className={`rounded bg-surface-container ${selected === r.id ? "ring-2 ring-primary" : ""}`}>
            <button type="button" onClick={() => onOpen(r.id)} className="w-full text-start p-gutter-xs flex flex-col gap-0.5" aria-label={`Open round ${r.id}`}>
            <div className="flex items-center justify-between gap-gutter-xs">
              <span className="font-body text-body-sm truncate" dir="auto" title={r.id}>
                {r.role ? <span className="text-primary font-semibold">{r.role} </span> : null}
                {r.summary}
              </span>
              <Badge tone={roundTone[r.state]}>{roundText[r.state]}</Badge>
            </div>
            <span className="font-label text-label-sm text-on-surface-variant truncate" dir="ltr">
              {r.branch ?? r.id}
              {r.updatedAt ? ` · ${relativeTime(r.updatedAt)}` : ""}
              {r.state === "working" ? ` · ${r.commits.length} commit${r.commits.length === 1 ? "" : "s"}${r.uncommitted ? `, ${r.uncommitted} file${r.uncommitted === 1 ? "" : "s"} changing` : ""}` : ""}
            </span>
            {r.state === "working" && r.commits[0] && (
              <span className="font-body text-body-sm truncate" dir="auto">
                Last: {r.commits[0]}
              </span>
            )}
            {r.log && r.log.length > 0 && r.state === "working" && (
              <pre className="rounded bg-[#11111b] text-[#cdd6f4] p-gutter-xs font-mono text-[11px] leading-tight whitespace-pre-wrap break-all max-h-24 overflow-hidden" dir="ltr">
                {r.log.slice(-4).join("\n")}
              </pre>
            )}
            {r.state === "answered" && r.outcome && (
              <span className="font-body text-body-sm text-on-surface-variant line-clamp-2" dir="auto">
                {r.outcome}
              </span>
            )}
            </button>
          </li>
        ))}
      </ul>
      {lane.logFix && working.length > 0 && (
        <details className="font-body text-body-sm text-on-surface-variant">
          <summary className="cursor-pointer">See each round&apos;s live log too</summary>
          Run once as root (lets Commander pass the runner folder; its keys stay unreadable):
          <pre className="mt-1 p-gutter-xs rounded bg-surface-container font-mono text-mono-sm whitespace-pre-wrap break-all" dir="ltr">
            {lane.logFix}
          </pre>
        </details>
      )}
    </div>
  );
}

/** An agent on another computer, seen through the GitHub issues its account writes in. */
function RemoteCard({ agent, selected, onOpen }: { agent: RemoteAgentView; selected: boolean; onOpen: (name: string, n: number) => void }) {
  const t = agent.thread;
  const last = t?.comments[t.comments.length - 1];
  const fresh = agent.lastAt ? Date.now() - Date.parse(agent.lastAt) < 30 * 60_000 : false;
  return (
    <div className={`enter-up rounded bg-surface-container-low ${selected ? "ring-2 ring-primary" : ""}`}>
      <button type="button" disabled={!t} onClick={() => t && onOpen(agent.name, t.number)} className="w-full text-start p-gutter-sm flex flex-col gap-1" aria-label={`Open ${agent.name}'s conversation`}>
        <div className="flex items-center justify-between gap-gutter-xs">
          <span className="flex items-center gap-gutter-xs min-w-0">
            <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${agent.error ? "bg-warning" : fresh ? "bg-primary" : "bg-success"}`} aria-hidden="true" />
            <span className="font-title text-title-sm truncate">{agent.name}</span>
          </span>
          <Badge tone={agent.error ? "warning" : fresh ? "primary" : "neutral"}>{agent.error ? "Can't read" : fresh ? "Active" : agent.lastAt ? "Quiet" : "No messages"}</Badge>
        </div>
        <span className="font-body text-body-sm text-on-surface-variant truncate">
          Another computer · GitHub {agent.login}
          {agent.lastAt ? ` · wrote ${relativeTime(agent.lastAt)}` : ""}
        </span>
        {agent.error && (
          <span className="font-body text-body-sm text-error break-words" dir="auto">
            {agent.error}
          </span>
        )}
        {t && (
          <span className="font-body text-body-sm truncate" dir="auto">
            #{t.number} {t.title}
          </span>
        )}
        {last && (
          <span className="font-body text-body-sm text-on-surface-variant line-clamp-3 whitespace-pre-wrap break-words" dir="auto">
            <span className="text-primary font-semibold">{last.author}:</span> {last.body}
          </span>
        )}
      </button>
    </div>
  );
}

/** One place to name an agent that works on another computer: its name and its GitHub account. */
function AddRemote({ projectId, existing, error, onChanged }: { projectId: string; existing: RemoteAgentView[]; error: string | null; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [login, setLogin] = useState("");
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  if (!open)
    return (
      <div className="flex flex-col gap-1">
        {error && <span className="font-body text-body-sm text-error">{error}</span>}
        <button type="button" className="self-start font-label text-label-md text-primary hover:underline" onClick={() => setOpen(true)}>
          + Agent on another computer (talks through GitHub)
        </button>
      </div>
    );
  const save = () => {
    setBusy(true);
    setWhy(null);
    remoteApi
      .set(projectId, [...existing.map((a) => ({ name: a.name, login: a.login })), { name: name.trim(), login: login.trim().replace(/^@/, "") }])
      .then(
        () => {
          setOpen(false);
          setName("");
          setLogin("");
          onChanged();
        },
        (e: unknown) => setWhy(e instanceof ApiRequestError ? e.message : String(e)),
      )
      .finally(() => setBusy(false));
  };
  return (
    <div className="flex flex-col gap-gutter-xs rounded bg-surface-container-low p-gutter-sm">
      <span className="font-body text-body-sm text-on-surface-variant">Commander shows what this agent writes in this project&apos;s GitHub issues.</span>
      <div className="flex gap-gutter-xs">
        <input className="flex-1 min-w-0 rounded border border-outline-variant bg-surface px-2 py-1 font-body text-body-sm" placeholder="Name (m2)" value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" />
        <input className="flex-1 min-w-0 rounded border border-outline-variant bg-surface px-2 py-1 font-body text-body-sm" placeholder="GitHub account" value={login} onChange={(e) => setLogin(e.target.value)} aria-label="GitHub account" dir="ltr" />
      </div>
      {why && <span className="font-body text-body-sm text-error">{why}</span>}
      <div className="flex gap-gutter-xs">
        <Button disabled={busy || !name.trim() || !login.trim()} className="py-1 px-gutter-sm" onClick={save}>
          Add
        </Button>
        <Button onClick={() => setOpen(false)} className="py-1 px-gutter-sm">
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** The conversation of a remote agent's issue, read-only, refreshed every 30 s; replies go on GitHub. */
function IssueScreen({ projectId, agent, issue, onOpen, onClose }: { projectId: string; agent: RemoteAgentView; issue: number; onOpen: (name: string, n: number) => void; onClose: () => void }) {
  const thread = usePoll<IssueThread>((signal) => remoteApi.issue(projectId, agent.name, issue, signal), 30_000, [projectId, agent.name, issue]);
  const box = useRef<HTMLDivElement | null>(null);
  const count = thread.data?.comments.length ?? 0;
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [count]);
  const t = thread.data;
  return (
    <div className="flex flex-col min-h-0 h-full">
      <header className="flex items-center justify-between gap-gutter-xs px-gutter-md py-gutter-xs border-b border-outline-variant">
        <span className="flex items-center gap-gutter-xs min-w-0 font-title text-title-sm">
          <Icon name="forum" size={18} />
          <span className="truncate" dir="auto">
            {agent.name} · #{issue} {t?.title ?? ""}
          </span>
          <Badge tone="neutral">read-only</Badge>
        </span>
        <span className="flex items-center gap-gutter-xs shrink-0">
          {t?.url && (
            <a href={t.url} target="_blank" rel="noreferrer" className="press px-gutter-sm py-1 rounded-full bg-primary text-on-primary font-label text-label-md">
              Reply on GitHub
            </a>
          )}
          <Button className="py-1 px-gutter-sm" onClick={onClose}>
            Close
          </Button>
        </span>
      </header>
      {agent.issues.length > 1 && (
        <div className="flex gap-gutter-xs px-gutter-md py-gutter-xs overflow-x-auto border-b border-outline-variant">
          {agent.issues.map((i) => (
            <button
              key={i.number}
              type="button"
              onClick={() => onOpen(agent.name, i.number)}
              className={`shrink-0 px-gutter-sm py-0.5 rounded-full font-label text-label-sm ${i.number === issue ? "bg-primary text-on-primary" : "bg-surface-container-low text-on-surface-variant"}`}
              title={i.title}
            >
              #{i.number}
              {i.state === "closed" ? " (closed)" : ""}
            </button>
          ))}
        </div>
      )}
      {thread.error && !t && <p className="p-gutter-md font-body text-body-sm text-error">{thread.error}</p>}
      <div ref={box} className="flex-1 min-h-0 overflow-auto p-gutter-md flex flex-col gap-gutter-sm">
        {!t && !thread.error && <p className="font-body text-body-sm text-on-surface-variant">Loading…</p>}
        {t && t.commentCount > t.comments.length && (
          <p className="font-body text-body-sm text-on-surface-variant">
            Showing the last {t.comments.length} of {t.commentCount} comments.
          </p>
        )}
        {t?.comments.map((c) => {
          const mine = c.author.toLowerCase() === agent.login.toLowerCase();
          return (
            <article key={c.id} className={`rounded p-gutter-sm flex flex-col gap-1 max-w-[92%] ${mine ? "bg-primary-container self-start" : "bg-surface-container-low self-end"}`}>
              <span className="font-label text-label-sm text-on-surface-variant">
                <span className={mine ? "text-primary font-semibold" : "font-semibold"}>{mine ? agent.name : c.author}</span> · {relativeTime(c.at)}
              </span>
              <span className="font-body text-body-sm whitespace-pre-wrap break-words" dir="auto">
                {c.body}
              </span>
            </article>
          );
        })}
      </div>
    </div>
  );
}

/** A read-only screen of the GLM lane: the service log, or one round's log and what it changed so far. */
function LaneScreenView({ projectId, target, lane, onOpen, onClose }: { projectId: string; target: string; lane: LaneView; onOpen: (t: string) => void; onClose: () => void }) {
  const screen = usePoll<LaneScreenData>((signal) => liveApi.glm(projectId, target, signal), 2000, [projectId, target]);
  const round = lane.rounds.find((r) => r.id === target);
  const box = useRef<HTMLPreElement | null>(null);
  const stick = useRef(true);
  const text = screen.data ? [...(screen.data.log ?? []), ...(screen.data.log === null && screen.data.activity.length ? screen.data.activity : [])].join("\n") : "";
  useEffect(() => {
    if (box.current && stick.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  return (
    <div className="flex flex-col min-h-0 h-full">
      <header className="flex items-center justify-between gap-gutter-xs px-gutter-md py-gutter-xs border-b border-outline-variant">
        <span className="flex items-center gap-gutter-xs min-w-0 font-title text-title-sm">
          <Icon name="smart_toy" size={18} />
          <span className="truncate" dir="auto">
            {lane.name} · {round ? `${round.role ? `${round.role}: ` : ""}${round.summary}` : "service log"}
          </span>
          <Badge tone="neutral">read-only</Badge>
        </span>
        <span className="flex items-center gap-gutter-xs shrink-0">
          {target !== "serve" && (
            <Button className="py-1 px-gutter-sm" onClick={() => onOpen("serve")}>
              Service log
            </Button>
          )}
          <Button className="py-1 px-gutter-sm" onClick={onClose} aria-label="Close this view">
            Close
          </Button>
        </span>
      </header>
      {screen.error && !screen.data && <p className="p-gutter-md font-body text-body-sm text-error">{screen.error}</p>}
      <pre
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="flex-1 min-h-0 overflow-auto m-0 p-gutter-sm bg-[#11111b] text-[#cdd6f4] font-mono text-[12px] leading-snug whitespace-pre-wrap break-words"
        dir="ltr"
        aria-live="off"
      >
        {screen.data ? text || (screen.data.log === null ? "Nothing to show from this round's folder yet." : "The log is empty so far.") : "Loading…"}
      </pre>
      {screen.data?.log === null && (
        <div className="px-gutter-md py-gutter-xs border-t border-outline-variant font-body text-body-sm text-on-surface-variant flex flex-col gap-1">
          {target === "serve" ? "The service log is in a root-only folder." : "Shown: what this round committed and is changing. Its live log is in a root-only folder."} Run this once on the server as root to see the live log here (the keys in that folder stay unreadable):
          <code className="font-mono text-mono-sm break-all" dir="ltr">
            {screen.data.logFix}
          </code>
        </div>
      )}
      {screen.data?.log !== null && screen.data?.activity.length ? (
        <div className="px-gutter-md py-gutter-xs border-t border-outline-variant font-mono text-mono-sm text-on-surface-variant max-h-24 overflow-auto" dir="ltr">
          {screen.data.activity.slice(0, 12).map((l) => (
            <div key={l}>{l}</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function AgentCard({ s, selected, onPick, projectId, onChanged }: { s: LiveSession; selected: boolean; onPick: () => void; projectId: string; onChanged: () => void }) {
  const lines = (s.preview ?? []).filter((l) => l.trim()).slice(-4);
  const dot = s.state === "working" ? "bg-primary animate-pulse" : s.state === "waiting" ? "bg-warning" : s.state === "idle" ? "bg-success" : "bg-outline";
  return (
    <li className={`enter-up rounded bg-surface-container-low ${selected ? "ring-2 ring-primary" : ""}`}>
      <button type="button" onClick={onPick} className="w-full text-start p-gutter-sm flex flex-col gap-1" aria-current={selected ? "true" : undefined} aria-label={`Open ${s.title}`}>
        <div className="flex items-center justify-between gap-gutter-xs">
          <span className="flex items-center gap-gutter-xs min-w-0">
            <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${dot}`} aria-hidden="true" />
            <span className="font-title text-title-sm truncate">{s.title}</span>
          </span>
          <Badge tone={stateTone[s.state]}>{stateText[s.state]}</Badge>
        </div>
        <span className="font-body text-body-sm text-on-surface-variant truncate">
          {s.sourceKind === "commander" ? "Started here" : s.sourceLabel} · {s.claude ? "Claude Code" : s.command || "shell"}
          {s.createdAt ? ` · ${relativeTime(s.createdAt)}` : ""}
        </span>
        {lines.length > 0 && (
          <pre className="mt-1 p-gutter-xs rounded bg-[#16141c] text-[#e8e4f0] font-mono text-[11px] leading-4 whitespace-pre-wrap break-all max-h-24 overflow-hidden" dir="ltr">
            {lines.join("\n")}
          </pre>
        )}
      </button>
      {s.native && <NativeLine s={s} projectId={projectId} onChanged={onChanged} />}
      <ChannelLine s={s} projectId={projectId} onChanged={onChanged} />
    </li>
  );
}

const resumesText = { own: "continuing its own conversation", latest: "continuing the latest conversation in its folder", new: "with a new conversation (another session shares its folder)" } as const;

/** Start or Restart a Claude Code session Commander did not start (orch, tl): same name, same folder. */
function NativeLine({ s, projectId, onChanged }: { s: LiveSession; projectId: string; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const how = resumesText[s.native!.resumes];
  const target = { source: s.source, session: s.name };
  const start = () => {
    setBusy(true);
    setError(null);
    setConfirm(false);
    directApi.startNative(projectId, target).then(
      (r) => {
        setBusy(false);
        setNote(`${r.restarted ? "Restarted" : "Started"} ${resumesText[r.resumes]}, ${r.launch.length ? `with ${r.launch.join(" ")}` : r.launchKnown ? "with no launch flags" : "without launch flags: Commander had not read them yet"}${r.hooks ? ", with Commander's hooks" : ""}.`);
        onChanged();
      },
      (e: unknown) => {
        setBusy(false);
        setError(e instanceof ApiRequestError ? e.message : String(e));
      },
    );
  };
  return (
    <div className="px-gutter-sm pb-gutter-xs font-body text-body-sm text-on-surface-variant flex flex-col gap-1">
      {!s.running || !s.claude ? (
        <>
          <span>{s.running ? "Claude Code was closed in this session." : "Stopped."} Start runs Claude Code again in {s.path}, {how}.</span>
          <span className="flex flex-wrap gap-gutter-xs">
            <Button variant="primary" className="py-0.5" disabled={busy} onClick={start}>
              <Icon name="play_arrow" size={16} /> {busy ? "Starting…" : `Start ${s.name}`}
            </Button>
            <Button
              className="py-0.5"
              disabled={busy}
              onClick={() => void directApi.forgetNative(projectId, target).then(onChanged, (e: unknown) => setError(e instanceof ApiRequestError ? e.message : String(e)))}
            >
              Remove from list
            </Button>
          </span>
        </>
      ) : confirm ? (
        <>
          <span>Restart {s.name}? What it is doing now stops, then Claude Code starts again {how}.</span>
          <span className="flex flex-wrap gap-gutter-xs">
            <Button variant="primary" className="py-0.5" disabled={busy} onClick={start}>
              Yes, restart
            </Button>
            <Button className="py-0.5" disabled={busy} onClick={() => setConfirm(false)}>
              Cancel
            </Button>
          </span>
        </>
      ) : (
        <Button className="self-start py-0.5" disabled={busy} onClick={() => setConfirm(true)} title={`Stop ${s.name} and start Claude Code again, ${how}`}>
          <Icon name="sync" size={16} /> {busy ? "Restarting…" : "Restart"}
        </Button>
      )}
      {note && <span role="status">{note}</span>}
      {error && (
        <span role="alert" className="text-error">
          {error}
        </span>
      )}
      <span>What you type goes to Claude Code directly. Commander only delivers outside messages, when its input box is empty.</span>
      <AccountLine s={s} projectId={projectId} onChanged={onChanged} />
    </div>
  );
}

const accountName = (config: string | null, list: NativeAccount[] | null) => {
  if (!config) return "not known yet";
  const email = list?.find((a) => a.config === config)?.email;
  const folder = config === ".claude" ? "default sign-in" : config.replace(/^\.claude-?/, "") || config;
  return email ? `${email} (${folder})` : folder;
};

/** Which Claude account the session uses, and moving it to another one (same conversation). */
function AccountLine({ s, projectId, onChanged }: { s: LiveSession; projectId: string; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<NativeAccount[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState<NativeAccount | null>(null);
  const [slug, setSlug] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [op, setOp] = useState<SwitchOperation | null>(null);
  const [interrupt, setInterrupt] = useState(false);
  const [last, setLast] = useState<SwitchOperation | null>(null);
  const current = s.native!.account;
  // The last switch of this session stays visible (a refusal is not "nothing happened").
  useEffect(() => {
    const ac = new AbortController();
    switchApi.list(projectId, ac.signal).then(
      (ops) => setLast(ops.filter((o) => o.source === s.source && o.session === s.name).at(-1) ?? null),
      () => undefined,
    );
    return () => ac.abort();
  }, [projectId, s.source, s.name, op?.step]);
  const fail = (e: unknown) => {
    setBusy(false);
    setError(e instanceof ApiRequestError ? e.message : String(e));
  };
  const load = (fresh: boolean) => {
    setError(null);
    directApi.nativeAccounts(projectId, s.source, fresh).then(setList, fail);
  };
  const others = (list ?? []).filter((a) => a.signedIn && a.config !== current);
  // A switch that stopped part-way is finished here first: its recovery, not a new switch.
  const unfinished = last && (last.step === "failed" || last.step === "interrupted") ? last : null;
  if (unfinished && !op)
    return (
      <div className="flex flex-col gap-1">
        <span>Account: {accountName(current, list)}. A switch to {accountName(unfinished.to, list)} stopped part-way: recover it first.</span>
        <SwitchProgress initial={unfinished} accountName={(c) => accountName(c, list)} onFinished={() => onChanged()} />
      </div>
    );
  return (
    <div className="flex flex-col gap-1">
      <span>
        Account: {accountName(current, list)}
        {!open && (
          <button
            type="button"
            className="ms-gutter-xs text-primary hover:underline"
            onClick={() => {
              setOpen(true);
              load(false);
            }}
          >
            Switch account
          </button>
        )}
      </span>
      {open && (
        <div className="flex flex-col gap-1 p-gutter-xs rounded bg-surface-container">
          {!list && !error && <span>Reading the accounts signed in there…</span>}
          {list && !pick && (
            <>
              {others.length ? <span>Move {s.name} to:</span> : <span>No other account is signed in there yet. Add one below.</span>}
              {others.map((a) => (
                <Button key={a.config} className="self-start py-0.5" disabled={busy || !current} onClick={() => setPick(a)}>
                  {accountName(a.config, list)}
                </Button>
              ))}
              <span className="mt-1">Add an account (sign it in once, here):</span>
              <span className="flex flex-wrap gap-gutter-xs items-center">
                <input
                  className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface font-mono text-mono-sm w-32"
                  placeholder="name, e.g. second"
                  aria-label="Account name"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20))}
                />
                <Button
                  className="py-0.5"
                  disabled={busy || !slug}
                  onClick={() => {
                    setBusy(true);
                    setError(null);
                    directApi.nativeSignin(projectId, { source: s.source, account: slug }).then((r) => {
                      setBusy(false);
                      setNote(`Open "${r.session}" in the list (it appears in a few seconds) and sign in with Claude Code's own steps there. When it shows its prompt, type /exit, then press Refresh.`);
                      onChanged();
                    }, fail);
                  }}
                >
                  Sign in
                </Button>
                <Button className="py-0.5" disabled={busy} onClick={() => load(true)}>
                  Refresh
                </Button>
              </span>
            </>
          )}
          {pick && !op && (
            <>
              <span>
                Move {s.name} to {accountName(pick.config, list)}? Claude Code {s.running ? "starts again" : "starts"} there with the same conversation and the same settings. Commander checks the account first and reports success only after it has verified the result.
              </span>
              {s.running && (
                <label className="flex items-center gap-gutter-xs">
                  <input type="checkbox" checked={interrupt} onChange={(e) => setInterrupt(e.target.checked)} /> If it is busy or Commander cannot tell, interrupt it (otherwise the switch waits for a clearly idle session)
                </label>
              )}
              <span className="flex flex-wrap gap-gutter-xs">
                <Button
                  variant="primary"
                  className="py-0.5"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    setError(null);
                    switchApi.start(projectId, { source: s.source, session: s.name, account: pick.config, mode: interrupt ? "interrupt" : "idle" }).then((o) => {
                      setBusy(false);
                      setOp(o);
                    }, fail);
                  }}
                >
                  {busy ? "Starting…" : "Yes, move it"}
                </Button>
                <Button className="py-0.5" disabled={busy} onClick={() => setPick(null)}>
                  Cancel
                </Button>
              </span>
            </>
          )}
          {op && (
            <SwitchProgress
              initial={op}
              accountName={(c) => accountName(c, list)}
              onFinished={(o) => {
                if (o.step === "committed") setNote(`${s.name} now runs on ${accountName(o.to, list)}, same conversation (verified).`);
                onChanged();
              }}
            />
          )}
          <Button
            variant="ghost"
            className="self-start py-0.5"
            onClick={() => {
              setOpen(false);
              setPick(null);
              setOp(null);
            }}
          >
            Close
          </Button>
        </div>
      )}
      {note && <span role="status">{note}</span>}
      {!open && last && (last.step === "refused" || last.step === "failed" || last.step === "interrupted") && (
        <span className={last.step === "refused" ? "text-on-surface-variant" : "text-error"}>
          Last switch to {accountName(last.to, list)} {relativeTime(last.finishedAt ?? last.requestedAt)}: {last.step === "refused" ? "refused, nothing changed" : last.step}. {last.failure?.reason}
        </span>
      )}
      {error && (
        <span role="alert" className="text-error">
          {error}
        </span>
      )}
    </div>
  );
}

/** Agent channel status of one session; a button only when Commander could not connect it by itself. */
function ChannelLine({ s, projectId, onChanged }: { s: LiveSession; projectId: string; onChanged: () => void }) {
  const [cmd, setCmd] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const c = s.channel;
  const base = "px-gutter-sm pb-gutter-sm font-body text-body-sm text-on-surface-variant flex flex-col gap-1";
  if (c.state === "connected")
    return (
      <p className={base}>
        <span>
          Channel: <span className="font-mono text-mono-sm">{c.name}</span>
          {c.restartNeeded ? " (its tools load after it restarts)" : ""}
        </span>
        {c.memory === "commander" && <span>Memory: in Commander (its own auto-memory is off)</span>}
        {c.memory === "failed" && <span>Memory: still in its account ({c.memoryReason})</span>}
      </p>
    );
  if (c.state === "connecting") return <p className={base}>Connecting to the agent channel…</p>;
  if (c.state === "at-next-start") return <p className={base}>Joins the agent channel when it next starts</p>;
  if (!s.claude) return null;
  return (
    <div className={base}>
      <span>{c.reason}</span>
      {!cmd && c.button && (
        <Button
          className="self-start py-0.5"
          onClick={() => {
            setError(null);
            directApi.connect(projectId, { source: s.source, session: s.name, name: s.name }).then(
              (r) => {
                setCmd(r.commands[0]?.command ?? "");
                onChanged();
              },
              (e: unknown) => setError(e instanceof ApiRequestError ? e.message : String(e)),
            );
          }}
        >
          <Icon name="hub" size={16} /> Connect to the channel
        </Button>
      )}
      {cmd && (
        <>
          <span>Run this once inside that session&apos;s container, as its user (shown only now):</span>
          <pre className="p-gutter-xs rounded bg-surface-container font-mono text-mono-sm whitespace-pre-wrap break-all" dir="ltr">
            {cmd}
          </pre>
          <Button className="self-start py-0.5" onClick={() => void navigator.clipboard?.writeText(cmd)}>
            Copy
          </Button>
        </>
      )}
      {error && (
        <span role="alert" className="text-error">
          {error}
        </span>
      )}
    </div>
  );
}

/** The installed docker helper is older than this Commander: one root command updates it. */
function HelperUpdate({ command }: { command: string | null }) {
  if (!command) return null;
  return (
    <Panel title="One step after the update" icon="warning">
      <div className="flex flex-col gap-1 font-body text-body-sm">
        <span>The docker helper on this server is older than this Commander version, so starting, restarting and switching accounts for orch and tl are refused. Run this once on the server as root:</span>
        <pre className="p-gutter-xs rounded bg-surface-container font-mono text-mono-sm whitespace-pre-wrap break-all" dir="ltr">
          {command}
        </pre>
        <Button className="self-start py-0.5" onClick={() => void navigator.clipboard?.writeText(command)}>
          Copy
        </Button>
      </div>
    </Panel>
  );
}

/** Sources Commander cannot read, each with the one thing that fixes it. */
function Problems({ view }: { view: LiveView }) {
  const bad = view.sources.filter((s) => s.state === "error");
  if (!bad.length) return null;
  // Everything one root command fixes is fixed by that one command; the rest is listed with its reason.
  const rest = bad.filter((s) => !(view.fix && s.setup));
  return (
    <Panel title="Can't see these yet" icon="warning">
      {view.fix && (
        <div className="flex flex-col gap-1 font-body text-body-sm">
          <span>
            Commander cannot read <span className="font-semibold">{view.fix.sources.join(", ")}</span> yet. Run this once on the server as root:
          </span>
          <pre className="p-gutter-xs rounded bg-surface-container font-mono text-mono-sm whitespace-pre-wrap break-all" dir="ltr">
            {view.fix.command}
          </pre>
          <Button className="self-start py-0.5" onClick={() => void navigator.clipboard?.writeText(view.fix!.command)}>
            Copy
          </Button>
        </div>
      )}
      {rest.map((s) => (
        <details key={s.id} className="font-body text-body-sm">
          <summary className="cursor-pointer font-title text-title-sm">{s.label}</summary>
          <span className="block font-mono text-mono-sm text-error break-words" dir="ltr">
            {s.error}
          </span>
          {s.sudoers && (
            <pre className="mt-1 p-gutter-xs rounded bg-surface-container font-mono text-mono-sm whitespace-pre-wrap break-all" dir="ltr">
              {s.sudoers}
            </pre>
          )}
        </details>
      ))}
    </Panel>
  );
}

function Channel({ view }: { view: LiveView }) {
  const msgs = [...view.channel].reverse().slice(0, 15);
  return (
    <Panel title="Agent channel" icon="forum">
      {msgs.length === 0 && <p className="font-body text-body-sm text-on-surface-variant">No messages between agents yet.</p>}
      <ul className="flex flex-col gap-gutter-xs">
        {msgs.map((m) => (
          <li key={m.id} className="enter-up rounded bg-surface-container-low p-gutter-sm flex flex-col gap-0.5">
            <span className="font-label text-label-sm text-on-surface-variant">
              <span className="text-primary font-semibold">{m.from}</span>
              {m.to.length ? ` → ${m.to.join(", ")}` : " (note)"} · {relativeTime(m.at)}
            </span>
            <span className="font-body text-body-sm whitespace-pre-wrap break-words line-clamp-4">{m.text}</span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

const taskTone: Record<Task["state"], Tone> = { queued: "neutral", running: "primary", waiting: "warning", done: "success", failed: "error", cancelled: "neutral", interrupted: "warning" };

function Tasks({ tasks, error, projectId }: { tasks: Task[] | null; error: string | null; projectId: string }) {
  const list = (tasks ?? [])
    .slice()
    .sort((a, b) => (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt))
    .slice(0, 8);
  return (
    <Panel
      title="Tasks"
      icon="checklist"
      aside={
        <Link className="font-label text-label-sm text-primary" to={`/p/${encodeURIComponent(projectId)}/team`}>
          All
        </Link>
      }
    >
      {error && !tasks && <p className="font-body text-body-sm text-on-surface-variant">{error}</p>}
      {tasks && list.length === 0 && <p className="font-body text-body-sm text-on-surface-variant">No tasks.</p>}
      <ul className="flex flex-col gap-gutter-xs">
        {list.map((t) => (
          <li key={t.id} className="flex items-center justify-between gap-gutter-xs font-body text-body-sm">
            <span className="min-w-0 truncate" title={t.title}>
              {t.title} <span className="text-on-surface-variant">· {t.assignee}</span>
            </span>
            <Badge tone={taskTone[t.state]}>{t.state}</Badge>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** Why there are no pull requests to show, with the one place that fixes it. */
function GitHubWhy({ why, projectId }: { why: string | null; projectId: string }) {
  if (why === null) return <span className="font-body text-body-sm text-on-surface-variant">GitHub: loading…</span>;
  const account = /token|credential|unauthori[sz]ed|401|403|404|not found|disabled|no github account|bad credentials|forbidden/i.test(why);
  return (
    <span className="font-body text-body-sm text-on-surface-variant" dir="auto">
      GitHub: {why}
      {account ? (
        <>
          {" "}
          <Link className="text-primary underline" to="/accounts">
            Add or check the GitHub account
          </Link>
        </>
      ) : /no github repository/i.test(why) ? (
        <>
          {" "}
          <Link className="text-primary underline" to={`/p/${projectId}/setup`}>
            Pick the repository
          </Link>
        </>
      ) : null}
    </span>
  );
}

function checksTone(p: GitHubPull): Tone {
  const v = JSON.stringify(p.checks ?? "");
  if (/fail|error/i.test(v)) return "error";
  if (/success|pass/i.test(v)) return "success";
  return "neutral";
}

function Code({ view, gh, ghError, projectId }: { view: LiveView; gh: { data: ProjectGitHub | null; why: string | null } | null; ghError: string | null; projectId: string }) {
  const b = view.branches;
  const pulls = gh?.data?.pulls ?? [];
  return (
    <Panel title="Branches & pull requests" icon="account_tree">
      {b ? (
        <>
          <p className="font-body text-body-sm">
            Work folder on <span className="font-mono text-mono-sm text-primary">{b.current ?? "(detached)"}</span>
          </p>
          <ul className="flex flex-col gap-0.5">
            {b.branches.slice(0, 6).map((x) => (
              <li key={x.name} className="flex items-center justify-between gap-gutter-xs font-body text-body-sm">
                <span className="font-mono text-mono-sm truncate" title={x.subject} dir="ltr">
                  {x.name}
                </span>
                <span className="text-on-surface-variant shrink-0">{x.at ? relativeTime(x.at) : ""}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="font-body text-body-sm text-on-surface-variant">No local git work folder for this project.</p>
      )}
      <div className="border-t border-outline-variant pt-gutter-xs flex flex-col gap-gutter-xs">
        {gh?.data ? (
          <span className="font-label text-label-sm text-on-surface-variant">
            {gh.data.repo.fullName} · {pulls.length} open pull request{pulls.length === 1 ? "" : "s"}
          </span>
        ) : (
          <GitHubWhy why={gh ? (gh.why ?? "GitHub did not answer for this project.") : ghError} projectId={projectId} />
        )}
        {pulls.slice(0, 6).map((p) => (
          <a key={p.number} href={p.htmlUrl} target="_blank" rel="noreferrer" className="flex items-center justify-between gap-gutter-xs font-body text-body-sm hover:text-primary">
            <span className="min-w-0 truncate">
              #{p.number} {p.title}
            </span>
            <Badge tone={checksTone(p)}>{p.draft ? "draft" : p.headRef}</Badge>
          </a>
        ))}
      </div>
    </Panel>
  );
}
