import { ProjectRepoPanel } from "../components/GitHub";
import { AgentsCommCard, GlmCapacityCard } from "../components/CommsDashboard";
import type { EventEnvelope } from "@aicommander/contracts";
import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import type { StreamItem } from "../api/events";
import type { IconName } from "../icons";
import { Kpi, KpiStrip, MiniBars } from "../components/Kpi";
import { streamLabel, streamTone } from "../components/Shell";
import { ops as opsApi } from "../api/ops";
import { KV } from "../components/OpsKit";
import { Badge, Card, Dot, ErrorState, Icon, Loading, PageHeader, StateBox, type Tone } from "../components/ui";
import { bytes, clockTime, duration, relativeTime } from "../lib/format";
import { useNow, useObserved, useProjectEvents } from "../lib/hooks";

const MAX_ITEMS = 500;

interface OpState {
  id: string;
  action: string;
  startedAt: string;
  actor: string;
  outcome: "running" | "succeeded" | "failed" | "unknown";
  endedAt?: string;
  detail?: string;
}

export function reduceOps(ops: Map<string, OpState>, ev: EventEnvelope): Map<string, OpState> {
  if (ev.type === "operation.intent") {
    const next = new Map(ops);
    next.set(ev.payload.operationId, {
      id: ev.payload.operationId,
      action: ev.payload.action,
      startedAt: ev.occurredAt,
      actor: ev.actor.displayName ?? ev.actor.id,
      outcome: "running",
    });
    return next;
  }
  if (ev.type === "operation.result") {
    const next = new Map(ops);
    const prev = next.get(ev.payload.operationId);
    next.set(ev.payload.operationId, {
      id: ev.payload.operationId,
      action: prev?.action ?? "(intent not seen)",
      startedAt: prev?.startedAt ?? ev.occurredAt,
      actor: prev?.actor ?? ev.actor.id,
      outcome: ev.payload.outcome,
      endedAt: ev.occurredAt,
      ...(ev.payload.detail ? { detail: ev.payload.detail } : {}),
    });
    return next;
  }
  return ops;
}

const outcomeTone: Record<OpState["outcome"], Tone> = { running: "primary", succeeded: "success", failed: "error", unknown: "warning" };

function describe(i: StreamItem): { icon: IconName; title: string; detail?: string | undefined; tone: Tone } {
  if (i.kind === "invalid") return { icon: "report", title: `Rejected ${i.type} event`, detail: i.reason, tone: "error" };
  if (i.kind === "infra") return { icon: "dns", title: i.type.replace("infra.", "Infra: "), tone: "neutral" };
  const e = i.event;
  const who = e.actor.displayName ?? e.actor.id;
  switch (e.type) {
    case "project.created":
      return { icon: "folder", title: `Project created by ${who}`, tone: "neutral" };
    case "project.updated":
      return { icon: "edit", title: `Project updated by ${who}`, detail: e.payload.status ? `status → ${e.payload.status}` : undefined, tone: "neutral" };
    case "session.opened":
      return { icon: "add_comment", title: `Session opened: ${e.payload.title}`, detail: `by ${who}`, tone: "primary" };
    case "session.status_changed":
      return {
        icon: "speaker_notes_off",
        title: `Session ${e.payload.to}`,
        detail: e.payload.reason,
        tone: e.payload.to === "paused" ? "warning" : e.payload.to === "open" ? "success" : "neutral",
      };
    case "session.closed": // legacy event from stores written before session statuses existed
      return { icon: "speaker_notes_off", title: "Session closed", detail: e.payload.reason, tone: "neutral" };
    case "session.runtime_bound":
      return { icon: "link", title: `Runtime bound: ${e.payload.binding.runtime}`, detail: `state ${e.payload.binding.state}`, tone: "tertiary" };
    case "message.appended":
      return { icon: "chat", title: `Message from ${who}`, detail: e.payload.message.content.type === "text" ? e.payload.message.content.text.slice(0, 140) : "attachment", tone: "neutral" };
    case "message.delivery_changed":
      return { icon: "local_shipping", title: `Delivery → ${e.payload.to}`, detail: e.payload.detail, tone: e.payload.to === "failed" ? "error" : e.payload.to === "unknown" ? "warning" : "neutral" };
    case "operation.intent":
      return { icon: "play_arrow", title: `Operation started: ${e.payload.action}`, detail: `by ${who}`, tone: "primary" };
    case "operation.result":
      return { icon: "flag", title: `Operation ${e.payload.outcome}`, detail: e.payload.detail, tone: outcomeTone[e.payload.outcome] };
  }
}

export function LiveOps() {
  const { projectId = "" } = useParams();
  const [items, setItems] = useState<StreamItem[]>([]);
  const [ops, setOps] = useState<Map<string, OpState>>(new Map());
  const [resyncs, setResyncs] = useState(0);
  const [openedAt] = useState(() => Date.now());
  const now = useNow(1000);
  const [live, reloadLive] = useObserved((s) => opsApi.projectLive(projectId, s), [projectId]);
  const status = useProjectEvents(projectId, {
    onItem: (i) => {
      setItems((cur) => [i, ...cur].slice(0, MAX_ITEMS));
      if (i.kind === "platform") setOps((cur) => reduceOps(cur, i.event));
      if (i.kind === "platform" && (i.event.type.startsWith("session.") || i.event.type.startsWith("operation."))) reloadLive();
    },
    onResync: () => setResyncs((n) => n + 1),
  });
  const opList = [...ops.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const running = opList.filter((o) => o.outcome === "running").length;
  const lastAt = items[0]?.receivedAt;
  // Real per-minute counts of received events (oldest first); only what this page has seen.
  const perMinute = Array.from({ length: 8 }, (_, i) => {
    const end = now - (7 - i) * 60_000;
    return items.filter((x) => x.receivedAt <= end && x.receivedAt > end - 60_000).length;
  });

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Live Operations" subtitle="Events from this project's live stream, as they arrive." />
      <ProjectRepoPanel projectId={projectId} />
      <KpiStrip cols={4}>
        <Kpi label="Stream" icon="sensors" text={<span className="flex items-center gap-gutter-xs"><Dot tone={streamTone[status]} label={streamLabel[status]} />{status}</span>} />
        <Kpi
          label="Events, last 8 minutes"
          icon="monitoring"
          value={perMinute.reduce((a, b) => a + b, 0)}
          hint={lastAt ? `last ${duration(now - lastAt)} ago` : "none yet"}
          aside={<MiniBars values={perMinute} label="Events received per minute, last 8 minutes" />}
        />
        <Kpi label="Operations running" icon="pending_actions" value={running} />
        <Kpi label="Reconnects" icon="sync" value={resyncs} hint={`watching for ${duration(now - openedAt)}`} />
      </KpiStrip>
      <AgentsCommCard projectId={projectId} />
      <GlmCapacityCard projectId={projectId} />

      <div className="grid gap-gutter-lg lg:grid-cols-5">
        <Card className="lg:col-span-3">
          <h2 className="font-title text-title-md px-gutter-lg pt-gutter-lg">Event timeline</h2>
          {items.length === 0 ? (
            <StateBox icon="sensors" title={status === "live" ? "Connected. Waiting for events." : streamLabel[status]}>
              Events replayed by the server after a reconnect appear here too. Nothing is simulated.
            </StateBox>
          ) : (
            <ol className="p-gutter-lg flex flex-col gap-gutter-sm" aria-live="polite">
              {items.map((i, idx) => {
                const d = describe(i);
                const at = i.kind === "platform" ? i.event.occurredAt : new Date(i.receivedAt).toISOString();
                return (
                  <li key={i.kind === "platform" ? i.event.id : `${idx}-${i.receivedAt}`} className="enter-up flex gap-gutter-sm">
                    <Icon name={d.icon} className="text-on-surface-variant mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-gutter-xs">
                        <span className="font-title text-title-sm">{d.title}</span>
                        <time className="font-mono text-mono-sm text-on-surface-variant tabular-nums" dateTime={at}>{clockTime(at)}</time>
                      </div>
                      {d.detail && <p className="font-body text-body-sm text-on-surface-variant truncate">{d.detail}</p>}
                      {i.kind === "platform" && <p className="font-mono text-mono-sm text-on-surface-variant">{i.event.stream} #{i.event.seq}</p>}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </Card>

        <div className="lg:col-span-2 flex flex-col gap-gutter-lg">
          <HostCard now={now} />
          <Card>
            <h2 className="font-title text-title-md px-gutter-lg pt-gutter-lg">Operations</h2>
            {opList.length === 0 ? (
              <StateBox icon="pending_actions" title="No operations seen">Operations appear when the backend records an intent.</StateBox>
            ) : (
              <ul className="p-gutter-lg flex flex-col gap-gutter-sm">
                {opList.map((o) => (
                  <li key={o.id} className="enter-up rounded bg-surface-container-low p-gutter-md">
                    <div className="flex items-center justify-between gap-gutter-xs">
                      <span className="font-mono text-mono-md truncate">{o.action}</span>
                      <Badge tone={outcomeTone[o.outcome]} dot>{o.outcome}</Badge>
                    </div>
                    <p className="font-label text-label-sm text-on-surface-variant tabular-nums">
                      {o.actor} · {o.endedAt ? `took ${duration(Date.parse(o.endedAt) - Date.parse(o.startedAt))}` : `running ${duration(now - Date.parse(o.startedAt))}`}
                    </p>
                    {o.outcome === "unknown" && <p className="font-body text-body-sm text-warning">Effect unknown: needs reconciliation, will not be replayed automatically.</p>}
                    {o.detail && <p className="font-body text-body-sm text-on-surface-variant">{o.detail}</p>}
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card>
            <h2 className="font-title text-title-md px-gutter-lg pt-gutter-lg">Runtimes bound to sessions</h2>
            {live.state === "loading" && <Loading />}
            {live.state === "error" && <ErrorState error={live.error} onRetry={reloadLive} what="runtimes" />}
            {live.state === "ready" && (
              !live.data?.runtimes.length ? (
                <StateBox icon="smart_toy" title="No runtime bound">A runtime appears here when a session records a binding. Its state stays Unknown until an adapter verifies it.</StateBox>
              ) : (
                <ul className="p-gutter-lg flex flex-col gap-gutter-sm">
                  {live.data.runtimes.map((r) => (
                    <li key={`${r.sessionId}:${r.nativeSessionId}`} className="rounded bg-surface-container-low p-gutter-md">
                      <div className="flex items-center justify-between gap-gutter-xs">
                        <span className="font-mono text-mono-md truncate">{r.runtime}</span>
                        <Badge tone={r.state === "active" ? "success" : r.state === "detached" ? "neutral" : "warning"} dot>{r.state}</Badge>
                      </div>
                      <p className="font-label text-label-sm text-on-surface-variant">{r.sessionTitle} · bound {relativeTime(r.boundAt)}</p>
                    </li>
                  ))}
                </ul>
              )
            )}
            {live.state === "ready" && live.data && (
              <p className="px-gutter-lg pb-gutter-md font-label text-label-sm text-on-surface-variant tabular-nums">
                Sessions: {live.data.sessions.open} open, {live.data.sessions.paused} paused, {live.data.sessions.archived} archived · {live.data.unresolvedOperations} operation(s) awaiting reconciliation
              </p>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}

/** Commander's own host, read-only. Owner only: other principals get 403 and the card says so. */
function HostCard({ now }: { now: number }) {
  const [host, reload] = useObserved((s) => opsApi.host(s), []);
  useEffect(() => {
    const t = setInterval(reload, 15_000);
    return () => clearInterval(t);
  }, [reload]);
  return (
    <Card>
      <h2 className="font-title text-title-md px-gutter-lg pt-gutter-lg">Commander host</h2>
      {host.state === "loading" && <Loading />}
      {host.state === "error" && <ErrorState error={host.error} onRetry={reload} what="host activity" />}
      {host.state === "ready" && host.data && (
        <div className="p-gutter-lg flex flex-col gap-gutter-sm">
          {host.data.writePaused && <Badge tone="warning" dot>AI writes paused</Badge>}
          <KV rows={[
            ["Host", `${host.data.host.hostname} (${host.data.host.platform})`],
            ["Load", host.data.host.loadAverage ? host.data.host.loadAverage.map((l) => l.toFixed(2)).join(" / ") + ` on ${host.data.host.cpus} CPU(s)` : "Unknown"],
            ["Memory free", `${bytes(host.data.host.memoryFreeBytes)} of ${bytes(host.data.host.memoryTotalBytes)}`],
            ["Disk free", host.data.disk.freeBytes === null ? "Unknown" : `${bytes(host.data.disk.freeBytes)} of ${bytes(host.data.disk.totalBytes)}`],
            ["Commander", `pid ${host.data.process.pid}, up ${duration(host.data.process.uptimeSeconds * 1000)}, ${bytes(host.data.process.rssBytes)} RSS, Node ${host.data.process.node}`],
            ["Monitoring", host.data.monitoring.enabled ? `${host.data.monitoring.servers.filter((s) => s.reachable).length}/${host.data.monitoring.servers.length} server(s) reachable` : "host bridge not configured"],
          ]} />
          <p className="font-label text-label-sm text-on-surface-variant">Refreshed {duration(now - Date.parse(host.observed.observedAt))} ago</p>
        </div>
      )}
    </Card>
  );
}
