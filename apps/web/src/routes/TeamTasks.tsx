import type { Account, Task, TeamMember } from "@aicommander/contracts";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { Badge, Button, Card, ErrorState, Icon, Loading, PageHeader, StateBox, type Tone } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useObserved, useProjectEvents } from "../lib/hooks";

/*
 * Team & tasks: the project's member accounts (each a named sign-in the
 * orchestrator can hand tasks to) and the tasks Commander runs on them, with
 * one shared log. Commander is the channel: nothing polls GitHub issues. A
 * task that may edit works on its own branch; the owner sends a finished
 * branch to GitHub (a pull request through Approvals) or discards it.
 */

const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : String(e));
const input = "px-gutter-md py-1.5 rounded-full bg-surface border border-outline-variant font-body text-body-md focus-visible:ring-2 focus-visible:ring-primary";
const stateTone: Record<Task["state"], Tone> = { queued: "neutral", running: "primary", waiting: "tertiary", done: "success", failed: "error", cancelled: "neutral", interrupted: "warning" };
const stateLabel = (t: Task) => (t.state === "waiting" ? "waiting for its pieces" : t.state === "queued" && t.reviewing ? "review next" : t.state === "running" && t.reviewing ? "reviewing" : t.state);
const isOpen = (t: Task) => t.state === "queued" || t.state === "running" || t.state === "waiting";
const workLabel: Record<NonNullable<Task["work"]>["state"], string> = {
  ready: "changes on its own branch, waiting for a decision",
  merged: "merged into its lead's branch",
  conflict: "did not merge cleanly; handed to its lead to redo",
  empty: "no changes",
  discarded: "discarded, nothing reached the project",
  publishing: "being sent to GitHub",
  pushed: "sent to GitHub; the pull request waits in Approvals",
};
const MEMBER_KINDS = ["claude-cli", "zai-api-key", "openrouter-api-key", "omniroute-key"];
const kindLabel = (k: string) =>
  k === "zai-api-key" ? "GLM (Z.ai key)" : k === "openrouter-api-key" ? "OpenRouter key (billed separately)" : k === "omniroute-key" ? "Free models (OmniRoute)" : "Claude Code";

function Members({ projectId, onSaved }: { projectId: string; onSaved: () => void }) {
  const [team, reloadTeam] = useObserved((s) => api.team(projectId, s), [projectId]);
  const [accounts] = useObserved((s) => api.accounts(s), []);
  const [draft, setDraft] = useState<TeamMember[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const usable: Account[] = accounts.state === "ready" ? (accounts.data?.accounts ?? []).filter((a) => MEMBER_KINDS.includes(a.kind)) : [];
  const members = team.state === "ready" ? (team.data?.members ?? []) : [];
  const editing = draft !== null;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      await api.setMembers(projectId, draft.map((m) => ({ ...m, name: m.name.trim().toLowerCase(), role: m.role.trim() })));
      setDraft(null);
      reloadTeam();
      onSaved();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  const set = (i: number, patch: Partial<TeamMember>) => setDraft((d) => (d ? d.map((m, j) => (j === i ? { ...m, ...patch } : m)) : d));

  return (
    <Card className="rounded-3xl p-gutter-lg flex flex-col gap-gutter-md" aria-label="Member accounts">
      <div className="flex flex-wrap items-baseline gap-gutter-sm">
        <h2 className="font-title text-title-md">Member accounts</h2>
        <span className="font-label text-label-sm text-on-surface-variant">the orchestrator hands tasks to them by name</span>
        <span className="flex-1" />
        {!editing && <Button className="py-0.5" onClick={() => setDraft(members.map(({ name, accountId, model, role, parallel }) => ({ name, accountId, model, role, parallel })))}><Icon name="edit" /> Edit</Button>}
      </div>
      {team.state === "loading" && <Loading />}
      {team.state === "error" && <ErrorState error={team.error} onRetry={reloadTeam} what="the members" />}
      {team.state === "ready" && team.data?.note && <p className="font-body text-body-sm text-on-surface-variant">{team.data.note}</p>}
      {!editing && team.state === "ready" && members.length === 0 && (
        <StateBox icon="badge" title="No member accounts yet">
          Add a Claude Code sign-in (or a Z.ai key for GLM) on <Link to="/accounts" className="text-primary hover:underline">Accounts & Keys</Link>, then give it a name here.
        </StateBox>
      )}
      {!editing && members.length > 0 && (
        <ul className="grid grid-cols-1 md:grid-cols-2 gap-gutter-sm">
          {members.map((m) => (
            <li key={m.name} className="rounded-2xl bg-surface-container-low p-gutter-md flex flex-col gap-gutter-xs">
              <div className="flex items-center gap-gutter-xs">
                <span className="font-mono text-mono-sm font-semibold">{m.name}</span>
                <Badge tone={m.usable ? "success" : "warning"} dot {...(m.reason ? { title: m.reason } : {})}>{m.usable ? "can work" : "cannot work now"}</Badge>
                {m.open > 0 && <Badge tone="primary">{m.open} open</Badge>}
                <Badge tone="neutral">runs {m.parallel} at once</Badge>
              </div>
              <p className="font-body text-body-sm">{m.role || <span className="text-on-surface-variant">No part described.</span>}</p>
              <p className="font-label text-label-sm text-on-surface-variant">
                {m.account ? `${m.account.label} · ${kindLabel(m.account.kind)}` : "account removed"} · {m.model ?? "default model"}
              </p>
              {m.reason && <p className="font-body text-body-sm text-on-surface-variant">{m.reason}</p>}
            </li>
          ))}
        </ul>
      )}
      {editing && draft && (
        <form onSubmit={save} className="flex flex-col gap-gutter-sm" aria-label="Edit member accounts">
          {draft.map((m, i) => (
            <div key={i} className="flex flex-wrap items-end gap-gutter-sm rounded-2xl bg-surface-container-low p-gutter-md">
              <label className="flex flex-col gap-gutter-xs w-36">
                <span className="font-label text-label-sm text-on-surface-variant">Name</span>
                <input className={`${input} font-mono`} value={m.name} maxLength={32} placeholder="claude-a" onChange={(e) => set(i, { name: e.target.value })} />
              </label>
              <label className="flex flex-col gap-gutter-xs min-w-44 flex-1">
                <span className="font-label text-label-sm text-on-surface-variant">Account</span>
                <select className={input} value={m.accountId} onChange={(e) => set(i, { accountId: e.target.value as TeamMember["accountId"] })}>
                  {usable.map((a) => <option key={a.id} value={a.id}>{a.label} ({kindLabel(a.kind)})</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-gutter-xs w-36">
                <span className="font-label text-label-sm text-on-surface-variant">Model (optional)</span>
                <input className={`${input} font-mono`} value={m.model ?? ""} maxLength={100} placeholder="sonnet" onChange={(e) => set(i, { model: e.target.value.trim() || null })} />
              </label>
              <label className="flex flex-col gap-gutter-xs w-28">
                <span className="font-label text-label-sm text-on-surface-variant">At once (1-20)</span>
                <input className={`${input} font-mono`} type="number" min={1} max={20} value={m.parallel} aria-label={`Tasks ${m.name || "this member"} runs at once`} onChange={(e) => set(i, { parallel: Math.max(1, Math.min(20, Math.trunc(Number(e.target.value)) || 1)) })} />
              </label>
              <label className="flex flex-col gap-gutter-xs min-w-44 flex-[2]">
                <span className="font-label text-label-sm text-on-surface-variant">Its part of the work</span>
                <input className={input} value={m.role} maxLength={200} dir="auto" placeholder="backend and database" onChange={(e) => set(i, { role: e.target.value })} />
              </label>
              <Button type="button" variant="ghost" onClick={() => setDraft(draft.filter((_, j) => j !== i))} aria-label={`Remove ${m.name || "member"}`}>Remove</Button>
            </div>
          ))}
          {usable.length === 0 && <p className="font-body text-body-sm text-on-surface-variant">No Claude Code sign-in or Z.ai key yet: add one on Accounts & Keys first.</p>}
          {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
          <div className="flex flex-wrap justify-end gap-gutter-sm">
            <Button type="button" disabled={usable.length === 0 || draft.length >= 8} onClick={() => setDraft([...draft, { name: `claude-${String.fromCharCode(97 + draft.length)}`, accountId: usable[0]!.id, model: null, role: "", parallel: 1 }])}><Icon name="add" /> Add member</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => (setDraft(null), setError(null))}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={busy}>{busy ? "Saving…" : "Save members"}</Button>
          </div>
        </form>
      )}
    </Card>
  );
}

function TaskRow({ projectId, task, pieces, onChanged }: { projectId: string; task: Task; pieces: Task[]; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const open = isOpen(task);
  async function act(fn: () => Promise<unknown>) {
    setError(null);
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }
  const decide = !task.parentId && !open && task.work?.state === "ready";
  const from = task.createdBy === "orchestrator" ? "from the orchestrator" : task.createdBy === "member" ? "a piece" : "from you";
  return (
    <li className="rounded-2xl bg-surface-container-low p-gutter-md flex flex-col gap-gutter-xs">
      <div className="flex flex-wrap items-center gap-gutter-xs">
        <Badge tone={stateTone[task.state]} dot>{stateLabel(task)}</Badge>
        <span className="font-title text-title-sm" dir="auto">{task.title}</span>
        <span className="font-mono text-mono-sm text-on-surface-variant">→ {task.assignee}</span>
        <span className="flex-1" />
        <span className="font-label text-label-sm text-on-surface-variant">{from} · {relativeTime(task.createdAt)}</span>
        {open && <Button className="py-0.5" variant="ghost" disabled={busy} onClick={() => void act(() => api.cancelTask(projectId, task.id))}>{task.state === "running" ? "Stop" : "Cancel"}</Button>}
      </div>
      {task.ranAs && <p className="font-label text-label-sm text-on-surface-variant">ran on {task.ranAs.accountLabel} · {task.ranAs.model ?? "default model"} · {task.ranAs.access === "write" ? "may edit (own copy)" : "read-only"}{task.costUsd !== undefined ? ` · $${task.costUsd.toFixed(2)}` : ""}</p>}
      {task.work && (
        <div className="flex flex-col gap-gutter-xs rounded-xl bg-surface p-gutter-sm" aria-label="Its own copy">
          <p className="font-label text-label-sm"><Icon name="merge" /> <span className="font-mono">{task.work.branch}</span>{task.work.baseBranch ? <span className="text-on-surface-variant"> from {task.work.baseBranch}</span> : null} · {workLabel[task.work.state]}</p>
          {task.work.changes && <pre className="whitespace-pre-wrap font-mono text-mono-sm text-on-surface-variant">{task.work.changes}</pre>}
          {decide && (
            <div className="flex flex-wrap gap-gutter-sm">
              <Button className="py-0.5" variant="primary" disabled={busy} onClick={() => void act(() => api.publishTask(projectId, task.id))}><Icon name="upload_file" /> Send to GitHub as a pull request</Button>
              <Button className="py-0.5" variant="ghost" disabled={busy} onClick={() => void act(() => api.discardTask(projectId, task.id))}>Discard</Button>
            </div>
          )}
          {task.work.state === "pushed" && <Link to={`/p/${encodeURIComponent(projectId)}/approvals`} className="font-label text-label-sm text-primary hover:underline">Open Approvals</Link>}
        </div>
      )}
      {task.error && <p className="font-body text-body-sm text-error">{task.error}</p>}
      {(task.brief || task.result) && (
        <details>
          <summary className="cursor-pointer font-label text-label-md">{task.result ? "Brief and result" : "Brief"}</summary>
          {task.brief && <pre className="mt-gutter-xs whitespace-pre-wrap font-mono text-mono-sm" dir="auto">{task.brief}</pre>}
          {task.result && <pre className="mt-gutter-xs whitespace-pre-wrap font-mono text-mono-sm rounded-xl bg-surface p-gutter-sm" dir="auto">{task.result}</pre>}
        </details>
      )}
      {pieces.length > 0 && (
        <ul className="flex flex-col gap-gutter-xs border-s-2 border-outline-variant ps-gutter-sm" aria-label={`Pieces of ${task.title}`}>
          {pieces.map((p) => <TaskRow key={p.id} projectId={projectId} task={p} pieces={[]} onChanged={onChanged} />)}
        </ul>
      )}
      {task.sessionId && !task.parentId && <Link to={`/p/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(task.sessionId)}`} className="font-label text-label-sm text-primary hover:underline">Open the conversation</Link>}
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </li>
  );
}

const dotColor: Record<Task["state"], string> = {
  queued: "var(--color-outline)",
  running: "var(--color-primary)",
  waiting: "var(--color-tertiary, var(--color-primary))",
  done: "var(--color-success)",
  failed: "var(--color-error)",
  cancelled: "var(--color-outline-variant)",
  interrupted: "var(--color-warning)",
};

/**
 * Live map of the work: the orchestrator (and you) hand tasks to members; a member that split
 * its task hands pieces on (dashed lines); dots are each member's open and recent tasks.
 */
export function FlowMap({ members, tasks }: { members: { name: string; parallel: number }[]; tasks: Task[] }) {
  if (members.length === 0) return null;
  const rowH = 44;
  const h = Math.max(1, members.length) * rowH + 16;
  const w = 640;
  const y = (i: number) => 8 + i * rowH + rowH / 2;
  const idx = new Map(members.map((m, i) => [m.name, i]));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const handoffs = new Map<string, number>();
  for (const t of tasks) {
    const parent = t.parentId ? byId.get(t.parentId) : undefined;
    if (parent && isOpen(parent)) handoffs.set(`${parent.assignee}>${t.assignee}`, (handoffs.get(`${parent.assignee}>${t.assignee}`) ?? 0) + 1);
  }
  return (
    <Card className="rounded-3xl p-gutter-lg flex flex-col gap-gutter-sm" aria-label="Work map">
      <h2 className="font-title text-title-md">Work map</h2>
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-auto" role="img" aria-label={`Orchestrator and ${members.length} member(s) with their tasks`}>
        <circle cx={40} cy={h / 2} r={22} fill="var(--color-primary-container)" stroke="var(--color-primary)" />
        <text x={40} y={h / 2 + 4} textAnchor="middle" fontSize="10" fill="var(--color-on-surface)">orch.</text>
        {members.map((m, i) => {
          const mine = tasks.filter((t) => t.assignee === m.name);
          const open = mine.filter(isOpen);
          const recent = mine.filter((t) => !isOpen(t)).slice(0, Math.max(0, 14 - open.length));
          const running = open.filter((t) => t.state === "running").length;
          return (
            <g key={m.name}>
              <line x1={62} y1={h / 2} x2={150} y2={y(i)} stroke={running ? "var(--color-primary)" : "var(--color-outline-variant)"} strokeWidth={running ? 2 : 1} />
              <rect x={150} y={y(i) - 15} width={150} height={30} rx={15} fill="var(--color-surface-container-low)" stroke="var(--color-outline-variant)" />
              <text x={162} y={y(i) + 4} fontSize="11" fontFamily="monospace" fill="var(--color-on-surface)">{m.name.slice(0, 14)} {running}/{m.parallel}</text>
              {[...open, ...recent].map((t, j) => (
                <circle key={t.id} cx={320 + j * 20} cy={y(i)} r={7} fill={dotColor[t.state]} stroke={t.parentId ? "var(--color-on-surface-variant)" : "none"}>
                  <title>{`${t.title}: ${stateLabel(t)}${t.parentId ? " (a piece)" : ""}`}</title>
                </circle>
              ))}
            </g>
          );
        })}
        {[...handoffs].map(([k, n]) => {
          const [from, to] = k.split(">") as [string, string];
          const a = idx.get(from);
          const b = idx.get(to);
          if (a === undefined || b === undefined) return null;
          const x = a === b ? 300 : 302;
          return (
            <path key={k} d={a === b ? `M ${x} ${y(a) - 6} q 14 -18 0 -30` : `M ${x} ${y(a)} C ${x + 14} ${y(a)}, ${x + 14} ${y(b)}, ${x} ${y(b)}`} fill="none" stroke="var(--color-tertiary, var(--color-primary))" strokeDasharray="4 3">
              <title>{`${from} handed ${n} piece(s) to ${to}`}</title>
            </path>
          );
        })}
      </svg>
      <p className="font-label text-label-sm text-on-surface-variant">Each member shows running / its limit. Dots: grey queued, blue running, green done, red failed; outlined dots are pieces. Dashed lines: a member handing pieces to another.</p>
    </Card>
  );
}

export function TeamTasks() {
  const { projectId = "" } = useParams();
  const [load, reload] = useObserved((s) => api.tasks(projectId, s), [projectId]);
  const [team, reloadTeam] = useObserved((s) => api.team(projectId, s), [projectId]);
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [assignee, setAssignee] = useState("");
  const [error, setError] = useState<string | null>(null);
  const members = team.state === "ready" ? (team.data?.members ?? []) : [];
  const tasks = load.state === "ready" ? (load.data?.tasks ?? []) : [];
  const anyOpen = tasks.some(isOpen);
  const top = tasks.filter((t) => !t.parentId || !tasks.some((p) => p.id === t.parentId));
  const piecesOf = (id: string) => tasks.filter((t) => t.parentId === id).reverse();
  // Results also arrive in the conversation; this page refreshes while something is open.
  useProjectEvents(projectId, { onItem: () => reload(), onResync: () => reload() });
  useEffect(() => {
    if (!anyOpen) return;
    const t = setInterval(reload, 5000);
    return () => clearInterval(t);
  }, [anyOpen, reload]);

  async function add(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api.createTask(projectId, { title: title.trim(), brief, assignee: assignee || members[0]?.name || "" });
      setTitle("");
      setBrief("");
      reload();
      reloadTeam();
    } catch (err) {
      setError(errText(err));
    }
  }

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Team & tasks" subtitle="Named accounts working on this project, and the tasks the orchestrator or you hand them. Commander runs each task on its member's account and reports back." />
      <Members projectId={projectId} onSaved={reload} />
      <FlowMap members={members} tasks={tasks} />
      {members.length > 0 && (
        <Card className="rounded-3xl p-gutter-lg">
          <form onSubmit={add} className="flex flex-wrap items-end gap-gutter-sm" aria-label="New task">
            <label className="flex flex-col gap-gutter-xs min-w-48 flex-[2]">
              <span className="font-label text-label-sm text-on-surface-variant">New task</span>
              <input className={input} value={title} maxLength={200} dir="auto" placeholder="e.g. Add tests for the login form" onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label className="flex flex-col gap-gutter-xs w-40">
              <span className="font-label text-label-sm text-on-surface-variant">For</span>
              <select className={input} value={assignee || members[0]?.name} onChange={(e) => setAssignee(e.target.value)}>
                {members.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-gutter-xs w-full">
              <span className="font-label text-label-sm text-on-surface-variant">Brief: what to do, where, and what done looks like</span>
              <textarea className="px-gutter-md py-2 rounded-2xl bg-surface border border-outline-variant font-body text-body-md" rows={3} maxLength={8000} dir="auto" value={brief} onChange={(e) => setBrief(e.target.value)} />
            </label>
            {error && <p role="alert" className="w-full font-body text-body-sm text-error">{error}</p>}
            <Button type="submit" variant="primary" disabled={!title.trim()}><Icon name="send" /> Assign</Button>
          </form>
        </Card>
      )}
      <section className="flex flex-col gap-gutter-sm" aria-labelledby="tasks">
        <h2 id="tasks" className="font-title text-title-md">Tasks</h2>
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="the tasks" />}
        {load.state === "ready" && tasks.length === 0 && <StateBox icon="checklist" title="No tasks yet">When the orchestrator splits work between members, its tasks show up here.</StateBox>}
        {tasks.length > 0 && <ul className="flex flex-col gap-gutter-sm">{top.map((t) => <TaskRow key={t.id} projectId={projectId} task={t} pieces={piecesOf(t.id)} onChanged={reload} />)}</ul>}
      </section>
      {load.state === "ready" && (load.data?.log.length ?? 0) > 0 && (
        <section className="flex flex-col gap-gutter-sm" aria-labelledby="team-log">
          <h2 id="team-log" className="font-title text-title-md">Shared log</h2>
          <ol className="flex flex-col gap-0.5 max-h-96 overflow-y-auto">
            {load.data!.log.map((l, i) => (
              <li key={`${l.at}-${i}`} className="font-body text-body-sm flex gap-gutter-sm">
                <span className="font-mono text-mono-sm text-on-surface-variant shrink-0">{relativeTime(l.at)}</span>
                <span className="font-mono text-mono-sm shrink-0">{l.who}</span>
                <span dir="auto">{l.text}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
