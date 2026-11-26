import type { Project, Session } from "@aicommander/contracts";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { Badge, Button, Card, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox, type Tone } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";

interface ServerSummary {
  id: string;
  displayName: string;
  reachable: boolean;
}

type SessionLoad = { state: "loading" } | { state: "ready"; sessions: Session[] } | { state: "error"; message: string };
const MAX_PROJECTS = 24;
const statusTone: Record<Project["status"], Tone> = { active: "success", paused: "warning", archived: "neutral" };

/** Sessions for each listed project, fetched in parallel (bounded). */
function useSessionsByProject(projects: Project[] | null) {
  const [by, setBy] = useState<Record<string, SessionLoad>>({});
  const ids = (projects ?? []).slice(0, MAX_PROJECTS).map((p) => p.id).join(",");
  useEffect(() => {
    if (!ids) return;
    const ac = new AbortController();
    const list = ids.split(",");
    setBy(Object.fromEntries(list.map((id) => [id, { state: "loading" } as SessionLoad])));
    for (const id of list)
      api.sessions(id, ac.signal).then(
        (o) => !ac.signal.aborted && setBy((cur) => ({ ...cur, [id]: { state: "ready", sessions: o.data ?? [] } })),
        (e: unknown) => !ac.signal.aborted && setBy((cur) => ({ ...cur, [id]: { state: "error", message: e instanceof ApiRequestError ? e.message : String(e) } })),
      );
    return () => ac.abort();
  }, [ids]);
  return by;
}

export function Home() {
  const [projects, reload] = useObserved((s) => api.projects(s), []);
  const [servers] = useObserved((s) => api.infra<ServerSummary[]>("servers", s), []);
  const [approvals] = useObserved((sig) => api.approvalSummary(sig), []);
  const list = projects.state === "ready" ? (projects.data ?? []) : null;
  const sessions = useSessionsByProject(list);

  const loaded = Object.values(sessions).filter((x): x is Extract<SessionLoad, { state: "ready" }> => x.state === "ready");
  const all = loaded.flatMap((x) => x.sessions);
  const sessionsKnown = list !== null && loaded.length === Math.min(list.length, MAX_PROJECTS);

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader
        title="Overview"
        subtitle="Every project under supervision, from real data only."
        actions={
          <>
            <Link to="/import"><Button><Icon name="upload_file" /> Import project</Button></Link>
            <Link to="/projects"><Button variant="primary"><Icon name="add" /> New project</Button></Link>
          </>
        }
      />
      <div className="grid gap-gutter-md grid-cols-2 lg:grid-cols-4">
        <Tile label="Projects" value={list ? String(list.length) : "…"} hint={list ? `${list.filter((p) => p.status === "active").length} active` : undefined} />
        <Tile label="Open sessions" value={sessionsKnown ? String(all.filter((s) => s.status === "open").length) : "…"} hint={sessionsKnown ? `${all.filter((s) => s.status === "paused").length} paused` : undefined} />
        <Tile
          label="Servers reachable"
          value={servers.state === "ready" && servers.data ? `${servers.data.filter((s) => s.reachable).length} / ${servers.data.length}` : servers.state === "error" ? "Unknown" : "…"}
          hint={servers.state === "error" ? "monitoring not connected" : undefined}
        />
        <Tile
          label="Pending approvals"
          value={approvals.state === "ready" && approvals.data ? String(approvals.data.pending) : approvals.state === "error" ? "Unknown" : "…"}
          hint={approvals.state === "error" ? "approvals not reachable" : undefined}
        />
      </div>

      {projects.state === "loading" && <Loading />}
      {projects.state === "error" && <ErrorState error={projects.error} onRetry={reload} what="projects" />}
      {projects.state === "ready" && (
        <>
          <ObservedMeta o={projects.observed} />
          {!list?.length ? (
            <Card>
              <StateBox icon="folder_open" title="No projects yet" action={<Link to="/import"><Button variant="primary">Import a project</Button></Link>}>
                Import an existing project read-only, or create an empty one.
              </StateBox>
            </Card>
          ) : (
            <ul className="grid gap-gutter-md md:grid-cols-2">
              {list.slice(0, MAX_PROJECTS).map((p) => {
                const s = sessions[p.id];
                const ss = s?.state === "ready" ? s.sessions : [];
                const last = ss.map((x) => x.lastMessageAt ?? x.updatedAt).sort().at(-1);
                return (
                  <li key={p.id}>
                    <Card className="p-gutter-lg h-full flex flex-col gap-gutter-sm">
                      <div className="flex items-start justify-between gap-gutter-sm">
                        <div className="min-w-0">
                          <h2 className="font-title text-title-lg truncate">{p.name}</h2>
                          <p className="font-mono text-mono-sm text-on-surface-variant">{p.slug}</p>
                        </div>
                        <Badge tone={statusTone[p.status]} dot>{p.status}</Badge>
                      </div>
                      {p.description && <p className="font-body text-body-sm text-on-surface-variant line-clamp-2">{p.description}</p>}
                      <dl className="grid grid-cols-3 gap-gutter-sm font-body text-body-sm">
                        <div><dt className="font-label text-label-sm text-on-surface-variant">Sessions</dt><dd className="tabular-nums">{s?.state === "ready" ? ss.length : s?.state === "error" ? "Unknown" : "…"}</dd></div>
                        <div><dt className="font-label text-label-sm text-on-surface-variant">Open</dt><dd className="tabular-nums">{s?.state === "ready" ? ss.filter((x) => x.status === "open").length : "…"}</dd></div>
                        <div><dt className="font-label text-label-sm text-on-surface-variant">Last activity</dt><dd>{s?.state === "ready" ? relativeTime(last ?? p.updatedAt) : "…"}</dd></div>
                      </dl>
                      <p className="font-label text-label-sm text-on-surface-variant">
                        {p.sourceRefs.length} read-only source{p.sourceRefs.length === 1 ? "" : "s"} · active agents and blockers not connected
                      </p>
                      <div className="flex flex-wrap gap-gutter-xs mt-auto pt-gutter-xs">
                        <Link to={`/p/${encodeURIComponent(p.id)}/chat`}><Button variant="primary" className="py-1">Command Room</Button></Link>
                        <Link to={`/p/${encodeURIComponent(p.id)}/sessions`}><Button className="py-1">Sessions</Button></Link>
                        <Link to={`/p/${encodeURIComponent(p.id)}/brain`}><Button className="py-1">Brain</Button></Link>
                        <Link to={`/p/${encodeURIComponent(p.id)}/ops`}><Button className="py-1">Live Ops</Button></Link>
                      </div>
                    </Card>
                  </li>
                );
              })}
            </ul>
          )}
          {list && list.length > MAX_PROJECTS && (
            <p className="font-body text-body-sm text-on-surface-variant">Showing {MAX_PROJECTS} of {list.length}. <Link className="text-primary" to="/projects">All projects</Link></p>
          )}
        </>
      )}
    </div>
  );
}

function Tile({ label, value, hint }: { label: string; value: string; hint?: string | undefined }) {
  return (
    <Card className="p-gutter-md">
      <p className="font-label text-label-sm text-on-surface-variant">{label}</p>
      <p className={`font-headline text-headline-md tabular-nums mt-gutter-xs ${value === "Unknown" ? "text-on-surface-variant" : ""}`}>{value}</p>
      {hint && <p className="font-label text-label-sm text-on-surface-variant">{hint}</p>}
    </Card>
  );
}
