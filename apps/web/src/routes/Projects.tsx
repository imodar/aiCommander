import type { Project } from "@aicommander/contracts";
import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { Badge, Button, Card, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox, type Tone } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";

const statusTone: Record<Project["status"], Tone> = { active: "success", paused: "warning", archived: "neutral" };

export function Projects() {
  const [load, reload] = useObserved((s) => api.projects(s), []);
  const [creating, setCreating] = useState(false);

  return (
    <div className="max-w-5xl mx-auto">
      <PageHeader
        title="Projects"
        subtitle="Persistent projects under supervision."
        actions={
          <span className="flex gap-gutter-sm">
          <Link to="/import" className="flex items-center gap-gutter-xs px-gutter-md py-2 rounded border border-outline-variant font-label text-label-md hover:bg-surface-container"><Icon name="upload_file" /> Import wizard</Link>
          <Button variant="primary" onClick={() => setCreating((c) => !c)} aria-expanded={creating}>
            <Icon name="add" /> New project
          </Button>
          </span>
        }
      />
      {creating && <CreateProject onDone={() => { setCreating(false); reload(); }} />}
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="projects" />}
      {load.state === "ready" && (
        <>
          <div className="mb-gutter-sm"><ObservedMeta o={load.observed} /></div>
          {!load.data?.length ? (
            <Card>
              <StateBox icon="folder_open" title="No projects yet">Create a project to open sessions and start a conversation.</StateBox>
            </Card>
          ) : (
            <ul className="grid gap-gutter-md sm:grid-cols-2 lg:grid-cols-3">
              {load.data.map((p) => (
                <li key={p.id}>
                  <Link to={`/p/${encodeURIComponent(p.id)}/chat`} className="block h-full rounded-md bg-surface-container-lowest border border-outline-variant p-gutter-lg hover:border-primary transition-colors duration-100">
                    <div className="flex items-start justify-between gap-gutter-sm">
                      <h2 className="font-title text-title-lg">{p.name}</h2>
                      <Badge tone={statusTone[p.status]} dot>{p.status}</Badge>
                    </div>
                    <p className="font-mono text-mono-sm text-on-surface-variant mt-gutter-xs">{p.slug}</p>
                    {p.description && <p className="font-body text-body-sm text-on-surface-variant mt-gutter-sm line-clamp-3">{p.description}</p>}
                    <p className="font-label text-label-sm text-on-surface-variant mt-gutter-md">
                      Updated {relativeTime(p.updatedAt)} · {p.sourceRefs.length} read-only source{p.sourceRefs.length === 1 ? "" : "s"}
                    </p>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

export function slugify(s: string) {
  return s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

function CreateProject({ onDone }: { onDone: () => void }) {
  const nav = useNavigate();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [source, setSource] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const effectiveSlug = slugTouched ? slug : slugify(name);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const p = await api.createProject({ name: name.trim(), slug: effectiveSlug, ...(description.trim() ? { description: description.trim() } : {}),
        sourceRefs: source.trim() ? [{ kind: "workspace", uri: source.trim(), readOnly: true }] : [],
      });
      onDone();
      nav(`/p/${encodeURIComponent(p.id)}/chat`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const input = "px-gutter-sm py-2 rounded bg-surface border border-outline-variant font-body text-body-md focus:outline-none focus:border-primary";
  return (
    <Card className="p-gutter-lg mb-gutter-lg">
      <form onSubmit={submit} className="grid gap-gutter-md sm:grid-cols-2" aria-label="New project">
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md">Name</span>
          <input className={input} required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md">Slug</span>
          <input className={`${input} font-mono`} required pattern="[a-z0-9](?:[a-z0-9\-]{0,62}[a-z0-9])?" value={effectiveSlug} onChange={(e) => { setSlugTouched(true); setSlug(e.target.value); }} />
        </label>
        <label className="flex flex-col gap-gutter-xs sm:col-span-2">
          <span className="font-label text-label-md">Description (optional)</span>
          <textarea className={input} rows={2} maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <label className="flex flex-col gap-gutter-xs sm:col-span-2">
          <span className="font-label text-label-md">Workspace source (optional, read-only)</span>
          <input className={`${input} font-mono`} maxLength={2048} placeholder="/srv/checkouts/plusintranet" value={source} onChange={(e) => setSource(e.target.value)} />
          <span className="font-body text-body-sm text-on-surface-variant">A checkout on the server under an allowed import root. It is only ever read, never written or executed.</span>
        </label>
        {error && <p role="alert" className="sm:col-span-2 font-body text-body-sm text-error">{error}</p>}
        <div className="sm:col-span-2 flex justify-end gap-gutter-sm">
          <Button variant="primary" type="submit" disabled={busy || !name.trim() || !effectiveSlug}>{busy ? "Creating…" : "Create project"}</Button>
        </div>
      </form>
    </Card>
  );
}
