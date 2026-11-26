import type { DependencyNode, DependencyRef, EndpointKind, EndpointView, ProbeResult } from "@aicommander/contracts";
import { useState, type FormEvent } from "react";
import { useParams } from "react-router-dom";
import { ops } from "../api/ops";
import { Field, fieldClass, Panel, errText, when } from "../components/OpsKit";
import { Badge, Button, Dot, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox, type Tone } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";

const KINDS: EndpointKind[] = ["app", "preview", "production", "api", "docs", "admin", "other"];
const statusTone: Record<ProbeResult["status"] | "unknown", Tone> = { up: "success", degraded: "warning", down: "error", unknown: "neutral" };
const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

function AddEndpoint({ projectId, existing, onAdded }: { projectId: string; existing: EndpointView[]; onAdded: () => void }) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [kind, setKind] = useState<EndpointKind>("app");
  const [environment, setEnvironment] = useState("");
  const [deps, setDeps] = useState<string[]>([]);
  const [containers, setContainers] = useState("");
  const [servers, setServers] = useState("");
  const [external, setExternal] = useState("");
  const [probe, setProbe] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const dependsOn: DependencyRef[] = [
      ...deps.map((ref) => ({ kind: "endpoint" as const, ref })),
      ...list(containers).map((ref) => ({ kind: "container" as const, ref })),
      ...list(servers).map((ref) => ({ kind: "server" as const, ref })),
      ...list(external).map((ref) => ({ kind: "external" as const, ref })),
    ];
    try {
      await ops.addEndpoint(projectId, { name: name.trim(), url: url.trim(), kind, ...(environment.trim() ? { environment: environment.trim() } : {}), dependsOn, probe });
      setName("");
      setUrl("");
      setEnvironment("");
      setDeps([]);
      setContainers("");
      setServers("");
      setExternal("");
      onAdded();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-gutter-sm">
      <div className="grid gap-gutter-sm md:grid-cols-4">
        <Field label="Name"><input required maxLength={120} className={fieldClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="Preview site" /></Field>
        <Field label="URL" className="md:col-span-2"><input required maxLength={2048} dir="ltr" className={`${fieldClass} font-mono`} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://preview.example.com/health" /></Field>
        <Field label="Kind">
          <select className={fieldClass} value={kind} onChange={(e) => setKind(e.target.value as EndpointKind)}>{KINDS.map((k) => <option key={k} value={k}>{k}</option>)}</select>
        </Field>
        <Field label="Environment (optional)"><input maxLength={60} className={fieldClass} value={environment} onChange={(e) => setEnvironment(e.target.value)} placeholder="staging" /></Field>
        <Field label="Containers it needs (server/name, comma separated)" className="md:col-span-2"><input className={`${fieldClass} font-mono`} dir="ltr" value={containers} onChange={(e) => setContainers(e.target.value)} placeholder="main/web, main/postgres" /></Field>
        <Field label="Servers it needs (server ids)"><input className={`${fieldClass} font-mono`} dir="ltr" value={servers} onChange={(e) => setServers(e.target.value)} placeholder="main" /></Field>
        <Field label="External services (names)" className="md:col-span-2"><input className={fieldClass} value={external} onChange={(e) => setExternal(e.target.value)} placeholder="Stripe, Cloudflare DNS" /></Field>
        {existing.length > 0 && (
          <fieldset className="md:col-span-2 flex flex-col gap-gutter-xs">
            <legend className="font-label text-label-sm text-on-surface-variant">Endpoints it calls</legend>
            <div className="flex flex-wrap gap-gutter-sm">
              {existing.map((x) => (
                <label key={x.id} className="flex items-center gap-gutter-xs font-body text-body-sm">
                  <input type="checkbox" checked={deps.includes(x.id)} onChange={(e) => setDeps((cur) => (e.target.checked ? [...cur, x.id] : cur.filter((d) => d !== x.id)))} />
                  {x.name}
                </label>
              ))}
            </div>
          </fieldset>
        )}
      </div>
      <label className="flex items-center gap-gutter-xs font-body text-body-sm">
        <input type="checkbox" checked={probe} onChange={(e) => setProbe(e.target.checked)} /> Probe automatically (plain GET, no cookies or credentials, redirects not followed)
      </label>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      <div><Button type="submit" variant="primary" disabled={busy || !name.trim() || !url.trim()}><Icon name="add" /> Add endpoint</Button></div>
    </form>
  );
}

function History({ e }: { e: EndpointView }) {
  if (!e.history.length) return null;
  return (
    <div className="flex items-end gap-px h-4" role="img" aria-label={`Last ${e.history.length} probes`}>
      {e.history.map((h, i) => (
        <span key={i} title={`${when(h.at)}: ${h.status}${h.latencyMs !== null ? `, ${h.latencyMs} ms` : ""}`} className={`w-1 h-full rounded-sm ${h.status === "up" ? "bg-success" : h.status === "degraded" ? "bg-warning" : "bg-error"}`} />
      ))}
    </div>
  );
}

export function Endpoints() {
  const { projectId = "" } = useParams();
  const [eps, reload] = useObserved((s) => ops.endpoints(projectId, s), [projectId]);
  const [graph, reloadGraph] = useObserved((s) => ops.dependencies(projectId, s), [projectId]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const refresh = () => {
    reload();
    reloadGraph();
  };

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  const all = eps.state === "ready" ? (eps.data ?? []) : [];
  const nodes = new Map<string, DependencyNode>((graph.state === "ready" ? (graph.data?.nodes ?? []) : []).map((n) => [n.id, n]));
  const edges = graph.state === "ready" ? (graph.data?.edges ?? []) : [];
  const impact = graph.state === "ready" ? (graph.data?.impact ?? []) : [];

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Endpoints & Dependencies" subtitle="Project URLs, their measured health, and what depends on what." actions={<Button onClick={refresh}><Icon name="sync" /> Refresh</Button>} />

      <Panel title="Add an endpoint">
        <AddEndpoint projectId={projectId} existing={all} onAdded={refresh} />
      </Panel>

      <Panel title="Project endpoints">
        {eps.state === "loading" && <Loading />}
        {eps.state === "error" && <ErrorState error={eps.error} onRetry={reload} what="endpoints" />}
        {eps.state === "ready" && (
          <>
            <ObservedMeta o={eps.observed} />
            {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
            {all.length === 0 ? (
              <StateBox icon="language" title="No endpoints registered">Add the URLs this project serves. Nothing is discovered or claimed automatically.</StateBox>
            ) : (
              <ul className="flex flex-col gap-gutter-sm">
                {all.map((e) => {
                  const st = e.last?.status ?? "unknown";
                  return (
                    <li key={e.id} className="rounded border border-outline-variant p-gutter-sm flex flex-col gap-gutter-xs">
                      <div className="flex flex-wrap items-center justify-between gap-gutter-xs">
                        <span className="flex items-center gap-gutter-xs min-w-0">
                          <Dot tone={statusTone[st]} label={st} />
                          <span className="font-title text-title-sm">{e.name}</span>
                          <Badge>{e.kind}</Badge>
                          {e.environment && <Badge tone="tertiary">{e.environment}</Badge>}
                        </span>
                        <Badge tone={statusTone[st]} dot>{e.last ? st : e.probe ? "not probed yet" : "probing off"}</Badge>
                      </div>
                      <p dir="ltr" className="font-mono text-mono-sm text-on-surface-variant break-all">{e.url}</p>
                      <p className="font-body text-body-sm text-on-surface-variant tabular-nums">
                        {e.last ? (
                          <>
                            {e.last.httpStatus !== null ? `HTTP ${e.last.httpStatus}` : (e.last.failure ?? "no response")}
                            {e.last.latencyMs !== null ? ` · ${e.last.latencyMs} ms` : ""}
                            {e.last.detail ? ` · ${e.last.detail}` : ""}
                            {` · checked ${relativeTime(e.last.at)}`}
                            {e.last.tls?.daysLeft !== null && e.last.tls?.daysLeft !== undefined ? ` · TLS ${e.last.tls.daysLeft} days left${e.last.tls.issuer ? ` (${e.last.tls.issuer})` : ""}` : ""}
                          </>
                        ) : (
                          "Health Unknown until the first probe."
                        )}
                        {e.uptime ? ` · up ${Math.round(e.uptime.ratio * 100)}% of the last ${e.uptime.probes} probes` : ""}
                      </p>
                      <History e={e} />
                      {e.dependsOn.length > 0 && (
                        <div className="flex flex-wrap items-center gap-gutter-xs font-body text-body-sm">
                          <span className="text-on-surface-variant">Depends on</span>
                          {e.dependsOn.map((d) => {
                            const n = nodes.get(`${d.kind}:${d.ref}`);
                            return <Badge key={`${d.kind}:${d.ref}`} tone={statusTone[n?.status ?? "unknown"]} dot {...(n?.detail ? { title: n.detail } : {})}>{d.kind === "endpoint" ? (all.find((x) => x.id === d.ref)?.name ?? d.ref) : `${d.kind} ${d.ref}`}</Badge>;
                          })}
                        </div>
                      )}
                      {removing === e.id ? (
                        <div className="flex flex-wrap items-center gap-gutter-xs">
                          <span className="font-body text-body-sm">Remove {e.name}? Its probe history is dropped.</span>
                          <Button onClick={() => setRemoving(null)}>Keep</Button>
                          <Button variant="danger" disabled={busy !== null} onClick={() => void act(`rm:${e.id}`, async () => { await ops.deleteEndpoint(projectId, e.id); setRemoving(null); })}>Remove</Button>
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-gutter-xs">
                          <Button className="py-0.5" disabled={busy !== null} onClick={() => void act(`probe:${e.id}`, () => ops.probeEndpoint(projectId, e.id))}>{busy === `probe:${e.id}` ? "Probing…" : "Probe now"}</Button>
                          <Button className="py-0.5" variant="ghost" disabled={busy !== null} onClick={() => setRemoving(e.id)}>Remove</Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </Panel>

      <div className="grid gap-gutter-lg lg:grid-cols-2">
        <Panel title="Resource dependency map">
          {graph.state === "loading" && <Loading />}
          {graph.state === "error" && <ErrorState error={graph.error} onRetry={reloadGraph} what="dependency map" />}
          {graph.state === "ready" && (
            <>
              <ObservedMeta o={graph.observed} />
              {nodes.size === 0 ? (
                <StateBox icon="account_tree" title="Nothing mapped yet">Dependencies come from what you declare when adding an endpoint; their state is read from probes and the host bridge.</StateBox>
              ) : (
                <ul className="flex flex-col gap-gutter-sm">
                  {[...nodes.values()].filter((n) => n.kind === "endpoint" && edges.some((ed) => ed.from === n.id)).map((n) => (
                    <li key={n.id}>
                      <div className="flex items-center gap-gutter-xs"><Dot tone={statusTone[n.status]} label={n.status} /><span className="font-title text-title-sm">{n.label}</span></div>
                      <ul className="ms-gutter-lg border-s border-outline-variant ps-gutter-sm flex flex-col gap-0.5">
                        {edges.filter((ed) => ed.from === n.id).map((ed) => {
                          const t = nodes.get(ed.to);
                          return t ? (
                            <li key={ed.to} className="flex flex-wrap items-center gap-gutter-xs font-body text-body-sm">
                              <Icon name="arrow_forward" className="text-on-surface-variant" />
                              <Dot tone={statusTone[t.status]} label={t.status} />
                              <span>{t.label}</span>
                              <Badge>{t.kind}</Badge>
                              {t.detail && <span className="text-on-surface-variant">{t.detail}</span>}
                            </li>
                          ) : null;
                        })}
                      </ul>
                    </li>
                  ))}
                  {[...nodes.values()].filter((n) => n.kind === "endpoint" && !edges.some((ed) => ed.from === n.id || ed.to === n.id)).length > 0 && (
                    <li className="font-body text-body-sm text-on-surface-variant">
                      No declared dependencies: {[...nodes.values()].filter((n) => n.kind === "endpoint" && !edges.some((ed) => ed.from === n.id || ed.to === n.id)).map((n) => n.label).join(", ")}
                    </li>
                  )}
                </ul>
              )}
            </>
          )}
        </Panel>

        <Panel title="Impact of failing resources">
          {impact.length === 0 ? (
            <StateBox icon="check_circle" title="No failing resource affects other endpoints">Resources whose state is Unknown are not counted as failing.</StateBox>
          ) : (
            <ul className="flex flex-col gap-gutter-sm">
              {impact.map((i) => {
                const n = nodes.get(i.node);
                return (
                  <li key={i.node} className="rounded border border-outline-variant p-gutter-sm">
                    <div className="flex items-center gap-gutter-xs"><Dot tone={statusTone[n?.status ?? "unknown"]} label={n?.status ?? "unknown"} /><span className="font-title text-title-sm">{n?.label ?? i.node}</span><Badge>{n?.kind ?? "?"}</Badge></div>
                    <p className="font-body text-body-sm text-on-surface-variant">
                      {i.affects.length ? `Affects ${i.affects.map((a) => nodes.get(a)?.label ?? a).join(", ")}` : "No other endpoint depends on it."}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="font-body text-body-sm text-on-surface-variant">Reverse proxy routes are not read: no proxy configuration adapter is installed, so route-to-service mapping is Unknown.</p>
        </Panel>
      </div>
    </div>
  );
}
