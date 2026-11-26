import { describe, expect, it } from "vitest";
import { HostMetrics, InfraLiveEvent, Observed, ServerSummary, type ContainerSummary } from "@aicommander/contracts";
import { BridgeError, InfraMonitor, deriveStacks, handleInfraRequest, type MonitoredServer } from "../src";

const ID1 = "1".repeat(64);
const ID2 = "2".repeat(64);

const container = (id: string, over: Partial<ContainerSummary> = {}): ContainerSummary => ({
  schemaVersion: 1,
  serverId: "main",
  id,
  name: `c-${id.slice(0, 4)}`,
  image: "nginx:1",
  imageId: null,
  state: "running",
  health: "none",
  statusText: "Up",
  createdAt: null,
  labels: { composeProject: "shop", composeService: "web", aicommanderProject: null },
  ports: [],
  ...over,
});

const metrics = (): HostMetrics =>
  HostMetrics.parse({
    schemaVersion: 1,
    serverId: "main",
    sampledAt: "2026-11-26T10:00:00.000Z",
    uptimeSeconds: 10,
    cpu: { logicalCores: 4, usagePercent: 12.5, iowaitPercent: 0, stealPercent: 0, sampleWindowSeconds: 10, load1: 0.1, load5: 0.1, load15: 0.1 },
    memory: { totalBytes: 100, availableBytes: 50, usedPercent: 50, swapTotalBytes: 0, swapUsedBytes: 0 },
    pressure: { cpuSomeAvg10: null, memorySomeAvg10: null, memoryFullAvg10: null, ioSomeAvg10: null, ioFullAvg10: null },
    oomKillsSinceBoot: 0,
    processCount: 10,
    filesystems: [],
    network: [],
  });

function setup(opts: { logs?: boolean } = {}) {
  const state = { up: true, docker: "up" as "up" | "down" | "absent", containers: [container(ID1)] as ContainerSummary[] };
  const dockerGate = () => {
    if (state.docker === "down") throw new BridgeError("unavailable", "docker socket unreachable: ECONNREFUSED", true);
    if (state.docker === "absent") throw new BridgeError("unsupported", "docker not configured on this bridge", false);
  };
  let now = new Date("2026-11-26T10:00:00.000Z");
  const client = {
    async hello() {
      if (!state.up) throw new BridgeError("unavailable", "bridge unreachable (ECONNREFUSED)", true);
      const docker = state.docker === "up";
      return { hostMetrics: true, docker, containerLogs: docker && !!opts.logs, hostname: "h", kernel: "6.1", os: "Linux", bridgeVersion: "0.1.0" };
    },
    async hostMetrics() {
      return metrics();
    },
    async dockerInfo() {
      dockerGate();
      return { serverId: "main", engineVersion: "27", apiVersion: "1.47", containersTotal: 1, containersRunning: 1, containersPaused: 0, containersStopped: 0, images: 1, storageDriver: "overlay2", cgroupVersion: "2" };
    },
    async containers() {
      dockerGate();
      return state.containers;
    },
    async container(id: string): Promise<never> {
      throw new BridgeError(id === ID2 ? "not_found" : "unavailable", "x", id !== ID2);
    },
    async logs(): Promise<never> {
      throw new Error("not called");
    },
  };
  const server: MonitoredServer = { id: "main", displayName: "Main", endpoint: { socketPath: "/x" }, token: "t" };
  const monitor = new InfraMonitor({ servers: [server], intervalMs: 10_000, now: () => now, clientFactory: () => client as never });
  const events: InfraLiveEvent[] = [];
  monitor.on("event", (e) => events.push(InfraLiveEvent.parse(e)));
  return { monitor, state, events, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
}

describe("InfraMonitor", () => {
  it("reports unknown, never a fake value, before the first poll", () => {
    const { monitor } = setup();
    const m = monitor.hostMetrics("main");
    expect(m).toMatchObject({ data: null, freshness: "unknown", confidence: "unknown", capability: "unknown" });
    expect(() => Observed(HostMetrics).parse(m)).not.toThrow();
    expect(monitor.listServers().data![0]).toMatchObject({ reachable: false, lastSeenAt: null, capabilities: { hostMetrics: false, docker: false } });
  });

  it("serves verified live data after a poll, then ages to fresh and stale", async () => {
    const { monitor, advance } = setup();
    await monitor.pollAll();
    expect(monitor.hostMetrics("main")).toMatchObject({ freshness: "live", confidence: "verified", capability: "supported", source: "bridge:main", errors: [] });
    expect(monitor.hostMetrics("main").data!.cpu.usagePercent).toBe(12.5);
    advance(30_000);
    expect(monitor.hostMetrics("main").freshness).toBe("fresh");
    advance(60_000);
    expect(monitor.hostMetrics("main").freshness).toBe("stale");
    expect(() => Observed(ServerSummary.array()).parse(monitor.listServers())).not.toThrow();
  });

  it("keeps the last data as stale with an error when the bridge goes away, and emits reachability", async () => {
    const { monitor, state, events } = setup();
    await monitor.pollAll();
    state.up = false;
    await monitor.pollAll();
    const m = monitor.hostMetrics("main");
    expect(m.data).not.toBeNull();
    expect(m.freshness).toBe("stale");
    expect(m.errors[0]).toMatchObject({ code: "unavailable", retryable: true });
    expect(monitor.listServers().data![0]!.reachable).toBe(false);
    const reach = events.flatMap((e) => (e.type === "infra.server.reachability" ? [e.reachable] : []));
    expect(reach).toEqual([true, false]);
    state.up = true;
    await monitor.pollAll();
    expect(monitor.hostMetrics("main").freshness).toBe("live");
  });

  it("emits container added/removed/state/health changes", async () => {
    const { monitor, state, events } = setup();
    await monitor.pollAll();
    state.containers = [container(ID1, { health: "unhealthy" }), container(ID2)];
    await monitor.pollAll();
    state.containers = [container(ID1, { state: "exited", health: "unhealthy" })];
    await monitor.pollAll();
    const changes = events.flatMap((e) => (e.type === "infra.container.changed" ? [[e.change, e.container.id.slice(0, 1)]] : []));
    expect(changes).toEqual([
      ["health", "1"],
      ["added", "2"],
      ["state", "1"],
      ["removed", "2"],
    ]);
  });

  it("marks cached containers stale with an error when Docker becomes unreachable", async () => {
    const { monitor, state } = setup();
    await monitor.pollAll();
    expect(monitor.containers("main")).toMatchObject({ freshness: "live", capability: "supported" });
    state.docker = "down";
    await monitor.pollAll();
    const c = monitor.containers("main");
    expect(c.data).toHaveLength(1);
    expect(c.freshness).toBe("stale");
    expect(c.capability).toBe("unknown");
    expect(c.errors).toEqual([expect.objectContaining({ code: "unavailable", retryable: true })]);
    expect(monitor.stacks("main").freshness).toBe("stale");
    expect(monitor.dockerInfo("main").freshness).toBe("stale");
    // Host metrics are unaffected.
    expect(monitor.hostMetrics("main")).toMatchObject({ freshness: "live", errors: [] });
    state.docker = "up";
    await monitor.pollAll();
    expect(monitor.containers("main")).toMatchObject({ freshness: "live", capability: "supported", errors: [] });
  });

  it("reports unsupported only when the bridge says Docker is not configured", async () => {
    const { monitor, state } = setup();
    state.docker = "absent";
    await monitor.pollAll();
    expect(monitor.containers("main")).toMatchObject({ data: null, capability: "unsupported" });
    expect(monitor.containers("main").errors[0]!.code).toBe("unsupported");
  });

  it("reports logs as disabled rather than failing when the bridge has them off", async () => {
    const { monitor } = setup({ logs: false });
    await monitor.pollAll();
    expect(await monitor.containerLogs("main", ID1, 10)).toMatchObject({ data: null, capability: "disabled" });
  });
});

describe("deriveStacks", () => {
  it("groups by compose labels and grades health", () => {
    const s = deriveStacks("main", [
      container(ID1),
      container(ID2, { labels: { composeProject: "shop", composeService: "db", aicommanderProject: null }, health: "unhealthy" }),
      container("3".repeat(64), { labels: { composeProject: "old", composeService: "x", aicommanderProject: null }, state: "exited" }),
      container("4".repeat(64), { labels: { composeProject: null, composeService: null, aicommanderProject: null } }),
    ]);
    expect(s.map((x) => [x.name, x.health, x.services.map((v) => v.name)])).toEqual([
      ["old", "down", ["x"]],
      ["shop", "degraded", ["db", "web"]],
    ]);
  });
});

describe("handleInfraRequest", () => {
  const req = (m: InfraMonitor, method: string, p: string) => handleInfraRequest(m, method, new URL(p, "http://x"));

  it("ignores other paths and refuses writes", async () => {
    const { monitor } = setup();
    expect(await req(monitor, "GET", "/api/projects")).toBeNull();
    expect((await req(monitor, "POST", "/api/infra/servers"))!.status).toBe(405);
    expect((await req(monitor, "DELETE", `/api/infra/servers/main/containers/${ID1}`))!.status).toBe(405);
  });

  it("validates ids and unknown servers", async () => {
    const { monitor } = setup();
    expect((await req(monitor, "GET", "/api/infra/servers/Main/metrics"))!.status).toBe(400);
    expect((await req(monitor, "GET", "/api/infra/servers/other/metrics"))!.status).toBe(404);
    expect((await req(monitor, "GET", "/api/infra/servers/main/containers/abc"))!.status).toBe(400);
    expect((await req(monitor, "GET", `/api/infra/servers/main/containers/${ID1}/logs?tail=0`))!.status).toBe(400);
  });

  it("serves Observed bodies and maps unknown containers to 404", async () => {
    const { monitor } = setup();
    await monitor.pollAll();
    const r = await req(monitor, "GET", "/api/infra/containers");
    expect(r!.status).toBe(200);
    expect((r!.body as Observed<ContainerSummary[]>).data![0]!.id).toBe(ID1);
    expect(((await req(monitor, "GET", "/api/infra/stacks?serverId=main"))!.body as Observed<{ name: string }[]>).data![0]!.name).toBe("shop");
    const d = await req(monitor, "GET", `/api/infra/servers/main/containers/${ID1}`);
    expect(d!.status).toBe(200);
    expect(d!.body).toMatchObject({ data: null, errors: [{ code: "unavailable" }] });
    expect((await req(monitor, "GET", `/api/infra/servers/main/containers/${ID2}`))!.status).toBe(404);
  });
});
