import { EventEmitter } from "node:events";
import {
  SCHEMA_VERSION,
  type ApiError,
  type ComposeStack,
  type ContainerSummary,
  type DockerEngineInfo,
  type HostMetrics,
  type InfraLiveEvent,
  type Observed,
  type ServerSummary,
} from "@aicommander/contracts";
import { BridgeClient, BridgeError, type BridgeEndpoint, type BridgeHello } from "./bridge-client";

/**
 * Polls each configured host bridge, keeps the latest snapshot in memory and
 * emits live events. Read-only: it has no way to change anything on a host.
 *
 * Nothing here invents values. If a poll fails, the previous snapshot is
 * returned with freshness `stale` and the error attached; if nothing has ever
 * been observed, `data` is null and capability is `unknown`.
 */

export type MonitoredServer = {
  id: string;
  displayName: string;
  endpoint: BridgeEndpoint;
  token: string;
};

export type MonitorOptions = {
  servers: MonitoredServer[];
  /** Host + container poll interval. ARCHITECTURE.md default: 10 s. */
  intervalMs?: number;
  now?: () => Date;
  /** For tests: inject a client per server. */
  clientFactory?: (s: MonitoredServer) => Pick<BridgeClient, "hello" | "hostMetrics" | "dockerInfo" | "containers" | "container" | "logs">;
};

type Snap<T> = { value: T; observedAt: Date } | null;

type ServerState = {
  cfg: MonitoredServer;
  client: ReturnType<NonNullable<MonitorOptions["clientFactory"]>>;
  hello: Snap<BridgeHello>;
  reachable: boolean;
  lastError: ApiError | null;
  metrics: Snap<HostMetrics>;
  metricsError: ApiError | null;
  docker: Snap<DockerEngineInfo>;
  containers: Snap<ContainerSummary[]>;
  dockerError: ApiError | null;
};

function toApiError(e: unknown): ApiError {
  if (e instanceof BridgeError) {
    const code = e.code === "disabled" ? "forbidden" : e.code === "internal" ? "internal" : e.code;
    return { code, message: e.message.slice(0, 2000), retryable: e.retryable };
  }
  return { code: "internal", message: "monitoring error", retryable: true };
}

export class InfraMonitor extends EventEmitter<{ event: [InfraLiveEvent] }> {
  private readonly servers = new Map<string, ServerState>();
  private readonly intervalMs: number;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private readonly factory: NonNullable<MonitorOptions["clientFactory"]>;

  constructor(opts: MonitorOptions) {
    super();
    this.intervalMs = opts.intervalMs ?? 10_000;
    this.now = opts.now ?? (() => new Date());
    this.factory = opts.clientFactory ?? ((s: MonitoredServer) => new BridgeClient({ endpoint: s.endpoint, token: s.token }));
    for (const s of opts.servers) this.addServer(s, { poll: false });
  }

  /** Adds a server at runtime (servers managed from the UI). Polls it right away when the monitor runs. */
  addServer(s: MonitoredServer, opts: { poll?: boolean } = {}): void {
    if (this.servers.has(s.id)) throw new Error(`duplicate server id ${s.id}`);
    const st: ServerState = {
      cfg: s,
      client: this.factory(s),
      hello: null,
      reachable: false,
      lastError: null,
      metrics: null,
      metricsError: null,
      docker: null,
      containers: null,
      dockerError: null,
    };
    this.servers.set(s.id, st);
    if (opts.poll !== false && this.timer) void this.pollOne(st);
  }

  /** Removes a server and forgets everything observed about it. */
  removeServer(serverId: string): boolean {
    return this.servers.delete(serverId);
  }

  start(): void {
    if (this.timer) return;
    void this.pollAll();
    this.timer = setInterval(() => void this.pollAll(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  has(serverId: string): boolean {
    return this.servers.has(serverId);
  }

  /** One poll of every server; overlapping calls are skipped. */
  async pollAll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await Promise.all([...this.servers.values()].map((s) => this.pollOne(s)));
    } finally {
      this.polling = false;
    }
  }

  private emitEvent(e: InfraLiveEvent) {
    // A poll that was in flight when its server was removed reports nothing.
    if (!this.servers.has(e.serverId)) return;
    this.emit("event", e);
  }

  private async pollOne(s: ServerState): Promise<void> {
    const at = this.now();
    const wasReachable = s.reachable;
    try {
      const hello = await s.client.hello();
      s.hello = { value: hello, observedAt: at };
      s.reachable = true;
      s.lastError = null;
    } catch (e) {
      s.reachable = false;
      s.lastError = toApiError(e);
      if (wasReachable || s.hello === null) {
        this.emitEvent({ type: "infra.server.reachability", serverId: s.cfg.id, reachable: false, observedAt: at.toISOString(), error: s.lastError.message.slice(0, 500) });
      }
      return;
    }
    if (!wasReachable) {
      this.emitEvent({ type: "infra.server.reachability", serverId: s.cfg.id, reachable: true, observedAt: at.toISOString(), error: null });
    }
    // Always ask, even when the bridge's capability probe says no: the bridge's
    // error code is what distinguishes "not configured" (unsupported) from
    // "configured but currently failing" (unavailable). A failure keeps the
    // last snapshot but marks it stale with the error attached.
    await Promise.all([
      s.client.hostMetrics().then(
        (m) => {
          s.metrics = { value: m, observedAt: this.now() };
          s.metricsError = null;
          this.emitEvent({ type: "infra.server.metrics", serverId: s.cfg.id, observedAt: s.metrics.observedAt.toISOString(), metrics: m });
        },
        (e) => void (s.metricsError = toApiError(e)),
      ),
      Promise.all([s.client.dockerInfo(), s.client.containers()]).then(
        ([info, list]) => {
          const t = this.now();
          const prev = s.containers?.value ?? null;
          s.docker = { value: info, observedAt: t };
          s.containers = { value: list, observedAt: t };
          s.dockerError = null;
          if (prev) this.diffContainers(s.cfg.id, prev, list, t);
        },
        (e) => void (s.dockerError = toApiError(e)),
      ),
    ]);
  }

  private diffContainers(serverId: string, prev: ContainerSummary[], next: ContainerSummary[], at: Date) {
    const before = new Map(prev.map((c) => [c.id, c]));
    const observedAt = at.toISOString();
    for (const c of next) {
      const p = before.get(c.id);
      before.delete(c.id);
      if (!p) this.emitEvent({ type: "infra.container.changed", serverId, observedAt, change: "added", container: c, previous: null });
      else if (p.state !== c.state || p.health !== c.health) {
        this.emitEvent({
          type: "infra.container.changed",
          serverId,
          observedAt,
          change: p.state !== c.state ? "state" : "health",
          container: c,
          previous: { state: p.state, health: p.health },
        });
      }
    }
    for (const c of before.values()) {
      this.emitEvent({ type: "infra.container.changed", serverId, observedAt, change: "removed", container: c, previous: { state: c.state, health: c.health } });
    }
  }

  // ---- Observed builders ---------------------------------------------------

  private freshness(at: Date | null): Observed<unknown>["freshness"] {
    if (!at) return "unknown";
    const age = this.now().getTime() - at.getTime();
    if (age <= this.intervalMs * 2) return "live";
    if (age <= this.intervalMs * 6) return "fresh";
    return "stale";
  }

  private observed<T>(
    s: ServerState,
    snap: Snap<T>,
    capability: Observed<T>["capability"],
    extraErrors: Array<ApiError | null>,
  ): Observed<T> {
    const errors = [s.lastError, ...extraErrors].filter((e): e is ApiError => e !== null);
    return {
      data: snap ? snap.value : null,
      source: `bridge:${s.cfg.id}`,
      observedAt: (snap?.observedAt ?? this.now()).toISOString(),
      // A failing poll makes the last good value stale immediately, whatever its age.
      freshness: snap ? (errors.length > 0 ? "stale" : this.freshness(snap.observedAt)) : "unknown",
      confidence: snap ? "verified" : "unknown",
      capability,
      errors,
    };
  }

  private cap(s: ServerState, flag: "hostMetrics" | "docker" | "containerLogs"): Observed<unknown>["capability"] {
    if (!s.hello) return "unknown";
    if (flag === "containerLogs") {
      if (s.hello.value.containerLogs) return "supported";
      if (s.hello.value.docker) return "disabled";
      return this.cap(s, "docker") === "unsupported" ? "unsupported" : "unknown";
    }
    const err = flag === "hostMetrics" ? s.metricsError : s.dockerError;
    if (err?.code === "unsupported") return "unsupported";
    // Probe says no but the bridge did not say "not configured": we do not know.
    return s.hello.value[flag] ? "supported" : "unknown";
  }

  listServers(): Observed<ServerSummary[]> {
    const list: ServerSummary[] = [...this.servers.values()].map((s) => ({
      schemaVersion: SCHEMA_VERSION,
      id: s.cfg.id,
      displayName: s.cfg.displayName,
      transport: "bridge",
      reachable: s.reachable,
      capabilities: {
        hostMetrics: s.reachable && !!s.hello?.value.hostMetrics,
        docker: s.reachable && !!s.hello?.value.docker,
        containerLogs: s.reachable && !!s.hello?.value.containerLogs,
      },
      hostname: s.hello?.value.hostname ?? null,
      kernel: s.hello?.value.kernel ?? null,
      os: s.hello?.value.os ?? null,
      bridgeVersion: s.hello?.value.bridgeVersion ?? null,
      lastSeenAt: s.hello?.observedAt.toISOString() ?? null,
    }));
    const errors = [...this.servers.values()].map((s) => s.lastError).filter((e): e is ApiError => e !== null);
    return {
      data: list,
      source: "monitor",
      observedAt: this.now().toISOString(),
      freshness: "live",
      confidence: "verified",
      capability: "supported",
      errors: errors.slice(0, 32),
    };
  }

  hostMetrics(serverId: string): Observed<HostMetrics> {
    const s = this.require(serverId);
    return this.observed(s, s.metrics, this.cap(s, "hostMetrics"), [s.metricsError]);
  }

  dockerInfo(serverId: string): Observed<DockerEngineInfo> {
    const s = this.require(serverId);
    return this.observed(s, s.docker, this.cap(s, "docker"), [s.dockerError]);
  }

  containers(serverId: string): Observed<ContainerSummary[]> {
    const s = this.require(serverId);
    return this.observed(s, s.containers, this.cap(s, "docker"), [s.dockerError]);
  }

  stacks(serverId: string): Observed<ComposeStack[]> {
    const s = this.require(serverId);
    const snap = s.containers ? { value: deriveStacks(serverId, s.containers.value), observedAt: s.containers.observedAt } : null;
    return this.observed(s, snap, this.cap(s, "docker"), [s.dockerError]);
  }

  /** Live, uncached passthrough (includes a ~2 s stats sample). */
  async containerDetail(serverId: string, containerId: string) {
    const s = this.require(serverId);
    return this.live(s, this.cap(s, "docker"), () => s.client.container(containerId));
  }

  async containerLogs(serverId: string, containerId: string, tail: number) {
    const s = this.require(serverId);
    return this.live(s, this.cap(s, "containerLogs"), () => s.client.logs(containerId, tail));
  }

  private async live<T>(s: ServerState, capability: Observed<T>["capability"], fn: () => Promise<T>): Promise<Observed<T>> {
    if (capability !== "supported") return this.observed<T>(s, null, capability, []);
    try {
      const value = await fn();
      return { data: value, source: `bridge:${s.cfg.id}`, observedAt: this.now().toISOString(), freshness: "live", confidence: "verified", capability, errors: [] };
    } catch (e) {
      if (e instanceof BridgeError && e.code === "not_found") throw e;
      return this.observed<T>(s, null, capability, [toApiError(e)]);
    }
  }

  private require(serverId: string): ServerState {
    const s = this.servers.get(serverId);
    if (!s) throw new BridgeError("not_found", "unknown server", false);
    return s;
  }
}

export function deriveStacks(serverId: string, containers: ContainerSummary[]): ComposeStack[] {
  const stacks = new Map<string, Map<string, ContainerSummary[]>>();
  for (const c of containers) {
    const p = c.labels.composeProject;
    if (!p) continue;
    const svc = c.labels.composeService ?? "(unknown)";
    const m = stacks.get(p) ?? new Map<string, ContainerSummary[]>();
    m.set(svc, [...(m.get(svc) ?? []), c]);
    stacks.set(p, m);
  }
  return [...stacks.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, services]) => {
      const all = [...services.values()].flat();
      const running = all.filter((c) => c.state === "running");
      const allGood = running.length === all.length && all.every((c) => c.health !== "unhealthy");
      return {
        serverId,
        name,
        services: [...services.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([svc, cs]) => ({ name: svc, containers: cs.map((c) => ({ id: c.id, state: c.state, health: c.health })) })),
        health: running.length === 0 ? "down" : allGood ? "healthy" : "degraded",
      } satisfies ComposeStack;
    });
}
