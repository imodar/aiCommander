import { randomBytes } from "node:crypto";
import { link, open, readFile, rename, stat, unlink } from "node:fs/promises";
import os from "node:os";
import type { CrashHook } from "./crash";
import { StoreError } from "./errors";
import { fsyncDir } from "./fsutil";
import path from "node:path";

export interface LockInfo {
  pid: number;
  hostname: string;
  token: string;
  startedAt: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists but not ours
  }
}

async function readLock(p: string): Promise<LockInfo | null> {
  try {
    const v = JSON.parse(await readFile(p, "utf8")) as LockInfo;
    if (typeof v.pid !== "number" || typeof v.token !== "string" || typeof v.hostname !== "string") return null;
    return v;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw e;
    return null; // unreadable / torn lock file
  }
}

/**
 * Exclusive startup lock: `system/writer.lock` created with O_EXCL.
 *
 * A lock left by a crashed process on the same host (pid no longer alive) is
 * taken over. A lock from another host, a live pid, or an unreadable lock
 * file is never broken automatically; the operator passes `breakLockToken`
 * with the exact token they inspected.
 *
 * While running, `verify()` compares the lock file's inode to ours before
 * every mutation, so a writer whose lock was removed or replaced stops
 * writing (fencing) instead of racing the new owner.
 */
export class WriterLock {
  private constructor(
    readonly path: string,
    readonly info: LockInfo,
    private readonly ino: number,
  ) {}

  static async acquire(lockPath: string, opts: { breakLockToken?: string | undefined; crash?: CrashHook | undefined } = {}): Promise<WriterLock> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const info: LockInfo = {
        pid: process.pid,
        hostname: os.hostname(),
        token: randomBytes(16).toString("hex"),
        startedAt: new Date().toISOString(),
      };
      try {
        const fh = await open(lockPath, "wx", 0o600);
        try {
          await fh.writeFile(JSON.stringify(info));
          await fh.sync();
          const { ino } = await fh.stat();
          await fsyncDir(path.dirname(lockPath));
          opts.crash?.("lock:after-create");
          return new WriterLock(lockPath, info, ino);
        } finally {
          await fh.close();
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }

      let held: LockInfo | null;
      try {
        held = await readLock(lockPath);
      } catch {
        continue; // vanished between create and read: retry
      }
      const sameHost = held?.hostname === os.hostname();
      const stale = held !== null && sameHost && held.pid !== process.pid && !pidAlive(held.pid);
      const operatorBreak = opts.breakLockToken !== undefined && held?.token === opts.breakLockToken;
      if (!stale && !operatorBreak) {
        throw new StoreError("LOCKED", "store is locked by another writer", {
          lockPath,
          holder: held ? { pid: held.pid, hostname: held.hostname, startedAt: held.startedAt, token: held.token } : "unreadable",
        });
      }
      // Move the stale lock aside (only one contender's rename can succeed),
      // then confirm we moved the lock we judged stale, not a fresh one.
      const aside = `${lockPath}.stale-${randomBytes(4).toString("hex")}`;
      try {
        await rename(lockPath, aside);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw e;
      }
      const moved = await readLock(aside).catch(() => null);
      if (moved?.token !== held?.token) {
        // We grabbed someone else's fresh lock: put it back if the slot is still free.
        await link(aside, lockPath).catch(() => {});
        await unlink(aside).catch(() => {});
        throw new StoreError("LOCKED", "lock changed during stale takeover", { lockPath });
      }
      await unlink(aside).catch(() => {});
    }
    throw new StoreError("LOCKED", "could not acquire writer lock", { lockPath });
  }

  async verify(): Promise<void> {
    const st = await stat(this.path).catch(() => null);
    if (!st || st.ino !== this.ino) {
      throw new StoreError("LOCK_LOST", "writer lock was removed or replaced; refusing to write", { lockPath: this.path });
    }
  }

  async release(): Promise<void> {
    const cur = await readLock(this.path).catch(() => null);
    if (cur?.token === this.info.token) {
      await unlink(this.path);
      await fsyncDir(path.dirname(this.path));
    }
  }
}
