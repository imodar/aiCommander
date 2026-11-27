import { useEffect, useState } from "react";
import { api } from "../api/endpoints";
import { ServersManager } from "../components/ServersManager";
import { SshServersCard } from "../components/SshServersCard";
import { Badge, Card, ErrorState, Loading, ObservedMeta, PageHeader, StateBox, type Tone } from "../components/ui";
import { bytes, duration, num } from "../lib/format";
import { useInfraEvents, useObserved } from "../lib/hooks";

/*
 * Mirrors packages/contracts/src/infrastructure.ts on feat/infra-monitoring
 * (only the fields shown here). Switch to the shared import once it merges.
 * Every metric is nullable: null = unknown, never 0.
 */
interface ServerSummary {
  id: string;
  displayName: string;
  transport: "bridge" | "ssh";
  reachable: boolean;
  capabilities: { hostMetrics: boolean; docker: boolean; containerLogs: boolean };
  hostname: string | null;
  os: string | null;
  lastSeenAt: string | null;
}
interface FilesystemUsage {
  mountPoint: string;
  totalBytes: number | null;
  usedBytes: number | null;
  usedPercent: number | null;
}
interface HostMetrics {
  sampledAt: string;
  uptimeSeconds: number | null;
  cpu: { logicalCores: number | null; usagePercent: number | null; load1: number | null; load5: number | null; load15: number | null };
  memory: { totalBytes: number | null; availableBytes: number | null; usedPercent: number | null };
  filesystems: FilesystemUsage[];
  oomKillsSinceBoot: number | null;
}
type ContainerState = "created" | "running" | "paused" | "restarting" | "removing" | "exited" | "dead" | "unknown";
type ContainerHealth = "healthy" | "unhealthy" | "starting" | "none" | "unknown";
interface ContainerSummary {
  id: string;
  name: string;
  image: string;
  state: ContainerState;
  health: ContainerHealth;
  statusText: string;
  labels: { composeProject: string | null; composeService: string | null };
}
interface ComposeStack {
  name: string;
  health: "healthy" | "degraded" | "down";
  services: { name: string; containers: { id: string; state: ContainerState; health: ContainerHealth }[] }[];
}

const stateTone = (s: string): Tone =>
  s === "running" || s === "healthy"
    ? "success"
    : s === "exited" || s === "unhealthy" || s === "dead" || s === "down"
      ? "error"
      : s === "restarting" || s === "starting" || s === "paused" || s === "degraded"
        ? "warning"
        : "neutral";

export function Infra() {
  const [servers, reloadServers] = useObserved((s) => api.infra<ServerSummary[]>("servers", s), []);
  const list = servers.state === "ready" ? (servers.data ?? []) : [];
  const [picked, setPicked] = useState<string | null>(null);
  const serverId = picked ?? list[0]?.id ?? null;
  useInfraEvents({ onItem: (i) => i.kind === "infra" && i.type === "infra.server.reachability" && reloadServers() });

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Servers & Docker" subtitle="Two ways to add a server: an SSH login (simplest: work, folders, git and Docker containers), or a host bridge for live read-only metrics. Unknown values are shown as Unknown, never as zero." />
      <SshServersCard />
      <ServersManager onChanged={reloadServers} />
      {servers.state === "loading" && <Loading />}
      {servers.state === "error" && (
        <ErrorState error={servers.error} onRetry={reloadServers} what={servers.error.status === 404 ? "endpoint:Infrastructure monitoring" : "servers"} />
      )}
      {servers.state === "ready" && (
        <>
          <ObservedMeta o={servers.observed} />
          {list.length === 0 ? (
            <Card><StateBox icon="dns" title="No servers yet">Add a server above: each one runs the read-only host bridge.</StateBox></Card>
          ) : (
            <>
              <div role="tablist" aria-label="Servers" className="flex flex-wrap gap-gutter-xs">
                {list.map((s) => (
                  <button key={s.id} role="tab" type="button" aria-selected={s.id === serverId} onClick={() => setPicked(s.id)} className={`flex items-center gap-gutter-xs px-gutter-md py-1.5 rounded-full border font-label text-label-md ${s.id === serverId ? "border-primary bg-surface-container-lowest" : "border-outline-variant hover:bg-surface-container"}`}>
                    {s.displayName}
                    <Badge tone={s.reachable ? "success" : "error"} dot>{s.reachable ? "reachable" : "unreachable"}</Badge>
                  </button>
                ))}
              </div>
              {serverId && <ServerPanel key={serverId} server={list.find((x) => x.id === serverId)!} />}
            </>
          )}
        </>
      )}
    </div>
  );
}

function ServerPanel({ server }: { server: ServerSummary }) {
  const serverId = server.id;
  const id = encodeURIComponent(serverId);
  const [metrics, reloadMetrics] = useObserved((s) => api.infra<HostMetrics>(`servers/${id}/metrics`, s), [serverId]);
  const [containers, reloadContainers] = useObserved((s) => api.infra<ContainerSummary[]>(`containers?serverId=${id}`, s), [serverId]);
  const [stacks, reloadStacks] = useObserved((s) => api.infra<ComposeStack[]>(`stacks?serverId=${id}`, s), [serverId]);

  // Live hints from /api/infra/events; the REST snapshot stays authoritative.
  const live = useInfraEvents({
    onLive: () => { reloadMetrics(); reloadContainers(); reloadStacks(); },
    onItem: (i) => {
      if (i.kind !== "infra") return;
      const sid = (i.data as { serverId?: unknown } | undefined)?.serverId;
      if (sid !== serverId) return;
      if (i.type === "infra.server.metrics") reloadMetrics();
      else if (i.type === "infra.container.changed") { reloadContainers(); reloadStacks(); }
    },
  });

  // Fallback polling while the live stream is down and the page is visible.
  useEffect(() => {
    if (live === "live") return;
    const tick = (fn: () => void, ms: number) => setInterval(() => document.visibilityState === "visible" && fn(), ms);
    const a = tick(reloadMetrics, 10_000);
    const b = tick(reloadContainers, 30_000);
    return () => { clearInterval(a); clearInterval(b); };
  }, [live, reloadMetrics, reloadContainers]);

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
            <p className="font-mono text-mono-sm text-on-surface-variant mt-gutter-xs">
              {server.hostname ?? "hostname unknown"} · {server.os ?? "OS unknown"} · via {server.transport}
            </p>
            {!server.capabilities.hostMetrics ? (
              <p className="font-body text-body-sm text-on-surface-variant mt-gutter-md">Host metrics are not enabled on this bridge.</p>
            ) : (
              <dl className="mt-gutter-md grid grid-cols-2 gap-gutter-sm font-body text-body-sm">
                <Metric label="CPU" value={num(m?.cpu.usagePercent, "%", 0)} hint={m && m.cpu.usagePercent === null ? "needs a second sample" : undefined} />
                <Metric label="Load 1 / 5 / 15" value={m ? `${num(m.cpu.load1, "", 2)} / ${num(m.cpu.load5, "", 2)} / ${num(m.cpu.load15, "", 2)}` : "Unknown"} />
                <Metric label="Memory used" value={m?.memory.usedPercent != null ? `${num(m.memory.usedPercent, "%", 0)} of ${bytes(m.memory.totalBytes)}` : "Unknown"} />
                <Metric label="Uptime" value={m?.uptimeSeconds != null ? duration(m.uptimeSeconds * 1000) : "Unknown"} />
                <Metric label="Cores" value={num(m?.cpu.logicalCores)} />
                <Metric label="OOM kills since boot" value={num(m?.oomKillsSinceBoot)} />
              </dl>
            )}
            {m && m.filesystems.length > 0 && (
              <ul className="mt-gutter-md flex flex-col gap-gutter-xs">
                {m.filesystems.map((f) => (
                  <li key={f.mountPoint} className="flex items-center justify-between gap-gutter-sm font-mono text-mono-sm">
                    <span className="truncate">{f.mountPoint}</span>
                    <span className={`tabular-nums ${f.usedPercent != null && f.usedPercent >= 90 ? "text-error" : "text-on-surface-variant"}`}>
                      {num(f.usedPercent, "%", 0)} of {bytes(f.totalBytes)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Card>
      <Card className="p-gutter-lg lg:col-span-2">
        <h2 className="font-title text-title-md mb-gutter-sm">Containers</h2>
        {!server.capabilities.docker && <p className="font-body text-body-sm text-on-surface-variant">Docker is not enabled on this bridge.</p>}
        {containers.state === "loading" && <Loading />}
        {containers.state === "error" && <ErrorState error={containers.error} onRetry={reloadContainers} what="containers" />}
        {containers.state === "ready" && (
          <>
            <ObservedMeta o={containers.observed} />
            {containers.observed.capability !== "supported" && !containers.data?.length ? null : !containers.data?.length ? (
              <StateBox icon="deployed_code" title="No containers reported" />
            ) : (
              <div className="overflow-x-auto mt-gutter-sm">
                <table className="w-full text-start font-body text-body-sm">
                  <thead className="font-label text-label-sm text-on-surface-variant">
                    <tr><th className="text-start py-1">Name</th><th className="text-start">Image</th><th className="text-start">State</th><th className="text-start">Health</th><th className="text-start">Stack</th></tr>
                  </thead>
                  <tbody>
                    {containers.data.map((c) => (
                      <tr key={c.id} className="border-t border-outline-variant">
                        <td className="py-1.5 font-mono text-mono-sm">{c.name}</td>
                        <td className="font-mono text-mono-sm text-on-surface-variant truncate max-w-48" title={c.image}>{c.image}</td>
                        <td><Badge tone={stateTone(c.state)} dot title={c.statusText}>{c.state}</Badge></td>
                        <td>{c.health === "none" ? <span className="text-on-surface-variant">no check</span> : <Badge tone={stateTone(c.health)}>{c.health}</Badge>}</td>
                        <td className="font-mono text-mono-sm text-on-surface-variant">{c.labels.composeProject ?? "—"}</td>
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
            {stacks.observed.capability !== "supported" && !stacks.data?.length ? null : !stacks.data?.length ? (
              <StateBox icon="stacks" title="No compose stacks reported" />
            ) : (
              <ul className="mt-gutter-sm grid gap-gutter-sm sm:grid-cols-2 lg:grid-cols-3">
                {stacks.data.map((s) => (
                  <li key={s.name} className="rounded bg-surface-container-low p-gutter-md flex flex-col gap-gutter-xs">
                    <div className="flex items-center justify-between gap-gutter-xs">
                      <span className="font-mono text-mono-md truncate">{s.name}</span>
                      <Badge tone={stateTone(s.health)} dot>{s.health}</Badge>
                    </div>
                    <span className="font-label text-label-sm text-on-surface-variant tabular-nums">
                      {s.services.filter((v) => v.containers.some((c) => c.state === "running")).length} of {s.services.length} services running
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

function Metric({ label, value, hint }: { label: string; value: string; hint?: string | undefined }) {
  return (
    <div>
      <dt className="font-label text-label-sm text-on-surface-variant">{label}</dt>
      <dd className={`font-mono text-mono-md tabular-nums ${value.startsWith("Unknown") ? "text-on-surface-variant" : ""}`}>{value}</dd>
      {hint && <dd className="font-label text-label-sm text-on-surface-variant">{hint}</dd>}
    </div>
  );
}
