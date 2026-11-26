import { Link, useParams } from "react-router-dom";
import { api } from "../api/endpoints";
import { Badge, Card, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox } from "../components/ui";
import { bytes, relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";
import { renderMarkdown } from "../lib/markdown";

/*
 * Provisional view types. The backend publishes BrainIndex/BrainDocument in
 * packages/contracts/src/api.ts; switch to those once merged. Fields are
 * read defensively so a shape mismatch shows "unknown" instead of crashing.
 */
interface BrainDocRef {
  id: string;
  path: string;
  sha256?: string;
  commit?: string;
  bytes?: number;
  title?: string;
  applicability?: string;
  importedAt?: string;
}
interface BrainIndex {
  source?: { uri?: string; commit?: string };
  documents: BrainDocRef[];
}
interface BrainDocument extends BrainDocRef {
  content: string;
}

export function Brain() {
  const { projectId = "", docId } = useParams();
  const [index, reload] = useObserved((s) => api.brainIndex<BrainIndex>(projectId, s), [projectId]);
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
            {index.data?.source?.uri && (
              <p className="font-mono text-mono-sm text-on-surface-variant mt-gutter-sm break-all">
                {index.data.source.uri}
                {index.data.source.commit && ` @ ${index.data.source.commit.slice(0, 12)}`}
              </p>
            )}
            {docs.length === 0 ? (
              <StateBox icon="menu_book" title="Nothing imported">No Markdown instructions have been imported for this project yet.</StateBox>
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
                      <span className="truncate">{d.path}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <div className="lg:col-span-2">
            {docId ? <Doc projectId={projectId} docId={docId} back={base} /> : docs.length > 0 && <Card><StateBox icon="article" title="Pick a document" /></Card>}
          </div>
        </div>
      )}
    </div>
  );
}

function Doc({ projectId, docId, back }: { projectId: string; docId: string; back: string }) {
  const [doc, reload] = useObserved((s) => api.brainDoc<BrainDocument>(projectId, docId, s), [projectId, docId]);
  if (doc.state === "loading") return <Loading />;
  if (doc.state === "error") return <ErrorState error={doc.error} onRetry={reload} what="document" />;
  const d = doc.data;
  if (!d) return <Card><StateBox icon="help" title="Document unavailable"><ObservedMeta o={doc.observed} /></StateBox></Card>;
  return (
    <Card className="p-gutter-lg">
      <Link to={back} className="lg:hidden inline-flex items-center gap-gutter-xs font-label text-label-md text-primary mb-gutter-sm">
        <Icon name="arrow_back" className="flip-rtl" /> All documents
      </Link>
      <h2 className="font-mono text-mono-md break-all">{d.path}</h2>
      <div className="flex flex-wrap gap-gutter-xs mt-gutter-xs mb-gutter-sm">
        <Badge tone="neutral">read-only</Badge>
        <Badge tone={d.applicability === "verified" ? "success" : "warning"}>applicability {d.applicability ?? "unknown"}</Badge>
        {d.sha256 && <Badge>sha256 {d.sha256.slice(0, 12)}…</Badge>}
        {d.commit && <Badge>commit {d.commit.slice(0, 10)}</Badge>}
        {d.bytes !== undefined && <Badge>{bytes(d.bytes)}</Badge>}
        {d.importedAt && <Badge>imported {relativeTime(d.importedAt)}</Badge>}
      </div>
      <ObservedMeta o={doc.observed} />
      <article className="prose-ac mt-gutter-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(d.content) }} />
    </Card>
  );
}
