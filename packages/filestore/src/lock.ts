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
/** File used by the first lock version (main @ 0baea57). Still created as a barrier so old builds see the store as locked. */
export const LEGACY_LOCK = "writer.lock";
/** A lock file still empty this long after creation belongs to a writer that died while creating it (fencing covers a paused one). */
const EMPTY_LOCK_GRACE_MS = 10_000;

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

type HolderState = "live" | "stale" | "released" | "foreign" | "unknown" | "creating";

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
 * (same inode) and the legacy barrier are intact and that generation+1 does
 * not exist. Since every generation g > 1 is created only after g-1 existed
 * and nothing is deleted, "gen+1 absent" means nobody superseded us.
 *
 * Legacy: builds from main @ 0baea57 used `system/writer.lock`. We honor an
 * existing one with the same identity rules, and hold one ourselves as a
 * barrier so an old build refuses to start next to us.
 */
export class WriterLock {
  private constructor(
    readonly dir: string,
    readonly info: LockInfo,
    private readonly ino: number,
    private barrierIno: number | null,
  ) {}

  get path(): string {
    return path.join(this.dir, lockName(this.info.generation));
  }

  private get legacyPath(): string {
    return path.join(this.dir, "..", LEGACY_LOCK);
  }

  static async acquire(dir: string, opts: { breakLockToken?: string | undefined; crash?: CrashHook | undefined } = {}): Promise<WriterLock> {
    const me = processIdentity();
    for (let attempt = 0; attempt < 5; attempt++) {
      const top = (await generations(dir)).at(-1) ?? 0;
      if (top > 0 && !(await exists(path.join(dir, releasedName(top))))) {
        const f = await readIfExists(path.join(dir, lockName(top)));
        if (!f) throw new StoreError("LOCKED", "lock generation vanished; lock files must never be deleted", { generation: top });
        const info = parseInfo(f.raw);
        let state: HolderState;
        if (info && opts.breakLockToken !== undefined && info.token === opts.breakLockToken) state = "stale";
        else if (!info) state = Date.now() - f.mtimeMs > EMPTY_LOCK_GRACE_MS ? "stale" : "creating";
        else state = holderState(info, me);
        if (state !== "stale") throw locked(lockName(top), state, info);
      }
      const generation = top + 1;
      const info: LockInfo = { pid: process.pid, hostname: os.hostname(), token: randomBytes(16).toString("hex"), startedAt: new Date().toISOString(), generation, ...me };
      let fh;
      try {
        fh = await open(path.join(dir, lockName(generation)), "wx", 0o600);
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
      const lock = new WriterLock(dir, info, ino, null);
      try {
        await lock.verify();
        await lock.takeLegacyBarrier(opts.breakLockToken, me, opts.crash);
      } catch (e) {
        await lock.release().catch(() => {});
        throw e;
      }
      return lock;
    }
    throw new StoreError("LOCKED", "could not acquire writer lock (contention)", { dir });
  }

  /** Only the current generation holder ever touches the legacy file. */
  private async takeLegacyBarrier(breakLockToken: string | undefined, me: ReturnType<typeof processIdentity>, crash?: CrashHook): Promise<void> {
    const legacyDir = path.dirname(this.legacyPath);
    const content = JSON.stringify({ pid: this.info.pid, hostname: this.info.hostname, token: this.info.token, startedAt: this.info.startedAt, ...me, generation: this.info.generation });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fh = await open(this.legacyPath, "wx", 0o600);
        try {
          await fh.writeFile(content);
          await fh.sync();
          this.barrierIno = (await fh.stat()).ino;
        } finally {
          await fh.close();
        }
        await fsyncDir(legacyDir);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const f = await readIfExists(this.legacyPath);
      if (!f) continue;
      const held = parseInfo(f.raw);
      const state: HolderState = held && breakLockToken !== undefined && held.token === breakLockToken ? "stale" : held ? holderState(held, me) : "unknown";
      if (state !== "stale") throw locked(LEGACY_LOCK, state, held);
      // Compare-and-move: an old build may have replaced the stale file with
      // its own fresh lock since we read it. Move whatever is there to a
      // unique name, then check it is the file we judged stale; if not, put
      // it back (link fails if the slot was taken again) and refuse.
      crash?.("lock:legacy-before-move");
      const aside = path.join(this.dir, `legacy-writer.lock.${Date.now()}.${randomBytes(4).toString("hex")}.bak`);
      try {
        await rename(this.legacyPath, aside);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw e;
      }
      const moved = await readIfExists(aside);
      if (!moved || moved.ino !== f.ino || parseInfo(moved.raw)?.token !== held?.token) {
        await link(aside, this.legacyPath).catch(() => {});
        await unlink(aside).catch(() => {});
        await fsyncDir(legacyDir);
        throw new StoreError("LOCKED", "legacy lock changed during takeover; another writer started", {});
      }
      await fsyncDir(legacyDir); // keep the stale file as evidence
    }
    throw new StoreError("LOCKED", "could not take legacy lock barrier", {});
  }

  async verify(): Promise<void> {
    const mine = await stat(this.path).catch(() => null);
    const next = await exists(path.join(this.dir, lockName(this.info.generation + 1)));
    const released = await exists(path.join(this.dir, releasedName(this.info.generation)));
    let barrierOk = true;
    if (this.barrierIno !== null) barrierOk = (await stat(this.legacyPath).catch(() => null))?.ino === this.barrierIno;
    if (!mine || mine.ino !== this.ino || next || released || !barrierOk) {
      throw new StoreError("LOCK_LOST", "writer lock was superseded or tampered with; refusing to write", { lockFile: lockName(this.info.generation) });
    }
  }

  async release(): Promise<void> {
    if (this.barrierIno !== null) {
      const b = await stat(this.legacyPath).catch(() => null);
      if (b?.ino === this.barrierIno) await unlink(this.legacyPath).catch(() => {});
      this.barrierIno = null;
    }
    const fh = await open(path.join(this.dir, releasedName(this.info.generation)), "wx", 0o600).catch(() => null);
    await fh?.close();
    await fsyncDir(this.dir);
  }
}
