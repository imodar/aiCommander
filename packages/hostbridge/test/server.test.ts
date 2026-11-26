import { mkdtemp } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HostBridge, assertInGroup } from "../src/server";
import { demux } from "../src/docker";

const ID = "a".repeat(64);
const TOKEN = "t".repeat(40);

/** Fake Docker engine on a unix socket; records every request it receives. */
function fakeEngine(socketPath: string) {
  const seen: Array<{ method: string; url: string }> = [];
  const inspect = {
    Id: ID,
    Name: "/web",
    Created: "2026-11-26T10:00:00.123456789Z",
    Image: "sha256:" + "b".repeat(64),
    RestartCount: 2,
    State: { Status: "running", Running: true, StartedAt: "2026-11-26T10:00:01Z", FinishedAt: "0001-01-01T00:00:00Z", ExitCode: 0, OOMKilled: false, Health: { Status: "unhealthy" } },
    Config: { Image: "nginx:1", Tty: false, Env: ["DB_PASSWORD=hunter2"], Cmd: ["--secret=xyz"], Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "web", "vault.token": "LEAKME" } },
    HostConfig: { Memory: 0, NanoCpus: 0, PidsLimit: 0, RestartPolicy: { Name: "always" } },
    NetworkSettings: { Networks: { shop_default: {} }, Ports: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "8080" }] } },
    Mounts: [
      { Type: "bind", Source: "/home/owner/secret-dir", Destination: "/data", RW: true },
      { Type: "volume", Name: "pgdata", Source: "/var/lib/docker/volumes/pgdata/_data", Destination: "/var/lib/postgresql", RW: false },
    ],
  };
  const frame = (stream: number, s: string) => {
    const b = Buffer.from(s);
    const h = Buffer.alloc(8);
    h[0] = stream;
    h.writeUInt32BE(b.length, 4);
    return Buffer.concat([h, b]);
  };
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "" });
    const u = req.url ?? "";
    const json = (v: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(v));
    if (u === "/_ping") return res.writeHead(200).end("OK");
    if (u === "/version") return json({ Version: "27.0.0", ApiVersion: "1.47" });
    if (u === "/info") return json({ Containers: 1, ContainersRunning: 1, ContainersPaused: 0, ContainersStopped: 0, Images: 3, Driver: "overlay2", CgroupVersion: "2" });
    if (u === "/containers/json?all=1")
      return json([{ Id: ID, Names: ["/web"], Image: "nginx:1", ImageID: "sha256:x", State: "running", Status: "Up 2 hours (unhealthy)", Created: 1764150000, Labels: inspect.Config.Labels, Ports: [{ PrivatePort: 80, PublicPort: 8080, IP: "127.0.0.1", Type: "tcp" }] }]);
    if (u === `/containers/${ID}/json`) return json(inspect);
    if (u === `/containers/${ID}/stats?stream=false`)
      return json({
        read: "2026-11-26T10:00:05.5Z",
        cpu_stats: { cpu_usage: { total_usage: 2_000 }, system_cpu_usage: 20_000, online_cpus: 4 },
        precpu_stats: { cpu_usage: { total_usage: 1_000 }, system_cpu_usage: 10_000 },
        memory_stats: { usage: 1000, limit: 99999999, stats: { inactive_file: 200 } },
        networks: { eth0: { rx_bytes: 10, tx_bytes: 20 } },
        blkio_stats: { io_service_bytes_recursive: [{ op: "read", value: 5 }, { op: "write", value: 7 }] },
        pids_stats: { current: 3 },
      });
    if (u.startsWith(`/containers/${ID}/logs?`)) {
      res.writeHead(200);
      return res.end(Buffer.concat([frame(1, "2026-11-26T10:00:00.000000001Z hello password=hunter2\n"), frame(2, "2026-11-26T10:00:01Z \x1b[31mboom\x1b[0m\n")]));
    }
    res.writeHead(404).end("{}");
  });
  return { server, seen, listen: () => new Promise<void>((r) => server.listen(socketPath, () => r())) };
}

let dir: string;
let engine: ReturnType<typeof fakeEngine>;
let bridge: HostBridge;
let bridgeNoLogs: HostBridge;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "bridge-"));
  engine = fakeEngine(path.join(dir, "docker.sock"));
  await engine.listen();
  const base = { serverId: "main", token: TOKEN, procRoot: "/proc", hostRoot: "", filesystems: ["/"], dockerSocket: path.join(dir, "docker.sock") };
  bridge = new HostBridge({ ...base, listen: `unix:${path.join(dir, "bridge.sock")}`, logsEnabled: true });
  bridgeNoLogs = new HostBridge({ ...base, listen: `unix:${path.join(dir, "bridge2.sock")}`, logsEnabled: false });
  await bridge.listen();
});
afterAll(async () => {
  await bridge.close();
  engine.server.close();
});

const auth = `Bearer ${TOKEN}`;

describe("bridge authorization and method restrictions", () => {
  it("rejects missing and wrong tokens", async () => {
    expect((await bridge.handle("GET", "/v1/capabilities", undefined)).status).toBe(401);
    expect((await bridge.handle("GET", "/v1/capabilities", `Bearer ${"x".repeat(40)}`)).status).toBe(401);
    expect((await bridge.handle("GET", "/v1/capabilities", TOKEN)).status).toBe(401);
  });

  it("refuses short tokens at construction", () => {
    expect(() => new HostBridge({ serverId: "main", token: "short", listen: "tcp:127.0.0.1:0", procRoot: "/proc", hostRoot: "", filesystems: [], dockerSocket: null, logsEnabled: false })).toThrow();
  });

  for (const m of ["POST", "PUT", "DELETE", "PATCH"]) {
    it(`refuses ${m}`, async () => {
      expect((await bridge.handle(m, `/v1/docker/containers/${ID}`, auth)).status).toBe(405);
    });
  }

  it("has no route to mutating or arbitrary Docker endpoints", async () => {
    const before = engine.seen.length;
    for (const p of [
      `/v1/docker/containers/${ID}/kill`,
      `/v1/docker/containers/${ID}/exec`,
      `/v1/docker/containers/${ID}/../../../containers/${ID}/stop`,
      `/v1/docker/containers/${ID}%2F..%2Fstop`,
      "/v1/docker/images/json",
      "/v1/docker/../../_ping",
      "/v1/docker/containers/abc",
    ]) {
      const r = await bridge.handle("GET", p, auth);
      expect([400, 404]).toContain(r.status);
    }
    // None of those reached the engine.
    expect(engine.seen.slice(before)).toEqual([]);
  });

  it("only ever sends GET to the engine", async () => {
    await bridge.handle("GET", "/v1/docker/containers", auth);
    await bridge.handle("GET", `/v1/docker/containers/${ID}`, auth);
    await bridge.handle("GET", `/v1/docker/containers/${ID}/logs?tail=5`, auth);
    expect(engine.seen.every((r) => r.method === "GET")).toBe(true);
    const allowed = [/^\/_ping$/, /^\/version$/, /^\/info$/, /^\/containers\/json\?all=1$/, /^\/containers\/[a-f0-9]{64}\/(json|stats\?stream=false|logs\?stdout=1&stderr=1&timestamps=1&tail=\d+)$/];
    for (const r of engine.seen) expect(allowed.some((a) => a.test(r.url)), r.url).toBe(true);
  });
});

describe("bridge data", () => {
  it("maps containers without leaking env, command, arbitrary labels or bind paths", async () => {
    const list = await bridge.handle("GET", "/v1/docker/containers", auth);
    const detail = await bridge.handle("GET", `/v1/docker/containers/${ID}`, auth);
    for (const r of [list, detail]) {
      const s = JSON.stringify(r.body);
      expect(r.status).toBe(200);
      for (const leak of ["hunter2", "DB_PASSWORD", "--secret", "LEAKME", "vault.token", "/home/owner"]) expect(s).not.toContain(leak);
    }
    const d = (detail.body as { data: Record<string, any> }).data;
    expect(d.summary.health).toBe("unhealthy");
    expect(d.summary.labels).toEqual({ composeProject: "shop", composeService: "web", aicommanderProject: null });
    expect(d.mounts).toEqual([
      { type: "bind", name: null, destination: "/data", readOnly: false },
      { type: "volume", name: "pgdata", destination: "/var/lib/postgresql", readOnly: true },
    ]);
    expect(d.finishedAt).toBeNull();
    expect(d.exitCode).toBeNull();
    expect(d.limits).toEqual({ memoryBytes: null, nanoCpus: null, pidsLimit: null });
    // 1000/10000 of all host CPU = 10 %, not multiplied by core count.
    expect(d.stats.cpuPercentOfHost).toBe(10);
    expect(d.stats.memoryUsageBytes).toBe(800);
    // No configured limit: the engine's "limit" (host RAM) is not reported as a container limit.
    expect(d.stats.memoryLimitBytes).toBeNull();
    expect(d.stats.blockReadBytes).toBe(5);
  });

  it("sanitizes logs", async () => {
    const r = await bridge.handle("GET", `/v1/docker/containers/${ID}/logs?tail=10`, auth);
    const data = (r.body as { data: any }).data;
    expect(JSON.stringify(data)).not.toContain("hunter2");
    expect(data.lines).toEqual([
      { stream: "stdout", timestamp: "2026-11-26T10:00:00.000Z", text: "hello password=[REDACTED]" },
      { stream: "stderr", timestamp: "2026-11-26T10:00:01.000Z", text: "boom" },
    ]);
    expect(data.redactions).toBe(1);
  });

  it("validates tail and refuses logs when disabled", async () => {
    expect((await bridge.handle("GET", `/v1/docker/containers/${ID}/logs?tail=0`, auth)).status).toBe(400);
    expect((await bridge.handle("GET", `/v1/docker/containers/${ID}/logs?tail=1001`, auth)).status).toBe(400);
    expect((await bridge.handle("GET", `/v1/docker/containers/${ID}/logs?tail=1;rm`, auth)).status).toBe(400);
    const off = await bridgeNoLogs.handle("GET", `/v1/docker/containers/${ID}/logs?tail=10`, auth);
    expect(off.status).toBe(403);
    expect((await bridgeNoLogs.capabilities()).containerLogs).toBe(false);
  });

  it("returns 404 for an unknown container and 503 when Docker is unreachable", async () => {
    expect((await bridge.handle("GET", `/v1/docker/containers/${"c".repeat(64)}`, auth)).status).toBe(404);
    const dead = new HostBridge({ serverId: "main", token: TOKEN, listen: "tcp:127.0.0.1:0", procRoot: "/proc", hostRoot: "", filesystems: [], dockerSocket: path.join(dir, "nope.sock"), logsEnabled: false });
    expect((await dead.handle("GET", "/v1/docker/containers", auth)).status).toBe(503);
    expect((await dead.capabilities()).docker).toBe(false);
  });

  it("serves over the real socket with auth", async () => {
    const get = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        http.get({ socketPath: path.join(dir, "bridge.sock"), path: "/v1/docker/info", headers }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on("error", reject);
      });
    expect(await get({})).toBe(401);
    expect(await get({ authorization: auth })).toBe(200);
  });
});

describe("socket group check (hardened container has no CAP_CHOWN)", () => {
  it("accepts a group the process is in and rejects one it is not", () => {
    expect(() => assertInGroup(1000, [0, 1000])).not.toThrow();
    expect(() => assertInGroup(1000, [0, 1, 2])).toThrow(/group_add/);
  });

  it("fails startup cleanly, without leaving a socket, when the group is not held", async () => {
    const sock = path.join(dir, "gid.sock");
    const b = new HostBridge({ serverId: "main", token: TOKEN, listen: `unix:${sock}`, procRoot: "/proc", hostRoot: "", filesystems: [], dockerSocket: null, logsEnabled: false, socketGid: 2_000_000_000 });
    await expect(b.listen()).rejects.toThrow(/not one of this process's groups/);
    const { existsSync } = await import("node:fs");
    expect(existsSync(sock)).toBe(false);
  });
});

describe("demux", () => {
  it("reassembles lines split across frames", () => {
    const f = (s: string) => {
      const b = Buffer.from(s);
      const h = Buffer.alloc(8);
      h[0] = 1;
      h.writeUInt32BE(b.length, 4);
      return Buffer.concat([h, b]);
    };
    expect(demux(Buffer.concat([f("ab"), f("c\nd"), f("e\n")]))).toEqual([
      { stream: "stdout", text: "abc" },
      { stream: "stdout", text: "de" },
    ]);
  });
});
