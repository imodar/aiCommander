import type { Session } from "@aicommander/contracts";
import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { Badge, Button, Card, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox, type Tone } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useObserved, useProjectEvents } from "../lib/hooks";

type Status = Session["status"];
const tone: Record<Status, Tone> = { open: "success", paused: "warning", archived: "neutral", closed: "neutral" };
const FILTERS: (Status | "all")[] = ["all", "open", "paused", "archived", "closed"];

/** Status changes the UI offers; the store still decides what is allowed. */
type Action = { to: Status; label: string; confirm?: string };
const ACTIONS: Record<Status, Action[]> = {
  open: [
    { to: "paused", label: "Pause" },
    { to: "archived", label: "Archive", confirm: "Archive this session? New messages and dispatch stop; late results and audit are still recorded." },
    { to: "closed", label: "Close", confirm: "Close this session? It will no longer accept new messages." },
  ],
  paused: [
    { to: "open", label: "Resume" },
    { to: "archived", label: "Archive", confirm: "Archive this session? New messages and dispatch stop; late results and audit are still recorded." },
  ],
  archived: [{ to: "open", label: "Reopen" }],
  closed: [],
};

export function Sessions() {
  const { projectId = "" } = useParams();
  const nav = useNavigate();
  const [load, reload] = useObserved((s) => api.sessions(projectId, s), [projectId]);
  const [filter, setFilter] = useState<Status | "all">("all");
  const [q, setQ] = useState("");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useProjectEvents(projectId, {
    onItem: (i) => i.kind === "platform" && i.event.type.startsWith("session.") && reload(),
    onResync: reload,
  });

  const all = load.state === "ready" ? (load.data ?? []) : [];
  const counts = Object.fromEntries(FILTERS.map((f) => [f, f === "all" ? all.length : all.filter((s) => s.status === f).length]));
  const shown = all
    .filter((s) => (filter === "all" || s.status === filter) && (!q || s.title.toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt));

  const [confirming, setConfirming] = useState<{ id: string; action: Action; reason: string } | null>(null);

  async function change(s: Session, a: Action, reason?: string) {
    if (a.confirm && !(confirming?.id === s.id && confirming.action.to === a.to)) {
      setConfirming({ id: s.id, action: a, reason: "" });
      return;
    }
    setConfirming(null);
    setBusy(s.id);
    setError(null);
    try {
      await api.setSessionStatus(projectId, s.id, a.to, reason?.trim() || undefined);
      reload();
    } catch (e) {
      setError(`${s.title}: ${e instanceof ApiRequestError ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setError(null);
    try {
      const s = await api.openSession(projectId, { title: title.trim() });
      nav(`/p/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(s.id)}`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : String(err));
    }
  }

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Sessions" subtitle="Durable platform sessions, independent of any runtime's own session id." />
      <Card className="p-gutter-md">
        <form onSubmit={create} className="flex flex-wrap items-end gap-gutter-sm">
          <label className="flex flex-col gap-gutter-xs flex-1 min-w-48">
            <span className="font-label text-label-sm text-on-surface-variant">New session</span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="e.g. Architecture review" className="px-gutter-sm py-1.5 rounded bg-surface border border-outline-variant font-body text-body-md focus:outline-none focus:border-primary" />
          </label>
          <Button type="submit" variant="primary" disabled={!title.trim()}><Icon name="add" /> Open session</Button>
        </form>
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
        <div role="tablist" aria-label="Filter by status" className="flex flex-wrap gap-gutter-xs">
          {FILTERS.map((f) => (
            <button key={f} role="tab" type="button" aria-selected={filter === f} onClick={() => setFilter(f)} className={`px-gutter-md py-1 rounded-full font-label text-label-md ${filter === f ? "bg-primary text-on-primary" : "bg-surface-container text-on-surface-variant"}`}>
              {f} <span className="tabular-nums">({counts[f] ?? 0})</span>
            </button>
          ))}
        </div>
        <input type="search" aria-label="Search sessions" placeholder="Search titles" value={q} onChange={(e) => setQ(e.target.value)} className="px-gutter-md py-1.5 rounded-full bg-surface-container-lowest border border-outline-variant font-body text-body-sm" />
      </div>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}

      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="sessions" />}
      {load.state === "ready" && (
        <Card>
          <div className="px-gutter-lg pt-gutter-md"><ObservedMeta o={load.observed} /></div>
          {shown.length === 0 ? (
            <StateBox icon="forum" title={all.length ? "No sessions match" : "No sessions yet"} />
          ) : (
            <div className="overflow-x-auto p-gutter-md">
              <table className="w-full font-body text-body-sm">
                <thead className="font-label text-label-sm text-on-surface-variant">
                  <tr>
                    <th className="text-start py-1">Title</th>
                    <th className="text-start">Status</th>
                    <th className="text-start">Messages</th>
                    <th className="text-start">Runtimes</th>
                    <th className="text-start">Last activity</th>
                    <th className="text-end">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((s) => (
                    <tr key={s.id} className="border-t border-outline-variant align-top">
                      <td className="py-2 pe-gutter-sm">
                        <Link to={`/p/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(s.id)}`} className="font-title text-title-sm text-primary hover:underline">{s.title}</Link>
                        <p className="font-mono text-mono-sm text-on-surface-variant">{s.id}</p>
                      </td>
                      <td className="py-2"><Badge tone={tone[s.status]} dot>{s.status}</Badge></td>
                      <td className="py-2 tabular-nums">{s.messageCount}</td>
                      <td className="py-2">
                        {s.runtimeBindings.length === 0 ? <span className="text-on-surface-variant">none</span> : s.runtimeBindings.map((b) => <Badge key={b.nativeSessionId} tone={b.state === "active" ? "success" : "neutral"}>{b.runtime}</Badge>)}
                      </td>
                      <td className="py-2">{relativeTime(s.lastMessageAt ?? s.updatedAt)}</td>
                      <td className="py-2">
                        {confirming?.id === s.id ? (
                          <div role="group" aria-label={`Confirm ${confirming.action.label}`} className="flex flex-col gap-gutter-xs items-end">
                            <p className="font-body text-body-sm text-on-surface-variant max-w-72 text-end">{confirming.action.confirm}</p>
                            <input aria-label="Reason (optional)" placeholder="Reason (optional)" maxLength={500} value={confirming.reason} onChange={(e) => setConfirming({ ...confirming, reason: e.target.value })} className="w-60 px-gutter-sm py-1 rounded bg-surface border border-outline-variant font-body text-body-sm" />
                            <div className="flex gap-gutter-xs">
                              <Button className="py-0.5" onClick={() => setConfirming(null)}>Cancel</Button>
                              <Button variant="danger" className="py-0.5" onClick={() => void change(s, confirming.action, confirming.reason)}>{confirming.action.label}</Button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex flex-wrap justify-end gap-gutter-xs">
                            {ACTIONS[s.status].map((a) => (
                              <Button key={a.to} className="py-0.5" disabled={busy === s.id} onClick={() => void change(s, a)}>{a.label}</Button>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="px-gutter-lg pb-gutter-md font-label text-label-sm text-on-surface-variant">
            Pin, fork, export, checkpoint inspection and runtime switch requests are not connected yet.
          </p>
        </Card>
      )}
    </div>
  );
}
