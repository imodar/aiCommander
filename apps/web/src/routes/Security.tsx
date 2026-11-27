import type { AuditEntry, SecurityAlert } from "@aicommander/contracts";
import { useState } from "react";
import { api } from "../api/endpoints";
import { type AuditFilters, ops } from "../api/ops";
import { Field, fieldClass, KV, Panel, errText, when } from "../components/OpsKit";
import { Badge, Button, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox, type Tone } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";

const severityTone: Record<SecurityAlert["severity"], Tone> = { critical: "error", warning: "warning", info: "neutral" };
const outcomeTone = (o: AuditEntry["outcome"]): Tone => (o === "failed" ? "error" : o === "refused" || o === "unknown" ? "warning" : o === "succeeded" ? "success" : "neutral");
const TYPES = ["auth", "control", "backup", "restore", "storage", "endpoint", "project", "session", "message", "operation"];

export function Security() {
  const [alerts, reloadAlerts] = useObserved((s) => ops.alerts(s), []);
  const [principals] = useObserved((s) => ops.principals(s), []);
  const [projects] = useObserved((s) => api.projects(s), []);
  const [filters, setFilters] = useState<AuditFilters>({ limit: 100 });
  const [audit, reloadAudit] = useObserved((s) => ops.audit(filters, s), [filters]);
  const [older, setOlder] = useState<AuditEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);

  const set = (patch: { [K in keyof AuditFilters]?: AuditFilters[K] | undefined }) => {
    setOlder([]);
    setCursor(null);
    setFilters((f) => {
      const next = { ...f, ...patch } as AuditFilters;
      for (const k of Object.keys(next) as (keyof AuditFilters)[]) if (next[k] === "" || next[k] === undefined) delete next[k];
      return next;
    });
  };
  const next = cursor ?? (audit.state === "ready" ? (audit.data?.nextBefore ?? null) : null);
  async function loadOlder() {
    if (!next) return;
    setMoreError(null);
    try {
      const page = await ops.audit({ ...filters, before: next });
      setOlder((cur) => [...cur, ...(page.data?.entries ?? [])]);
      setCursor(page.data?.nextBefore ?? "");
    } catch (e) {
      setMoreError(errText(e));
    }
  }
  const projectName = (id: string | null) => (id && projects.state === "ready" ? (projects.data?.find((p) => p.id === id)?.name ?? id) : id);
  const entries = audit.state === "ready" ? [...(audit.data?.entries ?? []), ...older] : [];

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Security & Audit" subtitle="Who did what, with which authority. Read from the security log and every project event stream." actions={<Button onClick={() => { reloadAlerts(); reloadAudit(); }}><Icon name="sync" /> Refresh</Button>} />

      <div className="grid gap-gutter-lg lg:grid-cols-5">
        <Panel title="Alerts" className="lg:col-span-3">
          {alerts.state === "loading" && <Loading />}
          {alerts.state === "error" && <ErrorState error={alerts.error} onRetry={reloadAlerts} what="alerts" />}
          {alerts.state === "ready" && (
            <>
              <ObservedMeta o={alerts.observed} />
              {(() => {
                const all = alerts.data ?? [];
                const live = all.filter((a) => !a.id.startsWith("ready."));
                const ready = all.filter((a) => a.id.startsWith("ready."));
                const list = (xs: typeof all) => (
                  <ul className="flex flex-col gap-gutter-sm">
                    {xs.map((a) => (
                      <li key={a.id} className="rounded border border-outline-variant p-gutter-sm flex flex-col gap-gutter-xs">
                        <div className="flex flex-wrap items-center justify-between gap-gutter-xs">
                          <span className="font-title text-title-sm">{a.title}</span>
                          <Badge tone={severityTone[a.severity]} dot>{a.severity}</Badge>
                        </div>
                        <p className="bidi-plain font-body text-body-sm text-on-surface-variant">{a.detail}</p>
                        {(a.lastAt || a.firstAt) && <p className="font-label text-label-sm text-on-surface-variant">{a.lastAt ? `last ${relativeTime(a.lastAt)}` : `since ${relativeTime(a.firstAt ?? undefined)}`}{a.projectId ? ` · ${projectName(a.projectId)}` : ""}</p>}
                      </li>
                    ))}
                  </ul>
                );
                return (
                  <>
                    {live.length ? list(live) : <StateBox icon="verified_user" title="No alerts">Nothing in the security log, the stores or the endpoint probes needs attention.</StateBox>}
                    <h3 className="font-title text-title-sm mt-gutter-sm">Production readiness</h3>
                    {ready.length ? list(ready) : <p className="font-body text-body-sm text-on-surface-variant">This server's settings are ready to leave localhost.</p>}
                  </>
                );
              })()}
            </>
          )}
        </Panel>

        <Panel title="Access and capability profiles" className="lg:col-span-2">
          {principals.state === "loading" && <Loading />}
          {principals.state === "error" && <ErrorState error={principals.error} what="principals" />}
          {principals.state === "ready" && (
            <ul className="flex flex-col gap-gutter-sm">
              {(principals.data ?? []).map((p) => (
                <li key={`${p.actor.kind}:${p.actor.id}`} className="rounded border border-outline-variant p-gutter-sm flex flex-col gap-gutter-xs">
                  <div className="flex flex-wrap items-center justify-between gap-gutter-xs">
                    <span className="font-title text-title-sm">{p.actor.displayName ?? p.actor.id}</span>
                    <Badge tone={p.actor.kind === "owner" ? "primary" : "tertiary"}>{p.actor.kind}</Badge>
                  </div>
                  <KV rows={[
                    ["Signs in with", p.via],
                    ["Scopes", p.scopes.join(", ")],
                    ["Projects", p.projects === "*" ? "all" : `${p.projects.length} project(s)`],
                    ["Last request", p.lastSeenAt ? relativeTime(p.lastSeenAt) : "not since this server started"],
                  ]} />
                  {p.note && <p className="font-body text-body-sm text-on-surface-variant">{p.note}</p>}
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <Panel title="Audit stream">
        <div className="flex flex-wrap items-end gap-gutter-sm">
          <Field label="Source">
            <select className={fieldClass} value={filters.source ?? ""} onChange={(e) => set({ source: (e.target.value || undefined) as AuditFilters["source"] })}>
              <option value="">All</option>
              <option value="security">Security log</option>
              <option value="store">Project events</option>
            </select>
          </Field>
          <Field label="Type">
            <select className={fieldClass} value={filters.type ?? ""} onChange={(e) => set({ type: e.target.value || undefined })}>
              <option value="">All</option>
              {TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </Field>
          <Field label="Actor">
            <select className={fieldClass} value={filters.actorKind ?? ""} onChange={(e) => set({ actorKind: e.target.value || undefined })}>
              <option value="">Anyone</option>
              {["owner", "agent", "service", "external"].map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </Field>
          <Field label="Project">
            <select className={fieldClass} value={filters.projectId ?? ""} onChange={(e) => set({ projectId: e.target.value || undefined })}>
              <option value="">All projects</option>
              {projects.state === "ready" && (projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
        </div>
        {audit.state === "loading" && <Loading />}
        {audit.state === "error" && <ErrorState error={audit.error} onRetry={reloadAudit} what="audit stream" />}
        {audit.state === "ready" && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
              <ObservedMeta o={audit.observed} />
              <span className="font-label text-label-sm text-on-surface-variant tabular-nums">{entries.length} of {audit.data?.matched ?? 0} entries</span>
            </div>
            {entries.length === 0 ? (
              <StateBox icon="receipt_long" title="No entries match" />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full font-body text-body-sm">
                  <thead className="font-label text-label-sm text-on-surface-variant">
                    <tr>
                      <th className="text-start py-1 pe-gutter-sm">When</th>
                      <th className="text-start pe-gutter-sm">Event</th>
                      <th className="text-start pe-gutter-sm">What happened</th>
                      <th className="text-start pe-gutter-sm">Actor</th>
                      <th className="text-start">Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {entries.map((e) => (
                      <tr key={e.id} className="border-t border-outline-variant align-top">
                        <td className="py-1.5 pe-gutter-sm whitespace-nowrap"><time dir="ltr" dateTime={e.at} title={when(e.at)}>{relativeTime(e.at)}</time></td>
                        <td className="py-1.5 pe-gutter-sm"><span className="font-mono text-mono-sm">{e.type}</span></td>
                        <td className="py-1.5 pe-gutter-sm min-w-60">
                          <span className="bidi-plain">{e.summary}</span>
                          {(e.projectId || e.stream) && <p className="font-mono text-mono-sm text-on-surface-variant">{projectName(e.projectId)}{e.stream ? ` · ${e.stream} #${e.seq}` : ""}</p>}
                        </td>
                        <td className="py-1.5 pe-gutter-sm">{e.actor ? `${e.actor.displayName ?? e.actor.id} (${e.actor.kind})` : "—"}</td>
                        <td className="py-1.5">{e.outcome ? <Badge tone={outcomeTone(e.outcome)}>{e.outcome}</Badge> : <span className="text-on-surface-variant">recorded</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {moreError && <p role="alert" className="font-body text-body-sm text-error">{moreError}</p>}
            {next ? <Button onClick={() => void loadOlder()}>Load older entries</Button> : null}
          </>
        )}
      </Panel>
    </div>
  );
}
