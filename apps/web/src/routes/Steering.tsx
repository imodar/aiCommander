import type { SteeringDoc, SteeringDocMeta, SteeringKind } from "@aicommander/contracts";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../api/endpoints";
import { Field, fieldClass, Panel, errText } from "../components/OpsKit";
import { Badge, Button, Card, ErrorState, Icon, Loading, PageHeader, StateBox } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";
import { renderMarkdown } from "../lib/markdown";

/*
 * Project steering: the project's operational files (memory, notes, plans,
 * decisions, runbooks). They are kept in Commander and never written to the
 * project's code or server. Documents marked "share with agents" are given to
 * the advisor and the orchestrator as context.
 */

type NewKind = Exclude<SteeringKind, "memory">;
const KINDS: NewKind[] = ["note", "plan", "decision", "runbook"];
const kindLabel: Record<SteeringKind, string> = { memory: "Memory", note: "Note", plan: "Plan", decision: "Decision", runbook: "Runbook" };
const size = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

function NewDoc({ projectId, onCreated }: { projectId: string; onCreated: (id: string) => void }) {
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<NewKind>("note");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const doc = await api.createSteeringDoc(projectId, { title: title.trim(), kind });
      setTitle("");
      onCreated(doc.meta.id);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-gutter-sm" aria-label="New steering document">
      <Field label="New document">
        <input required maxLength={120} className={fieldClass} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Release plan" />
      </Field>
      <div className="flex items-end gap-gutter-sm">
        <Field label="Kind" className="flex-1">
          <select className={fieldClass} value={kind} onChange={(e) => setKind(e.target.value as NewKind)}>
            {KINDS.map((k) => <option key={k} value={k}>{kindLabel[k]}</option>)}
          </select>
        </Field>
        <Button type="submit" variant="primary" disabled={busy || !title.trim()}><Icon name="add" /> Add</Button>
      </div>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </form>
  );
}

function Editor({ projectId, docId, back, onChanged, onRemoved }: { projectId: string; docId: string; back: string; onChanged: () => void; onRemoved: () => void }) {
  const [load, reload] = useObserved((s) => api.steeringDoc(projectId, docId, s), [projectId, docId]);
  const [doc, setDoc] = useState<SteeringDoc | null>(null);
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<SteeringKind>("note");
  const [share, setShare] = useState(false);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const adopt = (d: SteeringDoc) => {
    setDoc(d);
    setText(d.markdown);
    setTitle(d.meta.title);
    setKind(d.meta.kind);
    setShare(d.meta.shareWithAgents);
  };
  useEffect(() => {
    setDoc(null);
    setPreview(false);
    setSaved(false);
    setError(null);
    setConfirmRemove(false);
  }, [projectId, docId]);
  useEffect(() => {
    if (load.state === "ready" && load.data && !doc) adopt(load.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  if (load.state === "loading" || (load.state === "ready" && load.data && !doc)) return <Loading />;
  if (load.state === "error") return <ErrorState error={load.error} onRetry={reload} what="steering document" />;
  if (!doc) return <Card><StateBox icon="help" title="Document unavailable" /></Card>;

  const m = doc.meta;
  const dirty = text !== doc.markdown || share !== m.shareWithAgents || (!m.builtIn && (title.trim() !== m.title || kind !== m.kind));

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!doc) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await api.updateSteeringDoc(projectId, docId, {
        ...(text !== doc.markdown ? { markdown: text } : {}),
        ...(share !== m.shareWithAgents ? { shareWithAgents: share } : {}),
        ...(!m.builtIn && title.trim() !== m.title ? { title: title.trim() } : {}),
        ...(!m.builtIn && kind !== m.kind && kind !== "memory" ? { kind } : {}),
        // Refuses to overwrite a newer version saved from another tab or by an agent.
        ifUpdatedAt: m.updatedAt,
      });
      adopt(next);
      setSaved(true);
      onChanged();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api.deleteSteeringDoc(projectId, docId);
      onRemoved();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  }

  return (
    <Card className="p-gutter-lg">
      <form onSubmit={save} className="flex flex-col gap-gutter-md" aria-label={`Edit ${m.title}`}>
        <Link to={back} className="lg:hidden inline-flex items-center gap-gutter-xs font-label text-label-md text-primary">
          <Icon name="arrow_back" className="flip-rtl" /> All documents
        </Link>
        <div className="flex flex-wrap items-end gap-gutter-sm">
          {m.builtIn ? (
            <h2 className="font-title text-title-md flex-1 min-w-0">{m.title}</h2>
          ) : (
            <>
              <Field label="Title" className="flex-1 min-w-40"><input required maxLength={120} className={fieldClass} value={title} onChange={(e) => (setTitle(e.target.value), setSaved(false))} /></Field>
              <Field label="Kind">
                <select className={fieldClass} value={kind} onChange={(e) => (setKind(e.target.value as SteeringKind), setSaved(false))}>
                  {KINDS.map((k) => <option key={k} value={k}>{kindLabel[k]}</option>)}
                </select>
              </Field>
            </>
          )}
          <div role="tablist" aria-label="View" className="flex rounded-full bg-surface-container p-0.5">
            <button type="button" role="tab" aria-selected={!preview} onClick={() => setPreview(false)} className={`px-gutter-sm py-1 rounded-full font-label text-label-md ${!preview ? "bg-surface-container-lowest text-on-surface" : "text-on-surface-variant"}`}>Write</button>
            <button type="button" role="tab" aria-selected={preview} onClick={() => setPreview(true)} className={`px-gutter-sm py-1 rounded-full font-label text-label-md ${preview ? "bg-surface-container-lowest text-on-surface" : "text-on-surface-variant"}`}>Preview</button>
          </div>
        </div>
        {m.id === "memory" && <p className="font-body text-body-sm text-on-surface-variant">Standing facts and rules for this project. The agents read it at the start of their work and whenever it changes.</p>}
        {m.id === "agent-notes" && <p className="font-body text-body-sm text-on-surface-variant">Short facts the advisor asked to remember, one per line. You can edit or delete any of them. They go back to the agents marked as the advisor's own notes, not as your instructions.</p>}
        {preview ? (
          text.trim() ? <article className="prose-ac min-h-64" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} /> : <p className="font-body text-body-sm text-on-surface-variant min-h-64">Nothing written yet.</p>
        ) : (
          <textarea
            aria-label="Document text (Markdown)"
            dir="auto"
            className={`${fieldClass} font-mono text-mono-sm min-h-64 lg:min-h-96 w-full resize-y`}
            value={text}
            maxLength={120_000}
            onChange={(e) => (setText(e.target.value), setSaved(false))}
            placeholder="Markdown. Write what the team should always know about this project."
          />
        )}
        <label className="flex items-start gap-gutter-xs font-body text-body-sm">
          <input type="checkbox" className="mt-1" checked={share} onChange={(e) => (setShare(e.target.checked), setSaved(false))} />
          <span>
            Share with the agents
            <span className="block text-on-surface-variant">The advisor and the orchestrator receive it as project context. Off keeps it for your eyes only.</span>
          </span>
        </label>
        <div className="flex flex-wrap items-center gap-gutter-sm">
          <Button type="submit" variant="primary" disabled={busy || !dirty || (!m.builtIn && !title.trim())}><Icon name="check_circle" /> Save</Button>
          {saved && !dirty && <span role="status" className="enter-up font-label text-label-md text-success">Saved</span>}
          {dirty && <span className="font-label text-label-md text-on-surface-variant">Unsaved changes</span>}
          <span className="flex-1" />
          <span className="font-label text-label-sm text-on-surface-variant">
            {size(new Blob([text]).size)}{m.updatedBy ? ` · last saved ${relativeTime(m.updatedAt)} by ${m.updatedBy}` : ""}
          </span>
          {!m.builtIn && (confirmRemove ? (
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>Delete for good</Button>
              <Button onClick={() => setConfirmRemove(false)}>Keep</Button>
            </>
          ) : (
            <Button variant="ghost" onClick={() => setConfirmRemove(true)}>Delete</Button>
          ))}
        </div>
        {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      </form>
    </Card>
  );
}

function DocRow({ d, to, active }: { d: SteeringDocMeta; to: string; active: boolean }) {
  return (
    <li className="enter-up">
      <Link to={to} aria-current={active ? "page" : undefined} className={`press flex items-center gap-gutter-xs px-gutter-sm py-2 rounded ${active ? "bg-primary text-on-primary" : "hover:bg-surface-container"}`}>
        <Icon name={d.builtIn ? "menu_book" : "description"} size={16} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-body text-body-md">{d.title}</span>
          <span className={`block font-label text-label-sm ${active ? "" : "text-on-surface-variant"}`}>{kindLabel[d.kind]} · {d.bytes ? size(d.bytes) : "empty"}</span>
        </span>
        {d.shareWithAgents && d.bytes > 0 && <Icon name="smart_toy" size={14} />}
      </Link>
    </li>
  );
}

export function Steering() {
  const { projectId = "", docId } = useParams();
  const navigate = useNavigate();
  const base = `/p/${encodeURIComponent(projectId)}/steering`;
  const [load, reload] = useObserved((s) => api.steering(projectId, s), [projectId]);
  const view = load.state === "ready" ? load.data : null;
  const ctx = view?.agentContext;

  return (
    <div className="max-w-6xl mx-auto">
      <PageHeader
        title="Steering"
        subtitle="This project's operational files: memory, notes, plans and decisions. They live in Commander. Nothing here is written to the project's code or its server."
      />
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="steering files" />}
      {view && (
        <div className="grid gap-gutter-lg lg:grid-cols-3">
          <div className={`flex flex-col gap-gutter-lg ${docId ? "hidden lg:flex" : ""}`}>
            <Card className="p-gutter-md">
              <ul className="flex flex-col gap-0.5">
                {view.documents.map((d) => <DocRow key={d.id} d={d} to={`${base}/${encodeURIComponent(d.id)}`} active={d.id === docId} />)}
              </ul>
            </Card>
            <Card className="p-gutter-md"><NewDoc projectId={projectId} onCreated={(id) => (reload(), navigate(`${base}/${encodeURIComponent(id)}`))} /></Card>
            <Panel title="What the agents receive">
              {ctx && ctx.documents > 0 ? (
                <p className="font-body text-body-sm">
                  {ctx.documents} shared document{ctx.documents === 1 ? "" : "s"}, {ctx.chars.toLocaleString()} characters. Sent when a conversation starts and again whenever these files change.
                </p>
              ) : (
                <p className="font-body text-body-sm text-on-surface-variant">Nothing yet. Write the project memory, or share a document, and the advisor and orchestrator will get it.</p>
              )}
              {ctx?.truncated && <Badge tone="warning">Too long: the agents get a shortened version</Badge>}
              {ctx?.text && (
                <details className="rounded-md bg-surface-container-low">
                  <summary className="press cursor-pointer px-gutter-md py-gutter-sm font-label text-label-md">Show the exact text</summary>
                  <pre dir="auto" className="max-h-80 overflow-auto whitespace-pre-wrap break-words px-gutter-md pb-gutter-md font-mono text-mono-sm" data-testid="agent-context-text">{ctx.text}</pre>
                </details>
              )}
              <p className="font-label text-label-sm text-on-surface-variant">
                The project's own repository files (CLAUDE.md, agents) are separate and read-only: see <Link className="text-primary" to={`/p/${encodeURIComponent(projectId)}/brain`}>Project Brain</Link>.
              </p>
            </Panel>
          </div>
          <div className="lg:col-span-2">
            {docId ? (
              <Editor projectId={projectId} docId={docId} back={base} onChanged={reload} onRemoved={() => (reload(), navigate(base))} />
            ) : (
              <Card className="hidden lg:block"><StateBox icon="article" title="Pick a document">Start with Project memory: the facts and rules every agent should know about this project.</StateBox></Card>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
