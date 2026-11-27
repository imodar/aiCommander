import { randomBytes } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { link, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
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
  /** Linux: kernel boot id. A different boot means every holder from before is dead. */
  bootId?: string;
  /** Linux: pid namespace of the holder. Pids are only comparable inside the same namespace. */
  pidNs?: string;
}

const NAME = /^writer\.(\d{12})\.lock$/;
const lockName = (gen: number) => `writer.${String(gen).padStart(12, "0")}.lock`;
const releasedName = (gen: number) => `writer.${String(gen).padStart(12, "0")}.released`;
/** File used by the first lock version (main @ 0baea57). Its presence blocks startup until migrated offline. */
export const LEGACY_LOCK = "writer.lock";

function readProc(p: string): string | null {
  if (process.platform !== "linux") return null;
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return null;
  }
}

/** Process start time in clock ticks since boot, or null if unknown / not Linux / no such process. */
export function procStartTime(pid: number): string | null {
  const s = readProc(`/proc/${pid}/stat`);
  if (!s) return null;
  // comm (field 2) may contain spaces and parens; fields after the last ")" are fixed.
  return s.slice(s.lastIndexOf(")") + 2).split(" ")[19] ?? null;
}

export function processIdentity(): Pick<LockInfo, "procStart" | "bootId" | "pidNs"> {
  const out: Pick<LockInfo, "procStart" | "bootId" | "pidNs"> = {};
  const procStart = procStartTime(process.pid);
  const bootId = readProc("/proc/sys/kernel/random/boot_id");
  let pidNs: string | null = null;
  try {
    if (process.platform === "linux") pidNs = readlinkSync("/proc/self/ns/pid");
  } catch {
    /* unknown */
  }
  if (procStart) out.procStart = procStart;
  if (bootId) out.bootId = bootId;
  if (pidNs) out.pidNs = pidNs;
  return out;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

type HolderState = "live" | "stale" | "released" | "foreign" | "unknown";

/**
 * Decide whether a lock holder is provably gone. Automatic takeover only
 * when we can establish the holder's identity: same host, and either a
 * different boot (holder died with the old kernel) or the same pid namespace
 * with the pid dead or reused by a different process. Anything else (other
 * host, other container's pid namespace, missing identity fields, non-Linux)
 * is "unknown" and is never broken without the operator's token.
 */
export function holderState(info: LockInfo, me = processIdentity()): HolderState {
  if (info.hostname !== os.hostname()) return "foreign";
  if (info.bootId && me.bootId && info.bootId !== me.bootId) return "stale";
  if (!info.bootId || !me.bootId || !info.pidNs || !me.pidNs || info.pidNs !== me.pidNs) return "unknown";
  if (!pidAlive(info.pid)) return "stale";
  if (!info.procStart) return "unknown";
  const now = procStartTime(info.pid);
  if (now === null) return "unknown";
  return now === info.procStart ? "live" : "stale";
}

function parseInfo(raw: string): LockInfo | null {
  try {
    const v = JSON.parse(raw) as LockInfo;
    if (typeof v.pid === "number" && typeof v.token === "string" && typeof v.hostname === "string") return v;
  } catch {
    /* empty or torn */
  }
  return null;
}

async function readIfExists(p: string): Promise<{ raw: string; mtimeMs: number; ino: number } | null> {
  try {
    const [raw, st] = await Promise.all([readFile(p, "utf8"), stat(p)]);
    return { raw, mtimeMs: st.mtimeMs, ino: st.ino };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

async function exists(p: string): Promise<boolean> {
  return (await stat(p).catch(() => null)) !== null;
}

async function generations(dir: string): Promise<number[]> {
  return (await readdir(dir))
    .map((n) => NAME.exec(n)?.[1])
    .filter((g): g is string => g !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

/**
 * `.pending.*` files are a contender's private staging file before link().
 * One left behind means its writer crashed between create and link; it never
 * became a lock generation. Remove those older than a minute, so a live
 * contender mid-publish is never disturbed.
 */
async function removeStalePending(dir: string): Promise<void> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.startsWith(".pending.writer."));
  const cutoff = Date.now() - 60_000;
  for (const n of names) {
    const st = await stat(path.join(dir, n)).catch(() => null);
    if (st && st.mtimeMs < cutoff) await unlink(path.join(dir, n)).catch(() => {});
  }
}

function locked(what: string, state: HolderState, info: LockInfo | null): StoreError {
  return new StoreError("LOCKED", `store is locked by another writer (${what}: ${state})`, {
    state,
    holder: info ? { pid: info.pid, hostname: info.hostname, startedAt: info.startedAt, token: info.token } : null,
    hint: state === "unknown" || state === "foreign" ? "if that writer is certainly gone, reopen with breakLockToken set to its token" : undefined,
  });
}

/**
 * Exclusive single-writer lock.
 *
 * Generations: `system/locks/writer.<gen>.lock`, created with O_EXCL as
 * top+1 only when the top generation is released or provably stale. Lock
 * files are NEVER deleted or renamed, so a generation number can never be
 * created twice: a contender that paused with an old view of "top" gets
 * EEXIST and starts over. Release writes `writer.<gen>.released`.
 *
 * Fencing: before every mutation `verify()` checks our generation file
 * (same inode) is intact, not released, and that generation+1 does not
 * exist. Every generation g > 1 is created only after g-1 existed and
 * nothing is deleted, so "gen+1 absent" means nobody superseded us.
 *
 * Legacy: builds from main @ 0baea57 used `system/writer.lock`. There is no
 * online takeover of it (any rename/replace races an old build). If it
 * exists, startup is refused until an operator runs `migrateLegacyLock`
 * with all writers stopped.
 */
export class WriterLock {
  private constructor(
    readonly dir: string,
    readonly info: LockInfo,
    private readonly ino: number,
  ) {}

  get path(): string {
    return path.join(this.dir, lockName(this.info.generation));
  }

  static async acquire(dir: string, opts: { breakLockToken?: string | undefined; crash?: CrashHook | undefined } = {}): Promise<WriterLock> {
    const legacy = path.join(dir, "..", LEGACY_LOCK);
    if (await exists(legacy)) {
      const held = parseInfo((await readIfExists(legacy))?.raw ?? "");
      throw new StoreError("LOCKED", "legacy system/writer.lock present: stop every writer, then run migrateLegacyLock (offline)", {
        state: "legacy",
        holder: held ? { pid: held.pid, hostname: held.hostname, startedAt: held.startedAt, token: held.token } : null,
      });
    }
    const me = processIdentity();
    await removeStalePending(dir);
    for (let attempt = 0; attempt < 5; attempt++) {
      const top = (await generations(dir)).at(-1) ?? 0;
      if (top > 0 && !(await exists(path.join(dir, releasedName(top))))) {
        const f = await readIfExists(path.join(dir, lockName(top)));
        if (!f) throw new StoreError("LOCKED", "lock generation vanished; lock files must never be deleted", { generation: top });
        const info = parseInfo(f.raw);
        let state: HolderState;
        if (info && opts.breakLockToken !== undefined && info.token === opts.breakLockToken) state = "stale";
        else if (!info) state = "unknown"; // generations are published complete, so this is damage: never auto-break
        else state = holderState(info, me);
        if (state !== "stale") throw locked(lockName(top), state, info);
      }
      const generation = top + 1;
      const info: LockInfo = { pid: process.pid, hostname: os.hostname(), token: randomBytes(16).toString("hex"), startedAt: new Date().toISOString(), generation, ...me };
      // Publish complete metadata atomically: write + fsync a private file,
      // then link() it to the generation name. link fails with EEXIST if the
      // generation exists, so creation stays exclusive, and the generation
      // file is never visible empty or half-written.
      const pending = path.join(dir, `.pending.${lockName(generation)}.${info.token}`);
      let ino: number;
      const fh = await open(pending, "wx", 0o600);
      try {
        await fh.writeFile(JSON.stringify(info));
        await fh.sync();
        ino = (await fh.stat()).ino;
      } finally {
        await fh.close();
      }
      try {
        await link(pending, path.join(dir, lockName(generation)));
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          await unlink(pending).catch(() => {});
          continue; // someone else won this generation
        }
        if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS" || code === "EXDEV") {
          throw new StoreError("UNSAFE_FILESYSTEM", "the data root's filesystem does not support hard links, which the writer lock needs; use a local filesystem such as ext4, xfs or a Docker named volume (docs/STORAGE.md)", { errno: code });
        }
        throw e;
      } finally {
        await unlink(pending).catch(() => {}); // the generation name keeps the inode
      }
      await fsyncDir(dir);
      opts.crash?.("lock:after-create");
      const lock = new WriterLock(dir, info, ino);
      try {
        await lock.verify();
      } catch (e) {
        await lock.release().catch(() => {});
        throw e;
      }
      return lock;
    }
    throw new StoreError("LOCKED", "could not acquire writer lock (contention)", { dir });
  }

  async verify(): Promise<void> {
    const mine = await stat(this.path).catch(() => null);
    const next = await exists(path.join(this.dir, lockName(this.info.generation + 1)));
    const released = await exists(path.join(this.dir, releasedName(this.info.generation)));
    if (!mine || mine.ino !== this.ino || next || released) {
      throw new StoreError("LOCK_LOST", "writer lock was superseded or tampered with; refusing to write", { lockFile: lockName(this.info.generation) });
    }
  }

  async release(): Promise<void> {
    const fh = await open(path.join(this.dir, releasedName(this.info.generation)), "wx", 0o600).catch(() => null);
    await fh?.close();
    await fsyncDir(this.dir);
  }
}

/**
 * OFFLINE migration from the first lock version. The operator must have
 * stopped every process that could write this store (including old builds)
 * before calling it; it cannot be made safe while an old build may run.
 * `expectedToken` must equal the token in system/writer.lock, so the step is
 * deliberate. The old file is kept as evidence under system/locks/.
 */
export async function migrateLegacyLock(storeRoot: string, expectedToken: string): Promise<string> {
  const legacy = path.join(storeRoot, "system", LEGACY_LOCK);
  const held = parseInfo((await readIfExists(legacy))?.raw ?? "");
  if (!held) throw new StoreError("NOT_FOUND", "no readable legacy lock", { path: legacy });
  if (held.token !== expectedToken) throw new StoreError("CONFLICT", "legacy lock token does not match", {});
  const dir = path.join(storeRoot, "system", "locks");
  await import("node:fs/promises").then((fs) => fs.mkdir(dir, { recursive: true, mode: 0o700 }));
  const dest = path.join(dir, `legacy-writer.lock.${Date.now()}.bak`);
  await rename(legacy, dest);
  await fsyncDir(path.dirname(legacy));
  await fsyncDir(dir);
  return dest;
}
