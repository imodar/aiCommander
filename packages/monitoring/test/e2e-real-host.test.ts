import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { HostBridge } from "@aicommander/hostbridge";
import { BridgeClient, InfraMonitor } from "../src";

/**
 * End to end against the machine running the tests: real /proc, and the real
 * Docker engine when /var/run/docker.sock exists. Skipped where not Linux.
 * No values are asserted beyond "observed and well formed", because they are
 * real.
 */
const DOCKER = "/var/run/docker.sock";
const linux = process.platform === "linux";
const TOKEN = "e2e-token-".padEnd(48, "x");

describe.skipIf(!linux)("bridge -> monitor against this host", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "e2e-"));
  const sock = path.join(dir, "bridge.sock");
  const hasDocker = existsSync(DOCKER);
  const bridge = new HostBridge({
    serverId: "local",
    listen: `unix:${sock}`,
    token: TOKEN,
    procRoot: "/proc",
    hostRoot: "",
    filesystems: ["/"],
    dockerSocket: hasDocker ? DOCKER : null,
    logsEnabled: false,
  });
  await bridge.listen();
  afterAll(() => bridge.close());

  it("refuses a client with the wrong token", async () => {
    const bad = new BridgeClient({ endpoint: { socketPath: sock }, token: "wrong".padEnd(40, "!") });
    await expect(bad.hello()).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("polls real host metrics", async () => {
    const monitor = new InfraMonitor({ servers: [{ id: "local", displayName: "Local", endpoint: { socketPath: sock }, token: TOKEN }], intervalMs: 10_000 });
    await monitor.pollAll();
    await new Promise((r) => setTimeout(r, 1100));
    await monitor.pollAll();
    const m = monitor.hostMetrics("local");
    expect(m).toMatchObject({ capability: "supported", confidence: "verified", freshness: "live", errors: [] });
    expect(m.data!.cpu.logicalCores).toBeGreaterThan(0);
    expect(m.data!.cpu.usagePercent).not.toBeNull();
    expect(m.data!.memory.totalBytes).toBeGreaterThan(0);

    const containers = monitor.containers("local");
    if (!hasDocker) {
      expect(containers.capability).toBe("unsupported");
      expect(containers.data).toBeNull();
      return;
    }
    // Docker socket exists but the daemon may not be running: either way the
    // answer must be honest.
    if (containers.capability === "supported") {
      expect(Array.isArray(containers.data)).toBe(true);
      const running = containers.data!.find((c) => c.state === "running");
      if (running) {
        const d = await monitor.containerDetail("local", running.id);
        expect(d.data!.summary.id).toBe(running.id);
        expect(d.data!.stats).not.toBeNull();
      }
    } else {
      expect(containers.data).toBeNull();
    }
    expect((await monitor.containerLogs("local", "f".repeat(64), 5)).capability).not.toBe("supported");
  }, 30_000);
});
