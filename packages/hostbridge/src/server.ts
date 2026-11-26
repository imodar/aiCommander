import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, chown, readFile, unlink } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { ContainerId, type BridgeCapabilities } from "@aicommander/contracts";
import { DockerClient, DockerError } from "./docker";
import { ProcfsReader } from "./procfs";

export const BRIDGE_VERSION = "0.1.0";

/**
 * Restricted host bridge.
 *
 * Runs next to the Docker engine (on the host, or in its own container with
 * the Docker socket and host /proc mounted). The backend never gets the
 * socket; it calls this bridge, which exposes a fixed set of read-only,
 * structured operations:
 *
 *   GET /v1/capabilities
 *   GET /v1/host/metrics
 *   GET /v1/docker/info
 *   GET /v1/docker/containers
 *   GET /v1/docker/containers/<64-hex id>
 *   GET /v1/docker/containers/<64-hex id>/logs?tail=<1..1000>   (only if logsEnabled)
 *
 * Every request needs `Authorization: Bearer <token>`. Anything else is
 * 401/404/405. There is no endpoint that writes, executes or proxies.
 */
export type BridgeConfig = {
  serverId: string;
  /** `unix:/path/to.sock` or `tcp:127.0.0.1:7801`. */
  listen: string;
  token: string;
  procRoot: string;
  hostRoot: string;
  filesystems: string[];
  /** null disables Docker. */
  dockerSocket: string | null;
  logsEnabled: boolean;
  /** Group that may connect to the unix socket (the backend's group). */
  socketGid?: number;
  maxConcurrent?: number;
};

type Reply = { status: number; body: unknown };
const ok = (data: unknown): Reply => ({ status: 200, body: { ok: true, data } });
const fail = (status: number, code: string, message: string): Reply => ({ status, body: { ok: false, error: { code, message } } });

const MIN_TOKEN_LENGTH = 32;

export function parseListen(listen: string): { socketPath: string } | { host: string; port: number } {
  if (listen.startsWith("unix:")) {
    const p = listen.slice(5);
    if (!p.startsWith("/")) throw new Error("unix socket path must be absolute");
    return { socketPath: p };
  }
  const m = /^tcp:(\[[0-9a-f:]+\]|[0-9.]+|[a-z0-9.-]+):(\d{1,5})$/i.exec(listen);
  if (!m) throw new Error(`invalid listen address: ${listen}`);
  return { host: m[1]!.replace(/^\[|\]$/g, ""), port: Number(m[2]) };
}

export class HostBridge {
  private readonly procfs: ProcfsReader;
  private readonly docker: DockerClient | null;
  private readonly tokenDigest: Buffer;
  private inFlight = 0;
  private readonly maxConcurrent: number;
  private server: http.Server | null = null;
  private lastMetrics: { at: number; value: unknown } | null = null;

  constructor(private readonly cfg: BridgeConfig) {
    if (cfg.token.length < MIN_TOKEN_LENGTH) throw new Error(`bridge token must be at least ${MIN_TOKEN_LENGTH} characters`);
    this.tokenDigest = createHash("sha256").update(cfg.token).digest();
    this.procfs = new ProcfsReader({ serverId: cfg.serverId, procRoot: cfg.procRoot, hostRoot: cfg.hostRoot, filesystems: cfg.filesystems });
    this.docker = cfg.dockerSocket ? new DockerClient({ socketPath: cfg.dockerSocket }) : null;
    this.maxConcurrent = cfg.maxConcurrent ?? 8;
  }

  private authorized(header: string | undefined): boolean {
    if (!header?.startsWith("Bearer ")) return false;
    const digest = createHash("sha256").update(header.slice(7)).digest();
    return timingSafeEqual(digest, this.tokenDigest);
  }

  async capabilities(): Promise<BridgeCapabilities & { hostname: string | null; kernel: string | null; os: string | null; bridgeVersion: string }> {
    const hostMetrics = await this.procfs.available();
    const docker = this.docker ? await this.docker.ping() : false;
    return {
      hostMetrics,
      docker,
      containerLogs: docker && this.cfg.logsEnabled,
      hostname: await this.hostname(),
      kernel: await this.hostFile("sys/kernel/osrelease"),
      os: await this.osName(),
      bridgeVersion: BRIDGE_VERSION,
    };
  }

  private async hostFile(rel: string): Promise<string | null> {
    try {
      const v = (await readFile(`${this.cfg.procRoot}/${rel}`, "utf8")).trim();
      return v ? v.slice(0, 200) : null;
    } catch {
      return null;
    }
  }

  /** The host's name. /proc/sys/kernel/hostname is per UTS namespace, so in a container use the host's /etc/hostname. */
  private async hostname(): Promise<string | null> {
    if (!this.cfg.hostRoot) return this.hostFile("sys/kernel/hostname");
    try {
      const v = (await readFile(`${this.cfg.hostRoot}/etc/hostname`, "utf8")).trim();
      return v ? v.slice(0, 253) : null;
    } catch {
      return null;
    }
  }

  private async osName(): Promise<string | null> {
    try {
      const text = await readFile(`${this.cfg.hostRoot || ""}/etc/os-release`, "utf8");
      const m = /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(text);
      return m ? m[1]!.slice(0, 200) : null;
    } catch {
      return this.cfg.hostRoot ? null : `${os.type()} ${os.release()}`.slice(0, 200);
    }
  }

  private async hostMetrics(): Promise<unknown> {
    // Callers polling faster than 1 s share a sample so the CPU window stays meaningful.
    const now = Date.now();
    if (this.lastMetrics && now - this.lastMetrics.at < 1000) return this.lastMetrics.value;
    const value = await this.procfs.read();
    this.lastMetrics = { at: now, value };
    return value;
  }

  async handle(method: string | undefined, rawUrl: string | undefined, auth: string | undefined): Promise<Reply> {
    if (!this.authorized(auth)) return fail(401, "unauthorized", "missing or invalid bearer token");
    if (method !== "GET") return fail(405, "method_not_allowed", "read-only bridge: GET only");
    const url = new URL(rawUrl ?? "/", "http://bridge");
    const parts = url.pathname.split("/").filter(Boolean);
    const route = parts.join("/");

    try {
      if (route === "v1/capabilities") return ok(await this.capabilities());
      if (route === "v1/host/metrics") {
        if (!(await this.procfs.available())) return fail(503, "unsupported", "procfs not readable");
        return ok(await this.hostMetrics());
      }
      if (parts[0] === "v1" && parts[1] === "docker") {
        if (!this.docker) return fail(503, "unsupported", "docker not configured on this bridge");
        if (parts.length === 3 && parts[2] === "info") return ok(await this.docker.info(this.cfg.serverId));
        if (parts.length === 3 && parts[2] === "containers") return ok(await this.docker.listContainers(this.cfg.serverId));
        if (parts[2] === "containers" && parts.length >= 4) {
          const id = ContainerId.safeParse(parts[3]);
          if (!id.success) return fail(400, "invalid_input", "container id must be the full 64-hex id");
          if (parts.length === 4) return ok(await this.docker.containerDetail(this.cfg.serverId, id.data));
          if (parts.length === 5 && parts[4] === "logs") {
            if (!this.cfg.logsEnabled) return fail(403, "disabled", "container logs are disabled on this bridge");
            const tailRaw = url.searchParams.get("tail") ?? "200";
            if (!/^\d{1,4}$/.test(tailRaw)) return fail(400, "invalid_input", "tail must be 1..1000");
            const tail = Number(tailRaw);
            if (tail < 1 || tail > 1000) return fail(400, "invalid_input", "tail must be 1..1000");
            return ok(await this.docker.logs(this.cfg.serverId, id.data, tail));
          }
        }
      }
      return fail(404, "not_found", "no such route");
    } catch (e) {
      if (e instanceof DockerError) {
        if (e.code === "not_found") return fail(404, "not_found", "container not found");
        if (e.code === "unavailable") return fail(503, "unavailable", e.message);
      }
      // Do not leak internals (paths, stack) to the caller.
      return fail(500, "internal", "bridge error");
    }
  }

  async listen(): Promise<string> {
    const target = parseListen(this.cfg.listen);
    const server = http.createServer(async (req, res) => {
      // Drain and ignore any request body; GET only.
      req.resume();
      if (this.inFlight >= this.maxConcurrent) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
        res.end(JSON.stringify({ ok: false, error: { code: "busy", message: "too many concurrent requests" } }));
        return;
      }
      this.inFlight++;
      try {
        const r = await this.handle(req.method, req.url, req.headers.authorization);
        const body = JSON.stringify(r.body);
        res.writeHead(r.status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(body) });
        res.end(body);
      } finally {
        this.inFlight--;
      }
    });
    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
    server.maxHeadersCount = 32;
    this.server = server;
    // Take a baseline CPU/network sample so the first real request has a window.
    await this.procfs.read().catch(() => undefined);

    if ("socketPath" in target) {
      await unlink(target.socketPath).catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(target.socketPath, () => resolve());
      });
      try {
        // Owner + one group only; the deployment puts the backend in that group.
        // Without CAP_CHOWN (cap_drop: ALL) the process may only chgrp to a group
        // it is a member of, so check that first and fail with a clear message.
        if (this.cfg.socketGid !== undefined) {
          assertInGroup(this.cfg.socketGid);
          await chown(target.socketPath, -1, this.cfg.socketGid);
        }
        await chmod(target.socketPath, 0o660);
      } catch (e) {
        await this.close();
        await unlink(target.socketPath).catch(() => undefined);
        throw e;
      }
      return `unix:${target.socketPath}`;
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(target.port, target.host, () => resolve());
    });
    const addr = server.address();
    return typeof addr === "object" && addr ? `tcp:${addr.address}:${addr.port}` : this.cfg.listen;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

/**
 * The socket group must be one this process belongs to, because the hardened
 * container drops CAP_CHOWN. In Compose: `group_add: ["<gid>"]` on the bridge.
 */
export function assertInGroup(gid: number, groups: number[] = [process.getgid?.() ?? -1, ...(process.getgroups?.() ?? [])]): void {
  if (!groups.includes(gid)) {
    throw new Error(
      `BRIDGE_SOCKET_GID=${gid} is not one of this process's groups (${groups.join(",")}); add it to the bridge (Compose: group_add: ["${gid}"])`,
    );
  }
}
