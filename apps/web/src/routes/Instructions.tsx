import { Link, useParams } from "react-router-dom";
import { api } from "../api/endpoints";
import { Badge, Card, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox } from "../components/ui";
import { bytes, relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";

/* Mirrors BrainIndex in packages/contracts/src/api.ts (feat/server-api). */
interface DocMeta {
  id: string;
  path: string;
  kind: "root-instructions" | "agent" | "rule" | "skill" | "command" | "other";
  sourceSha256: string;
  bytes: number;
  redactions: number;
  applicability: "verified" | "unknown";
}
interface Index {
  source: { uri: string; commit: string | null; branch: string | null };
  importedAt: string;
  documents: DocMeta[];
  skipped: { path: string; reason: string }[];
}

const GROUPS: { kind: DocMeta["kind"]; title: string; note: string }[] = [
  { kind: "root-instructions", title: "Root instructions", note: "CLAUDE.md and AGENTS.md files; the repository's own authority." },
  { kind: "rule", title: "Rules", note: ".claude/rules" },
  { kind: "agent", title: "Agents", note: ".claude/agents" },
  { kind: "skill", title: "Skills", note: ".claude/skills" },
  { kind: "command", title: "Commands", note: ".claude/commands" },
  { kind: "other", title: "Other", note: "" },
];

/**
 * Expected (imported) instructions versus what a runtime actually loaded.
 * Only the expected side has data today; "loaded" is Unknown until a runtime
 * adapter reports it, and is shown that way.
 */
export function Instructions() {
  const { projectId = "" } = useParams();
  const [index, reload] = useObserved((s) => api.brainIndex<Index>(projectId, s), [projectId]);
  const brain = `/p/${encodeURIComponent(projectId)}/brain`;

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Effective Instructions" subtitle="What each runtime is expected to load, against what it verifiably loaded." />
      {index.state === "loading" && <Loading />}
      {index.state === "error" && <ErrorState error={index.error} onRetry={reload} what="instructions" />}
      {index.state === "ready" && !index.data && (
        <Card>
          <StateBox icon="menu_book" title="Nothing imported" action={<Link to={brain} className="font-label text-label-md text-primary">Import on Project Brain</Link>}>
            Import the project's instruction files first.
          </StateBox>
        </Card>
      )}
      {index.state === "ready" && index.data && (
        <>
          <div className="flex flex-wrap items-center gap-gutter-sm">
            <ObservedMeta o={index.observed} />
            <span className="font-mono text-mono-sm text-on-surface-variant break-all">
              {index.data.source.uri}
              {index.data.source.branch && ` (${index.data.source.branch})`}
              {index.data.source.commit && ` @ ${index.data.source.commit.slice(0, 12)}`} · imported {relativeTime(index.data.importedAt)}
            </span>
          </div>
          <div role="note" className="flex items-start gap-gutter-sm rounded-md border border-warning bg-warning-container text-on-warning-container px-gutter-md py-gutter-sm font-body text-body-sm">
            <Icon name="warning" />
            <p>
              Applicability is <strong>unknown</strong> for every file: nothing evaluates yet which instructions apply to which runtime,
              and no runtime reports what it actually loaded. Imported files are data, not platform authorization.
            </p>
          </div>
          <div className="grid gap-gutter-lg lg:grid-cols-2">
            {GROUPS.map((g) => {
              const docs = index.data!.documents.filter((d) => d.kind === g.kind);
              if (!docs.length) return null;
              return (
                <Card key={g.kind} className="p-gutter-lg">
                  <div className="flex items-center justify-between gap-gutter-sm">
                    <h2 className="font-title text-title-md">{g.title}</h2>
                    <Badge>{docs.length}</Badge>
                  </div>
                  {g.note && <p className="font-label text-label-sm text-on-surface-variant">{g.note}</p>}
                  <table className="w-full mt-gutter-sm font-body text-body-sm">
                    <thead className="font-label text-label-sm text-on-surface-variant">
                      <tr><th className="text-start">File</th><th className="text-start">Expected</th><th className="text-start">Loaded</th></tr>
                    </thead>
                    <tbody>
                      {docs.map((d) => (
                        <tr key={d.id} className="border-t border-outline-variant">
                          <td className="py-1.5 pe-gutter-sm">
                            <Link to={`${brain}/${encodeURIComponent(d.id)}`} className="font-mono text-mono-sm text-primary hover:underline break-all">{d.path}</Link>
                            <p className="font-label text-label-sm text-on-surface-variant">
                              {bytes(d.bytes)} · sha256 {d.sourceSha256.slice(0, 10)}…{d.redactions > 0 && ` · ${d.redactions} redacted`}
                            </p>
                          </td>
                          <td><Badge tone={d.applicability === "verified" ? "success" : "warning"}>{d.applicability}</Badge></td>
                          <td><Badge tone="neutral">unknown</Badge></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Card>
              );
            })}
          </div>
          {index.data.skipped.length > 0 && (
            <Card className="p-gutter-lg">
              <h2 className="font-title text-title-md">Skipped during import ({index.data.skipped.length})</h2>
              <ul className="mt-gutter-sm flex flex-col gap-0.5 font-mono text-mono-sm">
                {index.data.skipped.map((s) => (
                  <li key={s.path} className="flex justify-between gap-gutter-sm"><span className="break-all">{s.path}</span><span className="text-on-surface-variant">{s.reason}</span></li>
                ))}
              </ul>
            </Card>
          )}
          <Card className="p-gutter-lg">
            <h2 className="font-title text-title-md">Bootstrap manifest</h2>
            <p className="font-body text-body-sm text-on-surface-variant mt-gutter-xs">
              Not connected. A small versioned manifest (mandatory instructions, authority, active decisions, role, skills, state, checkpoint) needs a manifest builder in the backend.
            </p>
          </Card>
        </>
      )}
    </div>
  );
}
