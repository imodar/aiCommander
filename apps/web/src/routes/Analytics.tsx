import { useState } from "react";
import { useParams } from "react-router-dom";
import { ops } from "../api/ops";
import { Panel, Stat } from "../components/OpsKit";
import { Badge, Button, ErrorState, Icon, Loading, ObservedMeta, PageHeader, StateBox } from "../components/ui";
import { duration, relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";

const WINDOWS = [7, 14, 30, 90];
const KINDS = ["owner", "agent", "service", "external"] as const;
const kindColor: Record<(typeof KINDS)[number], string> = { owner: "bg-primary", agent: "bg-tertiary", service: "bg-secondary", external: "bg-warning" };
const ms = (v: number | null) => (v === null ? "Unknown" : v < 1000 ? `${v} ms` : duration(v));

export function Analytics() {
  const { projectId = "" } = useParams();
  const [days, setDays] = useState(14);
  const [load, reload] = useObserved((s) => ops.analytics(projectId, days, s), [projectId, days]);
  const a = load.state === "ready" ? load.data : null;
  const peak = a ? Math.max(1, ...a.daily.map((d) => d.messages)) : 1;

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader
        title="Analytics"
        subtitle="Counted from this project's event logs. Nothing is estimated; what is not recorded is shown as Unknown."
        actions={
          <>
            <div role="tablist" aria-label="Time window" className="flex gap-gutter-xs">
              {WINDOWS.map((w) => (
                <button key={w} role="tab" type="button" aria-selected={days === w} onClick={() => setDays(w)} className={`px-gutter-sm py-1 rounded font-label text-label-md ${days === w ? "bg-primary text-on-primary" : "bg-surface-container text-on-surface-variant"}`}>{w} days</button>
              ))}
            </div>
            <Button onClick={reload}><Icon name="sync" /> Refresh</Button>
          </>
        }
      />
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="analytics" />}
      {a && (
        <>
          <ObservedMeta o={load.observed!} />
          <div className="grid gap-gutter-md grid-cols-2 lg:grid-cols-5">
            <Stat label="Messages" value={String(a.totals.messages)} hint={`last ${a.days} days`} />
            <Stat label="Events" value={String(a.totals.events)} />
            <Stat label="Sessions" value={String(a.totals.sessions)} hint={Object.entries(a.totals.sessionsByStatus).map(([k, v]) => `${v} ${k}`).join(", ") || "none"} />
            <Stat label="Operations started" value={String(a.totals.operations)} />
            <Stat label="Delivery failures" value={String(a.totals.deliveryFailures)} />
          </div>

          <Panel title="Messages per day" actions={<div className="flex flex-wrap gap-gutter-sm">{KINDS.map((k) => <span key={k} className="flex items-center gap-gutter-xs font-label text-label-sm text-on-surface-variant"><span className={`w-2 h-2 rounded-sm ${kindColor[k]}`} aria-hidden="true" />{k}</span>)}</div>}>
            {a.totals.messages === 0 ? (
              <StateBox icon="analytics" title="No messages in this window" />
            ) : (
              <>
                <div className="flex items-end gap-px h-40" aria-hidden="true">
                  {a.daily.map((d) => (
                    <div key={d.day} className="flex-1 min-w-0 h-full flex flex-col justify-end" title={`${d.day}: ${d.messages} message(s), ${d.events} event(s)`}>
                      {KINDS.map((k) => (d.byActorKind[k] ? <div key={k} className={`${kindColor[k]} w-full`} style={{ height: `${(d.byActorKind[k]! / peak) * 100}%` }} /> : null))}
                    </div>
                  ))}
                </div>
                <div className="flex justify-between font-label text-label-sm text-on-surface-variant tabular-nums" dir="ltr">
                  <span>{a.daily[0]?.day}</span>
                  <span>peak {peak}/day</span>
                  <span>{a.daily[a.daily.length - 1]?.day}</span>
                </div>
                <table className="sr-only">
                  <caption>Messages per day by sender kind</caption>
                  <thead><tr><th>Day</th>{KINDS.map((k) => <th key={k}>{k}</th>)}<th>Events</th></tr></thead>
                  <tbody>{a.daily.map((d) => <tr key={d.day}><td>{d.day}</td>{KINDS.map((k) => <td key={k}>{d.byActorKind[k] ?? 0}</td>)}<td>{d.events}</td></tr>)}</tbody>
                </table>
              </>
            )}
          </Panel>

          <div className="grid gap-gutter-lg lg:grid-cols-2">
            <Panel title="Who is active">
              {a.actors.length === 0 ? (
                <StateBox icon="badge" title="No activity in this window" />
              ) : (
                <table className="w-full font-body text-body-sm">
                  <thead className="font-label text-label-sm text-on-surface-variant"><tr><th className="text-start py-1">Actor</th><th className="text-end">Messages</th><th className="text-end">Events</th><th className="text-end">Last</th></tr></thead>
                  <tbody>
                    {a.actors.map((x) => (
                      <tr key={`${x.actor.kind}:${x.actor.id}`} className="border-t border-outline-variant">
                        <td className="py-1.5">{x.actor.displayName ?? x.actor.id} <Badge>{x.actor.kind}</Badge></td>
                        <td className="text-end tabular-nums">{x.messages}</td>
                        <td className="text-end tabular-nums">{x.events}</td>
                        <td className="text-end">{relativeTime(x.lastAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className="font-body text-body-sm text-on-surface-variant">Busiest hour (UTC): {a.busiestHourUtc === null ? "Unknown" : `${String(a.busiestHourUtc).padStart(2, "0")}:00`}</p>
            </Panel>

            <Panel title="Operations">
              {a.totals.operations === 0 ? (
                <p className="font-body text-body-sm text-on-surface-variant">No operations were started in this window.</p>
              ) : (
                <div className="flex flex-wrap gap-gutter-xs">
                  {Object.entries(a.totals.operationsByOutcome).map(([k, v]) => <Badge key={k} tone={k === "succeeded" ? "success" : k === "failed" ? "error" : "warning"}>{v} {k}</Badge>)}
                </div>
              )}
              <p className="font-body text-body-sm tabular-nums">Duration from intent to result ({a.operationDurations.count} finished): median {ms(a.operationDurations.p50Ms)}, p90 {ms(a.operationDurations.p90Ms)}, longest {ms(a.operationDurations.maxMs)}.</p>
              <div>
                <p className="font-label text-label-sm text-on-surface-variant mb-gutter-xs">Not observable yet (shown as Unknown, never estimated)</p>
                <ul className="list-disc ps-gutter-lg font-body text-body-sm text-on-surface-variant">{a.notObservable.map((n) => <li key={n}>{n}</li>)}</ul>
              </div>
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}
