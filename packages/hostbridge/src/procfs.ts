import { readdir, readFile, statfs } from "node:fs/promises";
import path from "node:path";
import { HostMetrics, SCHEMA_VERSION, type FilesystemUsage, type NetworkInterfaceCounters } from "@aicommander/contracts";

/**
 * Host metrics from Linux procfs. Read-only. Every value that cannot be read
 * is `null`; nothing is estimated or defaulted.
 *
 * `procRoot` is the host's /proc (e.g. `/host/proc` when the bridge runs in a
 * container with the host's /proc mounted read-only). `hostRoot` prefixes the
 * configured mount points for statfs (e.g. `/host` with the host's / mounted
 * read-only), and is "" when the bridge runs directly on the host.
 */
export type ProcfsOptions = {
  serverId: string;
  procRoot: string;
  hostRoot: string;
  /** Mount points to report, as seen on the host, e.g. ["/", "/var/lib/docker"]. */
  filesystems: string[];
  now?: () => Date;
};

type CpuSample = { at: number; total: number; idle: number; iowait: number; steal: number };
type NetSample = { at: number; rx: number; tx: number };

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

const finite = (n: number): number | null => (Number.isFinite(n) ? n : null);
const pct = (n: number): number => Math.min(100, Math.max(0, n));
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export function parseCpuLine(stat: string): Omit<CpuSample, "at"> | null {
  const line = stat.split("\n").find((l) => l.startsWith("cpu "));
  if (!line) return null;
  const f = line.trim().split(/\s+/).slice(1).map(Number);
  if (f.length < 4 || f.some((x) => !Number.isFinite(x))) return null;
  // user nice system idle iowait irq softirq steal guest guest_nice
  // guest/guest_nice are already included in user/nice.
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = f;
  return { total: user + nice + system + idle + iowait + irq + softirq + steal, idle: idle + iowait, iowait, steal };
}

export function parseMeminfo(text: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const line of text.split("\n")) {
    const r = /^(\w+(?:\(\w+\))?):\s+(\d+)(?:\s+kB)?$/.exec(line.trim());
    if (r) m.set(r[1]!, Number(r[2]) * (line.includes("kB") ? 1024 : 1));
  }
  return m;
}

export function parsePressure(text: string | null): { some: number | null; full: number | null } {
  if (!text) return { some: null, full: null };
  const get = (kind: string) => {
    const r = new RegExp(`^${kind} .*avg10=([0-9.]+)`, "m").exec(text);
    return r ? pct(Number(r[1])) : null;
  };
  return { some: get("some"), full: get("full") };
}

export function parseNetDev(text: string): Array<{ name: string; rx: number; tx: number; rxErr: number; txErr: number }> {
  const out = [];
  for (const line of text.split("\n").slice(2)) {
    const r = /^\s*([^:\s]+):\s*(.*)$/.exec(line);
    if (!r) continue;
    const f = r[2]!.trim().split(/\s+/).map(Number);
    if (f.length < 16 || f.some((x) => !Number.isFinite(x))) continue;
    out.push({ name: r[1]!, rx: f[0]!, rxErr: f[2]!, tx: f[8]!, txErr: f[10]! });
  }
  return out;
}

/** Virtual interfaces that would double count traffic or are noise. */
const SKIP_IFACE = /^(lo|veth|br-|docker\d|virbr|cni|flannel|cali|vxlan|tun|tap)/;

export function unescapeMountPath(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8)));
}

export class ProcfsReader {
  private prevCpu: CpuSample | null = null;
  private prevNet = new Map<string, NetSample>();
  private readonly now: () => Date;

  constructor(private readonly opts: ProcfsOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  private p(...parts: string[]) {
    return path.join(this.opts.procRoot, ...parts);
  }

  /** Whether this looks like a readable Linux procfs at all. */
  async available(): Promise<boolean> {
    return (await readText(this.p("stat"))) !== null;
  }

  async read(): Promise<HostMetrics> {
    const at = this.now();
    const atMs = at.getTime();
    const [stat, meminfo, loadavg, uptime, vmstat, psiCpu, psiMem, psiIo, netdev, mounts] = await Promise.all([
      readText(this.p("stat")),
      readText(this.p("meminfo")),
      readText(this.p("loadavg")),
      readText(this.p("uptime")),
      readText(this.p("vmstat")),
      readText(this.p("pressure", "cpu")),
      readText(this.p("pressure", "memory")),
      readText(this.p("pressure", "io")),
      // PID 1's view = the host network namespace, even when the bridge itself
      // runs with no network (net/dev is per-namespace).
      readText(this.p("1", "net", "dev")).then((t) => t ?? readText(this.p("net", "dev"))),
      readText(this.p("1", "mounts")),
    ]);

    // CPU: usage needs two samples; the first call returns null usage.
    let usagePercent: number | null = null;
    let iowaitPercent: number | null = null;
    let stealPercent: number | null = null;
    let window: number | null = null;
    const cpu = stat ? parseCpuLine(stat) : null;
    if (cpu) {
      const prev = this.prevCpu;
      if (prev && cpu.total > prev.total) {
        const dt = cpu.total - prev.total;
        usagePercent = round(pct((1 - (cpu.idle - prev.idle) / dt) * 100));
        iowaitPercent = round(pct(((cpu.iowait - prev.iowait) / dt) * 100));
        stealPercent = round(pct(((cpu.steal - prev.steal) / dt) * 100));
        window = round((atMs - prev.at) / 1000, 3);
      }
      this.prevCpu = { at: atMs, ...cpu };
    }
    const cores = stat ? stat.split("\n").filter((l) => /^cpu\d+ /.test(l)).length : 0;

    const mem = meminfo ? parseMeminfo(meminfo) : new Map<string, number>();
    const memTotal = mem.get("MemTotal") ?? null;
    const memAvail = mem.get("MemAvailable") ?? null;
    const swapTotal = mem.get("SwapTotal") ?? null;
    const swapFree = mem.get("SwapFree") ?? null;

    const la = loadavg?.trim().split(/\s+/) ?? [];
    const up = uptime ? finite(Number(uptime.trim().split(/\s+/)[0])) : null;
    const oom = vmstat ? /^oom_kill (\d+)$/m.exec(vmstat) : null;

    const pc = parsePressure(psiCpu);
    const pm = parsePressure(psiMem);
    const pi = parsePressure(psiIo);

    return HostMetrics.parse({
      schemaVersion: SCHEMA_VERSION,
      serverId: this.opts.serverId,
      sampledAt: at.toISOString(),
      uptimeSeconds: up,
      cpu: {
        logicalCores: cores > 0 ? cores : null,
        usagePercent,
        iowaitPercent,
        stealPercent,
        sampleWindowSeconds: window,
        load1: la[0] !== undefined ? finite(Number(la[0])) : null,
        load5: la[1] !== undefined ? finite(Number(la[1])) : null,
        load15: la[2] !== undefined ? finite(Number(la[2])) : null,
      },
      memory: {
        totalBytes: memTotal,
        availableBytes: memAvail,
        usedPercent: memTotal && memAvail !== null ? round(pct((1 - memAvail / memTotal) * 100)) : null,
        swapTotalBytes: swapTotal,
        swapUsedBytes: swapTotal !== null && swapFree !== null ? Math.max(0, swapTotal - swapFree) : null,
      },
      pressure: {
        cpuSomeAvg10: pc.some,
        memorySomeAvg10: pm.some,
        memoryFullAvg10: pm.full,
        ioSomeAvg10: pi.some,
        ioFullAvg10: pi.full,
      },
      oomKillsSinceBoot: oom ? Number(oom[1]) : null,
      processCount: await this.countProcesses(),
      filesystems: await this.readFilesystems(mounts),
      network: this.network(netdev, atMs),
    });
  }

  private async countProcesses(): Promise<number | null> {
    try {
      const entries = await readdir(this.opts.procRoot);
      const n = entries.filter((e) => /^\d+$/.test(e)).length;
      return n > 0 ? n : null;
    } catch {
      return null;
    }
  }

  private network(netdev: string | null, atMs: number): NetworkInterfaceCounters[] {
    if (!netdev) return [];
    const out: NetworkInterfaceCounters[] = [];
    for (const i of parseNetDev(netdev)) {
      if (SKIP_IFACE.test(i.name)) continue;
      const prev = this.prevNet.get(i.name);
      const dt = prev ? (atMs - prev.at) / 1000 : 0;
      // Counter reset/wrap -> unknown rate rather than a negative or huge value.
      const rate = (cur: number, old: number | undefined) =>
        prev && dt > 0 && old !== undefined && cur >= old ? round((cur - old) / dt) : null;
      out.push({
        name: i.name.slice(0, 64),
        rxBytes: i.rx,
        txBytes: i.tx,
        rxBytesPerSecond: rate(i.rx, prev?.rx),
        txBytesPerSecond: rate(i.tx, prev?.tx),
        rxErrors: i.rxErr,
        txErrors: i.txErr,
      });
      this.prevNet.set(i.name, { at: atMs, rx: i.rx, tx: i.tx });
      if (out.length >= 64) break;
    }
    return out;
  }

  private async readFilesystems(mounts: string | null): Promise<FilesystemUsage[]> {
    const types = new Map<string, string>();
    if (mounts) {
      for (const line of mounts.split("\n")) {
        const f = line.split(" ");
        if (f.length >= 3) types.set(unescapeMountPath(f[1]!), f[2]!);
      }
    }
    // fsType of the mount that actually contains the path (longest mount prefix).
    const fsTypeOf = (p: string): string => {
      let best = "";
      for (const m of types.keys()) {
        if ((p === m || p.startsWith(m.endsWith("/") ? m : `${m}/`)) && m.length > best.length) best = m;
      }
      return best ? types.get(best)! : "unknown";
    };
    const out: FilesystemUsage[] = [];
    for (const mp of this.opts.filesystems.slice(0, 64)) {
      const target = path.join(this.opts.hostRoot || "/", mp);
      try {
        const s = await statfs(target);
        const total = s.blocks * s.bsize;
        const free = s.bfree * s.bsize;
        const avail = s.bavail * s.bsize;
        const used = total - free;
        // df semantics: used / (used + available), excluding root-reserved blocks.
        const denom = used + avail;
        out.push({
          mountPoint: mp,
          fsType: fsTypeOf(mp),
          totalBytes: total,
          usedBytes: used,
          availableBytes: avail,
          usedPercent: denom > 0 ? round(pct((used / denom) * 100)) : null,
          inodesTotal: s.files > 0 ? s.files : null,
          inodesUsedPercent: s.files > 0 ? round(pct(((s.files - s.ffree) / s.files) * 100)) : null,
        });
      } catch {
        out.push({
          mountPoint: mp,
          fsType: fsTypeOf(mp),
          totalBytes: null,
          usedBytes: null,
          availableBytes: null,
          usedPercent: null,
          inodesTotal: null,
          inodesUsedPercent: null,
        });
      }
    }
    return out;
  }
}
