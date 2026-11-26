import http from "node:http";
import {
  ContainerDetail,
  ContainerId,
  ContainerLogs,
  ContainerSummary,
  DockerEngineInfo,
  SCHEMA_VERSION,
  type ContainerHealth,
  type ContainerLogLine,
  type ContainerState,
  type ContainerStats,
} from "@aicommander/contracts";
import { redactPemBlocks, sanitizeLogText, sanitizeShort } from "./sanitize";

/**
 * Read-only Docker Engine API client.
 *
 * The bridge is the only component that talks to the Docker socket. This
 * client can only issue GET requests to a fixed set of paths built here from
 * validated ids; there is no generic request method, so nothing upstream can
 * reach a mutating endpoint (start/stop/exec/create/...).
 */

export class DockerError extends Error {
  constructor(
    readonly code: "unavailable" | "not_found" | "internal",
    message: string,
  ) {
    super(message);
  }
}

type Json = Record<string, unknown>;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_LOG_BYTES = 2 * 1024 * 1024;

export type DockerClientOptions = { socketPath: string; timeoutMs?: number };

export class DockerClient {
  private readonly timeoutMs: number;
  constructor(private readonly opts: DockerClientOptions) {
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  private get(pathAndQuery: string, maxBytes: number): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { socketPath: this.opts.socketPath, path: pathAndQuery, method: "GET", headers: { host: "docker" }, timeout: this.timeoutMs },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > maxBytes) {
              req.destroy(new DockerError("internal", "docker response too large"));
              return;
            }
            chunks.push(c);
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new DockerError("unavailable", "docker request timed out")));
      req.on("error", (e) =>
        reject(e instanceof DockerError ? e : new DockerError("unavailable", `docker socket unreachable: ${(e as NodeJS.ErrnoException).code ?? e.message}`)),
      );
      req.end();
    });
  }

  private async getJson(p: string): Promise<unknown> {
    const { status, body } = await this.get(p, MAX_JSON_BYTES);
    if (status === 404) throw new DockerError("not_found", "not found");
    if (status !== 200) throw new DockerError("unavailable", `docker returned HTTP ${status}`);
    return JSON.parse(body.toString("utf8"));
  }

  async ping(): Promise<boolean> {
    try {
      const { status } = await this.get("/_ping", 1024);
      return status === 200;
    } catch {
      return false;
    }
  }

  async info(serverId: string): Promise<DockerEngineInfo> {
    const [v, i] = (await Promise.all([this.getJson("/version"), this.getJson("/info")])) as [Json, Json];
    return DockerEngineInfo.parse({
      serverId,
      engineVersion: str(v.Version, 64),
      apiVersion: str(v.ApiVersion, 16),
      containersTotal: num(i.Containers),
      containersRunning: num(i.ContainersRunning),
      containersPaused: num(i.ContainersPaused),
      containersStopped: num(i.ContainersStopped),
      images: num(i.Images),
      storageDriver: str(i.Driver, 64),
      cgroupVersion: str(i.CgroupVersion, 8),
    });
  }

  async listContainers(serverId: string): Promise<ContainerSummary[]> {
    const list = (await this.getJson("/containers/json?all=1")) as Json[];
    if (!Array.isArray(list)) throw new DockerError("internal", "unexpected container list");
    return list.slice(0, 1000).map((c) => mapListItem(serverId, c));
  }

  private async inspect(id: string): Promise<Json> {
    return (await this.getJson(`/containers/${encodeURIComponent(ContainerId.parse(id))}/json`)) as Json;
  }

  async containerDetail(serverId: string, id: string): Promise<ContainerDetail> {
    const c = await this.inspect(id);
    const state = obj(c.State);
    const running = state.Running === true;
    const hc = obj(c.HostConfig);
    let stats: ContainerStats | null = null;
    if (running) {
      try {
        // stream=false waits for two samples (~1-2 s) so precpu_stats is filled.
        const s = (await this.getJson(`/containers/${encodeURIComponent(id)}/stats?stream=false`)) as Json;
        stats = mapStats(s, positive(hc.Memory));
      } catch {
        stats = null;
      }
    }
    const nets = obj(obj(c.NetworkSettings).Networks);
    return ContainerDetail.parse({
      summary: mapInspectSummary(serverId, c),
      startedAt: time(state.StartedAt),
      finishedAt: time(state.FinishedAt),
      exitCode: running ? null : intOrNull(state.ExitCode),
      oomKilled: typeof state.OOMKilled === "boolean" ? state.OOMKilled : null,
      restartCount: num(c.RestartCount),
      restartPolicy: str(obj(hc.RestartPolicy).Name, 32) || null,
      limits: {
        memoryBytes: positive(hc.Memory),
        nanoCpus: positive(hc.NanoCpus),
        pidsLimit: typeof hc.PidsLimit === "number" && hc.PidsLimit > 0 ? Math.trunc(hc.PidsLimit) : null,
      },
      networks: Object.keys(nets).slice(0, 32).map((n) => sanitizeShort(n, 200)),
      mounts: (Array.isArray(c.Mounts) ? (c.Mounts as Json[]) : []).slice(0, 64).map((m) => ({
        type: sanitizeShort(m.Type, 16),
        // Named volumes only; bind-mount host paths are never exposed.
        name: m.Type === "volume" ? sanitizeShort(m.Name, 256) : null,
        destination: sanitizeShort(m.Destination, 512),
        readOnly: m.RW === false,
      })),
      stats,
    });
  }

  async logs(serverId: string, id: string, tail: number): Promise<ContainerLogs> {
    const c = await this.inspect(id);
    const tty = obj(c.Config).Tty === true;
    const n = Math.max(1, Math.min(1000, Math.trunc(tail)));
    const { status, body } = await this.get(
      `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&timestamps=1&tail=${n}`,
      MAX_LOG_BYTES,
    ).catch((e) => {
      if (e instanceof DockerError && e.message.includes("too large")) return { status: 413, body: Buffer.alloc(0) };
      throw e;
    });
    if (status === 413) throw new DockerError("internal", "log output too large");
    if (status === 404) throw new DockerError("not_found", "not found");
    if (status !== 200) throw new DockerError("unavailable", `docker returned HTTP ${status}`);
    const split = (tty ? splitRaw(body) : demux(body)).map((r) => ({ stream: r.stream, ...splitTimestamp(r.text) }));
    // Multi-line private keys are tracked per stream across lines (and frames) before per-line sanitizing.
    const pem = redactPemBlocks(split);
    const raw = pem.lines;
    let redactions = pem.redactions;
    const lines: ContainerLogLine[] = [];
    for (const { stream, ts, text } of raw.slice(-n)) {
      const s = sanitizeLogText(text);
      redactions += s.redactions;
      lines.push({ stream, timestamp: ts, text: s.text });
    }
    return ContainerLogs.parse({ serverId, containerId: id, lines, redactions, truncated: raw.length > n });
  }
}

// ---- mapping helpers ----------------------------------------------------

function obj(v: unknown): Json {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}
function str(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length > 0 ? sanitizeShort(v, max) : null;
}
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}
function intOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}
function positive(v: unknown): number | null {
  return typeof v === "number" && v > 0 ? v : null;
}
/** Docker uses "0001-01-01T00:00:00Z" for "never". Normalize to ms precision UTC. */
function time(v: unknown): string | null {
  if (typeof v !== "string" || v.startsWith("0001-")) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const STATES: ContainerState[] = ["created", "running", "paused", "restarting", "removing", "exited", "dead"];
function mapState(v: unknown): ContainerState {
  return STATES.includes(v as ContainerState) ? (v as ContainerState) : "unknown";
}
function healthFromStatus(status: string): ContainerHealth {
  if (/\(healthy\)/.test(status)) return "healthy";
  if (/\(unhealthy\)/.test(status)) return "unhealthy";
  if (/\(health: starting\)/.test(status)) return "starting";
  return "none";
}
function mapHealth(h: unknown): ContainerHealth {
  const s = obj(h).Status;
  if (s === "healthy" || s === "unhealthy" || s === "starting") return s;
  if (s === undefined) return "none";
  return "unknown";
}

function mapLabels(l: unknown) {
  const labels = obj(l);
  return {
    composeProject: str(labels["com.docker.compose.project"], 200),
    composeService: str(labels["com.docker.compose.service"], 200),
    aicommanderProject: str(labels["aicommander.project"], 200),
  };
}

function mapPorts(ports: unknown) {
  if (!Array.isArray(ports)) return [];
  return (ports as Json[])
    .filter((p) => typeof p.PrivatePort === "number")
    .slice(0, 128)
    .map((p) => ({
      containerPort: p.PrivatePort as number,
      protocol: p.Type === "udp" || p.Type === "sctp" ? (p.Type as "udp" | "sctp") : ("tcp" as const),
      hostIp: str(p.IP, 64),
      hostPort: typeof p.PublicPort === "number" ? p.PublicPort : null,
    }));
}

function mapListItem(serverId: string, c: Json): ContainerSummary {
  const status = sanitizeShort(c.Status, 200);
  const names = Array.isArray(c.Names) ? (c.Names as unknown[]) : [];
  return ContainerSummary.parse({
    schemaVersion: SCHEMA_VERSION,
    serverId,
    id: c.Id,
    name: sanitizeShort(typeof names[0] === "string" ? names[0].replace(/^\//, "") : "", 256),
    image: sanitizeShort(c.Image, 512),
    imageId: str(c.ImageID, 80),
    state: mapState(c.State),
    health: healthFromStatus(status),
    statusText: status,
    createdAt: typeof c.Created === "number" ? new Date(c.Created * 1000).toISOString() : null,
    labels: mapLabels(c.Labels),
    ports: mapPorts(c.Ports),
  });
}

function mapInspectSummary(serverId: string, c: Json): ContainerSummary {
  const state = obj(c.State);
  const cfg = obj(c.Config);
  const ports: Json[] = [];
  for (const [key, binds] of Object.entries(obj(obj(c.NetworkSettings).Ports))) {
    const [port, proto] = key.split("/");
    const list = Array.isArray(binds) ? (binds as Json[]) : [null];
    for (const b of list) {
      ports.push({ PrivatePort: Number(port), Type: proto, IP: b?.HostIp, PublicPort: b?.HostPort ? Number(b.HostPort) : undefined });
    }
  }
  const st = mapState(state.Status);
  return ContainerSummary.parse({
    schemaVersion: SCHEMA_VERSION,
    serverId,
    id: c.Id,
    name: sanitizeShort(typeof c.Name === "string" ? c.Name.replace(/^\//, "") : "", 256),
    image: sanitizeShort(cfg.Image, 512),
    imageId: str(c.Image, 80),
    state: st,
    health: mapHealth(state.Health),
    statusText: st,
    createdAt: time(c.Created),
    labels: mapLabels(cfg.Labels),
    ports: mapPorts(ports),
  });
}

export function mapStats(s: Json, configuredMemoryLimit: number | null): ContainerStats {
  const cpu = obj(s.cpu_stats);
  const pre = obj(s.precpu_stats);
  const cu = num(obj(cpu.cpu_usage).total_usage);
  const pu = num(obj(pre.cpu_usage).total_usage);
  const cs = num(cpu.system_cpu_usage);
  const ps = num(pre.system_cpu_usage);
  let cpuPct: number | null = null;
  // system_cpu_usage is summed over all host CPUs, so delta/systemDelta is
  // already a share of the whole host. Docker CLI multiplies by online_cpus to
  // show per-core percent; we deliberately do not.
  if (cu !== null && pu !== null && cs !== null && ps !== null && cs > ps && cu >= pu) {
    cpuPct = Math.round(Math.min(100, ((cu - pu) / (cs - ps)) * 100) * 100) / 100;
  }
  const mem = obj(s.memory_stats);
  const memStats = obj(mem.stats);
  const usage = num(mem.usage);
  // Match `docker stats`: exclude page cache (cgroup v2 inactive_file, v1 total_inactive_file).
  const inactive = num(memStats.inactive_file) ?? num(memStats.total_inactive_file) ?? 0;
  let rx: number | null = null;
  let tx: number | null = null;
  const nets = obj(s.networks);
  if (Object.keys(nets).length > 0) {
    rx = 0;
    tx = 0;
    for (const n of Object.values(nets)) {
      rx += num(obj(n).rx_bytes) ?? 0;
      tx += num(obj(n).tx_bytes) ?? 0;
    }
  }
  let br: number | null = null;
  let bw: number | null = null;
  const io = obj(s.blkio_stats).io_service_bytes_recursive;
  if (Array.isArray(io)) {
    br = 0;
    bw = 0;
    for (const e of io as Json[]) {
      const op = String(e.op ?? "").toLowerCase();
      if (op === "read") br += num(e.value) ?? 0;
      if (op === "write") bw += num(e.value) ?? 0;
    }
  }
  return {
    sampledAt: time(s.read) ?? new Date().toISOString(),
    cpuPercentOfHost: cpuPct,
    memoryUsageBytes: usage !== null ? Math.max(0, usage - inactive) : null,
    // Without a limit Docker reports host memory as `limit`; that is not a container limit.
    memoryLimitBytes: configuredMemoryLimit,
    networkRxBytes: rx,
    networkTxBytes: tx,
    blockReadBytes: br,
    blockWriteBytes: bw,
    pids: num(obj(s.pids_stats).current),
  };
}

type RawLine = { stream: "stdout" | "stderr"; text: string };

/** Docker multiplexed log stream: [stream, 0, 0, 0, size(4 BE)] + payload. */
export function demux(buf: Buffer): RawLine[] {
  const out: RawLine[] = [];
  const partial: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
  let off = 0;
  while (off + 8 <= buf.length) {
    const kind = buf[off];
    const size = buf.readUInt32BE(off + 4);
    const end = off + 8 + size;
    if (end > buf.length) break;
    const stream = kind === 2 ? "stderr" : "stdout";
    const chunk = partial[stream] + buf.subarray(off + 8, end).toString("utf8");
    const parts = chunk.split("\n");
    partial[stream] = parts.pop() ?? "";
    for (const p of parts) out.push({ stream, text: p });
    off = end;
  }
  for (const s of ["stdout", "stderr"] as const) if (partial[s]) out.push({ stream: s, text: partial[s] });
  return out;
}

function splitRaw(buf: Buffer): RawLine[] {
  const text = buf.toString("utf8");
  const parts = text.split("\n");
  if (parts.at(-1) === "") parts.pop();
  return parts.map((p) => ({ stream: "stdout", text: p }));
}

function splitTimestamp(line: string): { ts: string | null; text: string } {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) (.*)$/s.exec(line);
  if (!m) return { ts: null, text: line };
  return { ts: time(m[1]), text: m[2]! };
}
