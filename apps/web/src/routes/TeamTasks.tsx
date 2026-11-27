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
 * one shared log. Commander is the channel: nothing polls GitHub issues.
 */

const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : String(e));
const input = "px-gutter-md py-1.5 rounded-full bg-surface border border-outline-variant font-body text-body-md focus-visible:ring-2 focus-visible:ring-primary";
const stateTone: Record<Task["state"], Tone> = { queued: "neutral", running: "primary", done: "success", failed: "error", cancelled: "neutral", interrupted: "warning" };
const MEMBER_KINDS = ["claude-cli", "zai-api-key"];
const kindLabel = (k: string) => (k === "zai-api-key" ? "GLM (Z.ai key)" : "Claude Code");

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
        {!editing && <Button className="py-0.5" onClick={() => setDraft(members.map(({ name, accountId, model, role }) => ({ name, accountId, model, role })))}><Icon name="edit" /> Edit</Button>}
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
            <Button type="button" disabled={usable.length === 0 || draft.length >= 8} onClick={() => setDraft([...draft, { name: `claude-${String.fromCharCode(97 + draft.length)}`, accountId: usable[0]!.id, model: null, role: "" }])}><Icon name="add" /> Add member</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => (setDraft(null), setError(null))}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={busy}>{busy ? "Saving…" : "Save members"}</Button>
          </div>
        </form>
      )}
    </Card>
  );
}

function TaskRow({ projectId, task, onChanged }: { projectId: string; task: Task; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const open = task.state === "queued" || task.state === "running";
  async function cancel() {
    setError(null);
    try {
      await api.cancelTask(projectId, task.id);
      onChanged();
    } catch (e) {
      setError(errText(e));
    }
  }
  return (
    <li className="rounded-2xl bg-surface-container-low p-gutter-md flex flex-col gap-gutter-xs">
      <div className="flex flex-wrap items-center gap-gutter-xs">
        <Badge tone={stateTone[task.state]} dot>{task.state}</Badge>
        <span className="font-title text-title-sm">{task.title}</span>
        <span className="font-mono text-mono-sm text-on-surface-variant">→ {task.assignee}</span>
        <span className="flex-1" />
        <span className="font-label text-label-sm text-on-surface-variant">{task.createdBy === "orchestrator" ? "from the orchestrator" : "from you"} · {relativeTime(task.createdAt)}</span>
        {open && <Button className="py-0.5" variant="ghost" onClick={() => void cancel()}>{task.state === "running" ? "Stop" : "Cancel"}</Button>}
      </div>
      {task.ranAs && <p className="font-label text-label-sm text-on-surface-variant">ran on {task.ranAs.accountLabel} · {task.ranAs.model ?? "default model"} · {task.ranAs.access === "write" ? "may edit" : "read-only"}{task.costUsd !== undefined ? ` · $${task.costUsd.toFixed(2)}` : ""}</p>}
      {task.error && <p className="font-body text-body-sm text-error">{task.error}</p>}
      {(task.brief || task.result) && (
        <details>
          <summary className="cursor-pointer font-label text-label-md">{task.result ? "Brief and result" : "Brief"}</summary>
          {task.brief && <pre className="mt-gutter-xs whitespace-pre-wrap font-mono text-mono-sm" dir="auto">{task.brief}</pre>}
          {task.result && <pre className="mt-gutter-xs whitespace-pre-wrap font-mono text-mono-sm rounded-xl bg-surface p-gutter-sm" dir="auto">{task.result}</pre>}
        </details>
      )}
      {task.sessionId && <Link to={`/p/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(task.sessionId)}`} className="font-label text-label-sm text-primary hover:underline">Open the conversation</Link>}
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </li>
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
  const anyOpen = tasks.some((t) => t.state === "queued" || t.state === "running");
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
        {tasks.length > 0 && <ul className="flex flex-col gap-gutter-sm">{tasks.map((t) => <TaskRow key={t.id} projectId={projectId} task={t} onChanged={reload} />)}</ul>}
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
