import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { StoreError } from "./errors";
import { fsyncDir } from "./fsutil";

/**
 * One path segment. Deliberately narrow: ASCII letters, digits, `_`, `-`, `.`
 * (not leading), max 128 chars. Rejects `..`, separators, NUL, hidden files,
 * and anything a caller might smuggle in from an id.
 */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function assertSegment(seg: string): void {
  if (!SEGMENT.test(seg) || seg.includes("..")) {
    throw new StoreError("UNSAFE_PATH", "invalid path segment", { segment: seg.slice(0, 64) });
  }
}

/** All store paths are built from validated segments under a fixed real root. */
export class SafeRoot {
  private constructor(readonly root: string) {}

  static async create(root: string): Promise<SafeRoot> {
    if (!path.isAbsolute(root)) throw new StoreError("UNSAFE_PATH", "store root must be absolute");
    const st = await lstat(root).catch(() => null);
    if (!st) throw new StoreError("NOT_FOUND", "store root does not exist", { root });
    if (st.isSymbolicLink()) throw new StoreError("UNSAFE_PATH", "store root must not be a symlink", { root });
    if (!st.isDirectory()) throw new StoreError("UNSAFE_PATH", "store root is not a directory", { root });
    // Resolve symlinks in ancestors once, so later prefix checks compare real paths.
    return new SafeRoot(await realpath(root));
  }

  /** Absolute path for validated segments. Does not touch the filesystem. */
  join(...segments: string[]): string {
    segments.forEach(assertSegment);
    const p = path.join(this.root, ...segments);
    if (p !== this.root && !p.startsWith(this.root + path.sep)) {
      throw new StoreError("UNSAFE_PATH", "path escapes store root");
    }
    return p;
  }

  /**
   * Verify that no existing component between the root and `segments` is a
   * symlink (or a non-directory where a directory is expected). Missing
   * components are fine. This blocks symlink escapes planted inside the data
   * volume. Under the single-writer lock nothing else should be creating
   * entries, so the check-then-use window is the documented residual risk.
   */
  async assertNoSymlinks(...segments: string[]): Promise<void> {
    let cur = this.root;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      assertSegment(seg);
      cur = path.join(cur, seg);
      const st = await lstat(cur).catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (!st) return;
      if (st.isSymbolicLink()) throw new StoreError("UNSAFE_PATH", "symlink inside store", { at: segments.slice(0, i + 1).join("/") });
      const isLast = i === segments.length - 1;
      if (!isLast && !st.isDirectory()) throw new StoreError("UNSAFE_PATH", "expected directory", { at: segments.slice(0, i + 1).join("/") });
    }
  }

  /** mkdir -p for validated segments, mode 0700, fsyncing each parent that gained an entry. */
  async ensureDir(...segments: string[]): Promise<string> {
    await this.assertNoSymlinks(...segments);
    let cur = this.root;
    for (const seg of segments) {
      const parent = cur;
      cur = path.join(cur, seg);
      try {
        await mkdir(cur, { mode: 0o700 });
        await fsyncDir(parent);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const st = await lstat(cur);
        if (!st.isDirectory() || st.isSymbolicLink()) throw new StoreError("UNSAFE_PATH", "expected directory", { at: seg });
      }
    }
    return cur;
  }
}
