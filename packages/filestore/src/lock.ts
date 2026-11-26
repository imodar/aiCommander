import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { open, readdir, readFile, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CrashHook } from "./crash";
import { StoreError } from "./errors";
import { fsyncDir } from "./fsutil";

export interface LockInfo {
  pid: number;
  hostname: string;
  token: string;
  startedAt: string;
  generation: number;
  /** Linux: start time of the holder process (/proc/<pid>/stat field 22). Disambiguates pid reuse. */
  procStart?: string;
}

const NAME = /^writer\.(\d{12})\.lock$/;
const fileName = (gen: number) => `writer.${String(gen).padStart(12, "0")}.lock`;
/** A lock file that is still empty this long after creation belongs to a writer that died while creating it. */
const EMPTY_LOCK_GRACE_MS = 10_000;

/** Process start time in clock ticks since boot, or null if unknown / not Linux / no such process. */
export function procStartTime(pid: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm (field 2) may contain spaces and parens; fields after the last ")" are fixed.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest[19] ?? null; // field 22 overall
  } catch {
    return null;
  }
}

/**
 * Is the process that wrote this lock still running? Matching the start time
 * as well as the pid matters in containers: a recreated container often runs
 * the app as the same pid (e.g. 1) as the crashed one.
 */
function holderAlive(info: LockInfo): boolean {
  if (!pidAlive(info.pid)) return false;
  if (info.procStart === undefined) return true; // cannot tell: assume alive (safe side)
  const now = procStartTime(info.pid);
  return now === null ? true : now === info.procStart;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

async function generations(dir: string): Promise<number[]> {
  const names = await readdir(dir);
  return names
    .map((n) => NAME.exec(n)?.[1])
    .filter((g): g is string => g !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

type Holder = { state: "live" | "stale" | "foreign" | "creating"; info: LockInfo | null };

async function inspect(file: string, breakLockToken: string | undefined): Promise<Holder | null> {
  let raw: string;
  let mtimeMs: number;
  try {
    [raw, { mtimeMs }] = await Promise.all([readFile(file, "utf8"), stat(file)]);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  let info: LockInfo | null = null;
  try {
    const v = JSON.parse(raw) as LockInfo;
    if (typeof v.pid === "number" && typeof v.token === "string" && typeof v.hostname === "string") info = v;
  } catch {
    /* empty or torn */
  }
  if (info && breakLockToken !== undefined && info.token === breakLockToken) return { state: "stale", info };
  if (!info) return { state: Date.now() - mtimeMs > EMPTY_LOCK_GRACE_MS ? "stale" : "creating", info };
  if (info.hostname !== os.hostname()) return { state: "foreign", info };
  return { state: holderAlive(info) ? "live" : "stale", info };
}

/**
 * Exclusive single-writer lock, safe against concurrent stale takeover.
 *
 * Locks are generation files `system/locks/writer.<gen>.lock`. The current
 * holder is the highest generation. To acquire, a process inspects the
 * highest generation and, only if it is absent or stale (its pid is dead on
 * this host), creates generation+1 with O_EXCL. O_EXCL guarantees exactly one
 * process can create any given generation, so two processes that both judged
 * the same lock stale cannot both win. Nothing is ever renamed over a lock.
 *
 * Never broken automatically: a live pid, a lock from another hostname, or a
 * lock being created right now. The operator can pass `breakLockToken` with
 * the exact token they inspected.
 *
 * Fencing: before every mutation `verify()` checks that our generation file
 * still exists (same inode) and that no generation+1 exists. A writer that
 * was superseded therefore stops writing.
 */
export class WriterLock {
  private constructor(
    readonly dir: string,
    readonly info: LockInfo,
    private readonly ino: number,
  ) {}

  get path(): string {
    return path.join(this.dir, fileName(this.info.generation));
  }

  static async acquire(dir: string, opts: { breakLockToken?: string | undefined; crash?: CrashHook | undefined } = {}): Promise<WriterLock> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const gens = await generations(dir);
      const top = gens.at(-1) ?? 0;
      if (top > 0) {
        const holder = await inspect(path.join(dir, fileName(top)), opts.breakLockToken);
        if (holder === null) continue; // superseded and cleaned between readdir and read: look again
        if (holder.state !== "stale") {
          throw new StoreError("LOCKED", "store is locked by another writer", {
            lockFile: fileName(top),
            state: holder.state,
            holder: holder.info ? { pid: holder.info.pid, hostname: holder.info.hostname, startedAt: holder.info.startedAt, token: holder.info.token } : null,
          });
        }
      }
      const generation = top + 1;
      const info: LockInfo = {
        pid: process.pid,
        hostname: os.hostname(),
        token: randomBytes(16).toString("hex"),
        startedAt: new Date().toISOString(),
        generation,
      };
      const procStart = procStartTime(process.pid);
      if (procStart !== null) info.procStart = procStart;
      let fh;
      try {
        fh = await open(path.join(dir, fileName(generation)), "wx", 0o600);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue; // someone else won this generation
        throw e;
      }
      let ino: number;
      try {
        await fh.writeFile(JSON.stringify(info));
        await fh.sync();
        ino = (await fh.stat()).ino;
      } finally {
        await fh.close();
      }
      await fsyncDir(dir);
      opts.crash?.("lock:after-create");
      const lock = new WriterLock(dir, info, ino);
      await lock.verify(); // nobody can have superseded a live holder, but check before returning
      // Older generations are history now.
      for (const g of gens) await unlink(path.join(dir, fileName(g))).catch(() => {});
      await fsyncDir(dir);
      return lock;
    }
    throw new StoreError("LOCKED", "could not acquire writer lock (contention)", { dir });
  }

  async verify(): Promise<void> {
    const mine = await stat(this.path).catch(() => null);
    const next = await stat(path.join(this.dir, fileName(this.info.generation + 1))).catch(() => null);
    if (!mine || mine.ino !== this.ino || next) {
      throw new StoreError("LOCK_LOST", "writer lock was removed or superseded; refusing to write", { lockFile: fileName(this.info.generation) });
    }
  }

  async release(): Promise<void> {
    const mine = await stat(this.path).catch(() => null);
    if (mine?.ino === this.ino) {
      await unlink(this.path);
      await fsyncDir(this.dir);
    }
  }
}
