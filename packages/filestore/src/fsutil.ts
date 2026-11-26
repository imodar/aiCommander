import { randomBytes } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { CrashHook } from "./crash";

/** fsync a directory so a create/rename/unlink inside it survives power loss. */
export async function fsyncDir(dir: string): Promise<void> {
  let fh;
  try {
    fh = await open(dir, "r");
    await fh.sync();
  } catch (e) {
    // Some platforms (Windows) cannot fsync directories. Linux can; ext4/xfs require it for rename durability.
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EISDIR" && code !== "EINVAL" && code !== "EPERM" && code !== "EBADF") throw e;
  } finally {
    await fh?.close();
  }
}

export async function writeAll(fh: import("node:fs/promises").FileHandle, buf: Uint8Array, position: number): Promise<void> {
  let off = 0;
  while (off < buf.byteLength) {
    const { bytesWritten } = await fh.write(buf, off, buf.byteLength - off, position + off);
    if (bytesWritten <= 0) throw new Error("short write");
    off += bytesWritten;
  }
}

export const TEMP_PREFIX = ".tmp.";

/**
 * Atomic replace on the same filesystem: write temp (O_EXCL, 0600) -> fsync ->
 * rename over target -> fsync parent dir. Readers see either the old or the
 * new complete file, never a mix.
 */
export async function writeFileAtomic(target: string, data: Uint8Array, crash?: CrashHook): Promise<void> {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `${TEMP_PREFIX}${path.basename(target)}.${randomBytes(6).toString("hex")}`);
  const fh = await open(tmp, "wx", 0o600);
  let renamed = false;
  try {
    await writeAll(fh, data, 0);
    crash?.("snapshot:after-temp-write");
    await fh.sync();
    await fh.close();
    crash?.("snapshot:before-rename");
    await rename(tmp, target);
    renamed = true;
    crash?.("snapshot:after-rename");
    await fsyncDir(dir);
  } finally {
    if (!renamed) {
      await fh.close().catch(() => {});
      await unlink(tmp).catch(() => {});
    }
  }
}
