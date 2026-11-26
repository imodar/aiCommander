import { useEffect, useState } from "react";
import { api } from "../api/endpoints";
import { Badge, Card, ErrorState, Loading, ObservedMeta, PageHeader, StateBox, type Tone } from "../components/ui";
import { bytes, num, relativeTime } from "../lib/format";
import { useObserved } from "../lib/hooks";

/*
 * Provisional view types for the monitoring thread's DTOs
 * (packages/contracts/src/infrastructure.ts on feat/infra-monitoring).
 * Every metric is nullable: null = unknown, never 0. Replace with the shared
 * types once that branch merges.
 */
interface ServerSummary {
  id: string;
  name?: string;
  reachability?: "reachable" | "unreachable" | "unknown" | string;
  lastSeenAt?: string | null;
}
interface HostMetrics {
  cpuPercent?: number | null;
  load1?: number | null;
  memoryUsedBytes?: number | null;
  memoryTotalBytes?: number | null;
  diskUsedBytes?: number | null;
  diskTotalBytes?: number | null;
  uptimeSeconds?: number | null;
}
interface ContainerSummary {
  id: string;
  name?: string;
  image?: string;
  state?: string;
  health?: string | null;
  stack?: string | null;
}
interface ComposeStack {
  name: string;
  services?: number | null;
  running?: number | null;
  status?: string;
}

const stateTone = (s: string | null | undefined): Tone =>
  s === "running" || s === "healthy" || s === "reachable" ? "success" : s === "exited" || s === "unhealthy" || s === "unreachable" || s === "dead" ? "error" : s === "restarting" || s === "starting" || s === "paused" ? "warning" : "neutral";

export function Infra() {
  const [servers, reloadServers] = useObserved((s) => api.infra<ServerSummary[]>("servers", s), []);
  const list = servers.state === "ready" ? (servers.data ?? []) : [];
  const [picked, setPicked] = useState<string | null>(null);
  const serverId = picked ?? list[0]?.id ?? null;

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Servers & Docker" subtitle="Read-only view through the host bridge. Unknown values are shown as Unknown, never as zero." />
      {servers.state === "loading" && <Loading />}
      {servers.state === "error" && (
        <ErrorState error={servers.error} onRetry={reloadServers} what={servers.error.status === 404 ? "endpoint:Infrastructure monitoring" : "servers"} />
      )}
      {servers.state === "ready" && (
        <>
          <ObservedMeta o={servers.observed} />
          {list.length === 0 ? (
            <Card><StateBox icon="dns" title="No servers configured">The operator has not registered any host with the bridge.</StateBox></Card>
          ) : (
            <>
              <div role="tablist" aria-label="Servers" className="flex flex-wrap gap-gutter-xs">
                {list.map((s) => (
                  <button key={s.id} role="tab" type="button" aria-selected={s.id === serverId} onClick={() => setPicked(s.id)} className={`flex items-center gap-gutter-xs px-gutter-md py-1.5 rounded border font-label text-label-md ${s.id === serverId ? "border-primary bg-surface-container-lowest" : "border-outline-variant hover:bg-surface-container"}`}>
                    {s.name ?? s.id}
                    <Badge tone={stateTone(s.reachability)} dot>{s.reachability ?? "unknown"}</Badge>
                  </button>
                ))}
              </div>
              {serverId && <ServerPanel key={serverId} serverId={serverId} />}
            </>
          )}
        </>
      )}
    </div>
  );
}

function ServerPanel({ serverId }: { serverId: string }) {
  const id = encodeURIComponent(serverId);
  const [metrics, reloadMetrics] = useObserved((s) => api.infra<HostMetrics>(`servers/${id}/metrics`, s), [serverId]);
  const [containers, reloadContainers] = useObserved((s) => api.infra<ContainerSummary[]>(`containers?serverId=${id}`, s), [serverId]);
  const [stacks, reloadStacks] = useObserved((s) => api.infra<ComposeStack[]>(`stacks?serverId=${id}`, s), [serverId]);

  // Poll while visible (metrics are sampled every 10s server-side). Infra SSE hints can replace this
  // once the backend exposes a non-project event stream for canonical infrastructure.
  useEffect(() => {
    const tick = (fn: () => void, ms: number) => setInterval(() => document.visibilityState === "visible" && fn(), ms);
    const a = tick(reloadMetrics, 10_000);
    const b = tick(reloadContainers, 30_000);
    return () => { clearInterval(a); clearInterval(b); };
  }, [reloadMetrics, reloadContainers]);

  const m = metrics.state === "ready" ? metrics.data : null;
  return (
    <div className="grid gap-gutter-lg lg:grid-cols-3">
      <Card className="p-gutter-lg">
        <h2 className="font-title text-title-md mb-gutter-sm">Host</h2>
        {metrics.state === "loading" && <Loading />}
        {metrics.state === "error" && <ErrorState error={metrics.error} onRetry={reloadMetrics} what="host metrics" />}
        {metrics.state === "ready" && (
          <>
            <ObservedMeta o={metrics.observed} />
            <dl className="mt-gutter-md grid grid-cols-2 gap-gutter-sm font-body text-body-sm">
              <Metric label="CPU" value={num(m?.cpuPercent, "%", 0)} />
              <Metric label="Load (1m)" value={num(m?.load1, "", 2)} />
              <Metric label="Memory" value={m?.memoryUsedBytes != null || m?.memoryTotalBytes != null ? `${bytes(m?.memoryUsedBytes)} / ${bytes(m?.memoryTotalBytes)}` : "Unknown"} />
              <Metric label="Disk" value={m?.diskUsedBytes != null || m?.diskTotalBytes != null ? `${bytes(m?.diskUsedBytes)} / ${bytes(m?.diskTotalBytes)}` : "Unknown"} />
              <Metric label="Uptime" value={m?.uptimeSeconds != null ? relativeTime(new Date(Date.now() - m.uptimeSeconds * 1000).toISOString()).replace(" ago", "") : "Unknown"} />
            </dl>
          </>
        )}
      </Card>
      <Card className="p-gutter-lg lg:col-span-2">
        <h2 className="font-title text-title-md mb-gutter-sm">Containers</h2>
        {containers.state === "loading" && <Loading />}
        {containers.state === "error" && <ErrorState error={containers.error} onRetry={reloadContainers} what="containers" />}
        {containers.state === "ready" && (
          <>
            <ObservedMeta o={containers.observed} />
            {!containers.data?.length ? (
              <StateBox icon="deployed_code" title="No containers reported" />
            ) : (
              <div className="overflow-x-auto mt-gutter-sm">
                <table className="w-full text-start font-body text-body-sm">
                  <thead className="font-label text-label-sm text-on-surface-variant">
                    <tr><th className="text-start py-1">Name</th><th className="text-start">Image</th><th className="text-start">State</th><th className="text-start">Health</th></tr>
                  </thead>
                  <tbody>
                    {containers.data.map((c) => (
                      <tr key={c.id} className="border-t border-outline-variant">
                        <td className="py-1.5 font-mono text-mono-sm">{c.name ?? c.id.slice(0, 12)}</td>
                        <td className="font-mono text-mono-sm text-on-surface-variant truncate max-w-48">{c.image ?? "Unknown"}</td>
                        <td><Badge tone={stateTone(c.state)} dot>{c.state ?? "unknown"}</Badge></td>
                        <td>{c.health ? <Badge tone={stateTone(c.health)}>{c.health}</Badge> : <span className="text-on-surface-variant">none</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </Card>
      <Card className="p-gutter-lg lg:col-span-3">
        <h2 className="font-title text-title-md mb-gutter-sm">Compose stacks</h2>
        {stacks.state === "loading" && <Loading />}
        {stacks.state === "error" && <ErrorState error={stacks.error} onRetry={reloadStacks} what="stacks" />}
        {stacks.state === "ready" && (
          <>
            <ObservedMeta o={stacks.observed} />
            {!stacks.data?.length ? (
              <StateBox icon="stacks" title="No compose stacks reported" />
            ) : (
              <ul className="mt-gutter-sm grid gap-gutter-sm sm:grid-cols-2 lg:grid-cols-3">
                {stacks.data.map((s) => (
                  <li key={s.name} className="rounded border border-outline-variant p-gutter-sm flex items-center justify-between gap-gutter-xs">
                    <span className="font-mono text-mono-md truncate">{s.name}</span>
                    <span className="font-label text-label-sm text-on-surface-variant tabular-nums">
                      {num(s.running)} / {num(s.services)} running
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Card>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="font-label text-label-sm text-on-surface-variant">{label}</dt>
      <dd className={`font-mono text-mono-md tabular-nums ${value === "Unknown" ? "text-on-surface-variant" : ""}`}>{value}</dd>
    </div>
  );
}
