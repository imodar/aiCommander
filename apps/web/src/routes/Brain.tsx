import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { Badge, Button, Card, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox } from "../components/ui";
import { bytes, relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";
import { renderMarkdown } from "../lib/markdown";

/*
 * Mirrors BrainIndex/BrainDocument in packages/contracts/src/api.ts on
 * feat/server-api. Switch to the shared import once that PR merges.
 */
interface BrainDocMeta {
  id: string;
  path: string;
  kind: string;
  sourceSha256: string;
  storedSha256: string;
  bytes: number;
  redactions: number;
  applicability: "verified" | "unknown";
}
interface BrainIndex {
  schemaVersion: 1;
  source: { kind: "git" | "workspace"; uri: string; commit: string | null; branch: string | null };
  importedAt: string;
  importedBy: { kind: string; id: string; displayName?: string };
  documents: BrainDocMeta[];
  skipped: { path: string; reason: string }[];
}
interface BrainDocument {
  meta: BrainDocMeta;
  markdown: string;
}

export function Brain() {
  const { projectId = "", docId } = useParams();
  const [index, reload] = useObserved((s) => api.brainIndex<BrainIndex>(projectId, s), [projectId]);
  // Bumped after each import so the open document is refetched too, not only the index.
  const [generation, setGeneration] = useState(0);
  const docs = index.state === "ready" ? (index.data?.documents ?? []) : [];
  const base = `/p/${encodeURIComponent(projectId)}/brain`;

  return (
    <div className="max-w-6xl mx-auto">
      <PageHeader title="Project Brain" subtitle="Imported project instructions, read-only. The original repository stays authoritative." />
      {index.state === "loading" && <Loading />}
      {index.state === "error" && <ErrorState error={index.error} onRetry={reload} what={index.error.status === 404 ? "endpoint:Project Brain import" : "project brain"} />}
      {index.state === "ready" && (
        <div className="grid gap-gutter-lg lg:grid-cols-3">
          <Card className={`${docId ? "hidden lg:block" : ""} p-gutter-md`}>
            <ObservedMeta o={index.observed} />
            {index.data && (
              <div className="mt-gutter-sm flex flex-col gap-gutter-xs">
                <p className="font-mono text-mono-sm text-on-surface-variant break-all">
                  {index.data.source.uri}
                  {index.data.source.branch && ` (${index.data.source.branch})`}
                  {index.data.source.commit && ` @ ${index.data.source.commit.slice(0, 12)}`}
                </p>
                <p className="font-label text-label-sm text-on-surface-variant">
                  Imported {relativeTime(index.data.importedAt)} by {index.data.importedBy.displayName ?? index.data.importedBy.id} · {docs.length} documents
                  {index.data.skipped.length > 0 && ` · ${index.data.skipped.length} skipped`}
                </p>
              </div>
            )}
            <ImportButton projectId={projectId} onDone={() => { reload(); setGeneration((g) => g + 1); }} hasImport={!!index.data} />
            {docs.length === 0 ? (
              <StateBox icon="menu_book" title="Nothing imported">
                No Markdown instructions have been imported for this project yet. Import reads the project's workspace source read-only.
              </StateBox>
            ) : (
              <ul className="mt-gutter-md flex flex-col gap-0.5">
                {docs.map((d) => (
                  <li key={d.id}>
                    <Link
                      to={`${base}/${encodeURIComponent(d.id)}`}
                      aria-current={d.id === docId ? "page" : undefined}
                      className={`flex items-center gap-gutter-xs px-gutter-sm py-1.5 rounded font-mono text-mono-sm ${d.id === docId ? "bg-primary text-on-primary" : "hover:bg-surface-container"}`}
                    >
                      <Icon name="description" size={16} />
                      <span className="truncate flex-1">{d.path}</span>
                      {d.redactions > 0 && <Icon name="lock" size={14} />}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <div className="lg:col-span-2">
            {docId ? <Doc projectId={projectId} docId={docId} back={base} generation={generation} /> : docs.length > 0 && <Card><StateBox icon="article" title="Pick a document" /></Card>}
          </div>
        </div>
      )}
    </div>
  );
}

function ImportButton({ projectId, onDone, hasImport }: { projectId: string; onDone: () => void; hasImport: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run() {
    setBusy(true);
    setError(null);
    try {
      await api.importBrain(projectId);
      onDone();
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-gutter-sm flex flex-col gap-gutter-xs">
      <Button onClick={() => void run()} disabled={busy}>
        <Icon name="sync" /> {busy ? "Importing…" : hasImport ? "Re-import" : "Import instructions"}
      </Button>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </div>
  );
}

function Doc({ projectId, docId, back, generation }: { projectId: string; docId: string; back: string; generation: number }) {
  const [doc, reload] = useObserved((s) => api.brainDoc<BrainDocument>(projectId, docId, s), [projectId, docId, generation]);
  if (doc.state === "loading") return <Loading />;
  if (doc.state === "error") return <ErrorState error={doc.error} onRetry={reload} what="document" />;
  const d = doc.data;
  if (!d) return <Card><StateBox icon="help" title="Document unavailable"><ObservedMeta o={doc.observed} /></StateBox></Card>;
  const m = d.meta;
  return (
    <Card className="p-gutter-lg">
      <Link to={back} className="lg:hidden inline-flex items-center gap-gutter-xs font-label text-label-md text-primary mb-gutter-sm">
        <Icon name="arrow_back" className="flip-rtl" /> All documents
      </Link>
      <h2 className="font-mono text-mono-md break-all">{m.path}</h2>
      <div className="flex flex-wrap gap-gutter-xs mt-gutter-xs mb-gutter-sm">
        <Badge tone="neutral">read-only</Badge>
        <Badge>{m.kind}</Badge>
        <Badge tone={m.applicability === "verified" ? "success" : "warning"}>applicability {m.applicability}</Badge>
        <Badge title={m.sourceSha256}>sha256 {m.sourceSha256.slice(0, 12)}…</Badge>
        <Badge>{bytes(m.bytes)}</Badge>
        {m.redactions > 0 && <Badge tone="warning">{m.redactions} secret{m.redactions === 1 ? "" : "s"} redacted</Badge>}
      </div>
      <ObservedMeta o={doc.observed} />
      <article className="prose-ac mt-gutter-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(d.markdown) }} />
    </Card>
  );
}
