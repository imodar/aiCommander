import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HostMetrics } from "@aicommander/contracts";
import { ProcfsReader, parseCpuLine, parseNetDev, unescapeMountPath } from "../src/procfs";

async function fakeProc(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "proc-"));
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), body);
  }
  return dir;
}

const stat = (user: number, idle: number, iowait = 0, steal = 0) =>
  `cpu  ${user} 0 0 ${idle} ${iowait} 0 0 ${steal} 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\ncpu1 1 0 0 1 0 0 0 0 0 0\nprocesses 100\n`;

describe("procfs parsing", () => {
  it("parses the aggregate cpu line", () => {
    expect(parseCpuLine(stat(100, 300, 10, 5))).toEqual({ total: 415, idle: 310, iowait: 10, steal: 5 });
    expect(parseCpuLine("garbage")).toBeNull();
  });

  it("parses /proc/net/dev", () => {
    const text = "Inter-|   Receive\n face |bytes\n  eth0: 100 2 3 0 0 0 0 0 200 4 5 0 0 0 0 0\n";
    expect(parseNetDev(text)).toEqual([{ name: "eth0", rx: 100, rxErr: 3, tx: 200, txErr: 5 }]);
  });

  it("unescapes octal mount paths", () => {
    expect(unescapeMountPath("/mnt/my\\040disk")).toBe("/mnt/my disk");
  });
});

describe("ProcfsReader", () => {
  it("returns null CPU usage on the first sample and a real value on the second", async () => {
    const dir = await fakeProc({ stat: stat(100, 900), meminfo: "MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n" });
    let t = 0;
    const r = new ProcfsReader({ serverId: "main", procRoot: dir, hostRoot: "", filesystems: [], now: () => new Date(1_700_000_000_000 + t) });
    const first = await r.read();
    expect(first.cpu.usagePercent).toBeNull();
    expect(first.cpu.logicalCores).toBe(2);
    expect(first.memory.usedPercent).toBe(75);
    expect(first.memory.totalBytes).toBe(1000 * 1024);

    await writeFile(path.join(dir, "stat"), stat(150, 950)); // +50 busy, +50 idle
    t = 10_000;
    const second = await r.read();
    expect(second.cpu.usagePercent).toBe(50);
    expect(second.cpu.sampleWindowSeconds).toBe(10);
  });

  it("reports missing sources as null, never zero", async () => {
    const dir = await fakeProc({ stat: stat(1, 1) });
    const m = await new ProcfsReader({ serverId: "main", procRoot: dir, hostRoot: "", filesystems: ["/definitely/missing"] }).read();
    expect(m.memory.totalBytes).toBeNull();
    expect(m.cpu.load1).toBeNull();
    expect(m.uptimeSeconds).toBeNull();
    expect(m.pressure.cpuSomeAvg10).toBeNull();
    expect(m.oomKillsSinceBoot).toBeNull();
    expect(m.filesystems).toEqual([
      expect.objectContaining({ mountPoint: "/definitely/missing", totalBytes: null, usedPercent: null }),
    ]);
    expect(() => HostMetrics.parse(m)).not.toThrow();
  });

  it("reads PSI, OOM kills and skips virtual interfaces", async () => {
    const dir = await fakeProc({
      stat: stat(1, 1),
      "pressure/memory": "some avg10=1.50 avg60=0 avg300=0 total=1\nfull avg10=0.25 avg60=0 avg300=0 total=1\n",
      vmstat: "nr_free_pages 1\noom_kill 3\n",
      "net/dev": "h\nh\n    lo: 1 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0\nveth12: 1 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0\n  eth0: 9 0 0 0 0 0 0 0 9 0 0 0 0 0 0 0\n",
    });
    const m = await new ProcfsReader({ serverId: "main", procRoot: dir, hostRoot: "", filesystems: [] }).read();
    expect(m.pressure.memorySomeAvg10).toBe(1.5);
    expect(m.pressure.memoryFullAvg10).toBe(0.25);
    expect(m.oomKillsSinceBoot).toBe(3);
    expect(m.network.map((n) => n.name)).toEqual(["eth0"]);
    expect(m.network[0]!.rxBytesPerSecond).toBeNull();
  });

  it.skipIf(process.platform !== "linux")("reads this machine's real /proc", async () => {
    const r = new ProcfsReader({ serverId: "main", procRoot: "/proc", hostRoot: "", filesystems: ["/"] });
    await r.read();
    await new Promise((res) => setTimeout(res, 200));
    const m = await r.read();
    expect(m.cpu.logicalCores).toBeGreaterThan(0);
    expect(m.memory.totalBytes).toBeGreaterThan(0);
    expect(m.filesystems[0]!.totalBytes).toBeGreaterThan(0);
    expect(m.filesystems[0]!.fsType).not.toBe("");
  });
});
