import { readFile } from "node:fs/promises";
import path from "node:path";
import { StoreError } from "./errors";

/**
 * Filesystems where we trust atomic rename + fsync + dir fsync for a single
 * local writer. Anything else (NFS, SMB, FUSE network mounts, 9p, overlays of
 * unknown backing) is rejected unless explicitly allowed for tests/dev.
 * GUESS: the list. Extend only after verifying semantics.
 */
const TRUSTED = new Set(["ext4", "ext3", "xfs", "btrfs", "zfs", "f2fs"]);

export type FilesystemPolicy = "require-trusted" | "allow-untrusted-for-tests";

export interface FilesystemInfo {
  fstype: string;
  mountPoint: string;
  trusted: boolean;
}

/** Linux: find the mount that contains `dir` from /proc/self/mountinfo. */
export async function detectFilesystem(dir: string): Promise<FilesystemInfo> {
  if (process.platform !== "linux") return { fstype: "unknown", mountPoint: "", trusted: false };
  const text = await readFile("/proc/self/mountinfo", "utf8");
  let best: { mp: string; fstype: string } | null = null;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const parts = line.split(" ");
    const dash = parts.indexOf("-");
    const mp = parts[4]?.replace(/\\040/g, " ");
    const fstype = parts[dash + 1];
    if (!mp || !fstype || dash < 0) continue;
    const inside = mp === "/" || dir === mp || dir.startsWith(mp.endsWith(path.sep) ? mp : mp + path.sep);
    // Later lines win for equal mount points (over-mounts), longer prefixes win overall.
    if (inside && (!best || mp.length >= best.mp.length)) best = { mp, fstype };
  }
  if (!best) return { fstype: "unknown", mountPoint: "", trusted: false };
  return { fstype: best.fstype, mountPoint: best.mp, trusted: TRUSTED.has(best.fstype) };
}

export async function assertFilesystem(dir: string, policy: FilesystemPolicy): Promise<FilesystemInfo> {
  const info = await detectFilesystem(dir);
  if (!info.trusted && policy === "require-trusted") {
    throw new StoreError("UNSAFE_FILESYSTEM", `refusing to store data on ${info.fstype} filesystem`, { ...info });
  }
  return info;
}
