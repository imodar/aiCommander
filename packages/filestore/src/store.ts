import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import type { CrashHook } from "./crash";
import { StoreError } from "./errors";
import { assertFilesystem, type FilesystemInfo, type FilesystemPolicy } from "./fscheck";
import { TEMP_PREFIX, writeFileAtomic } from "./fsutil";
import { WriterLock } from "./lock";
import { AppendLog, type LogRecord, type LogRecovery } from "./log";
import { KeyedMutex } from "./mutex";
import { SafeRoot } from "./paths";

export interface StoreLimits {
  maxSnapshotBytes: number;
  maxTextBytes: number;
  maxRecordBytes: number;
  /** Per log file. Segmenting/rotation is a follow-up; until then appends past this fail loudly. */
  maxLogBytes: number;
}

export const DEFAULT_LIMITS: StoreLimits = {
  maxSnapshotBytes: 1 * 1024 * 1024,
  maxTextBytes: 1 * 1024 * 1024,
  maxRecordBytes: 256 * 1024,
  maxLogBytes: 64 * 1024 * 1024,
};

export interface FileStoreOptions {
  filesystemPolicy?: FilesystemPolicy;
  /** Operator override: break a lock whose token was inspected and confirmed dead. */
  breakLockToken?: string;
  limits?: Partial<StoreLimits>;
  /** Test-only crash injection. */
  crash?: CrashHook;
}

export interface OpenReport {
  filesystem: FilesystemInfo;
  tempFilesRemoved: string[];
  logsTruncated: Array<{ file: string } & LogRecovery>;
}

/**
 * Generic single-writer storage API. Knows nothing about projects; the
 * domain layer (CommanderStore) builds on it. All paths are relative segment
 * lists validated by SafeRoot.
 */
export class FileStore {
  readonly mutex = new KeyedMutex();
  private readonly logs = new Map<string, AppendLog<unknown>>();
  private closed = false;

  private constructor(
    readonly root: SafeRoot,
    private readonly lock: WriterLock,
    readonly limits: StoreLimits,
    readonly crash: CrashHook | undefined,
    readonly report: OpenReport,
  ) {}

  static async open(rootPath: string, opts: FileStoreOptions = {}): Promise<FileStore> {
    const root = await SafeRoot.create(rootPath);
    const filesystem = await assertFilesystem(root.root, opts.filesystemPolicy ?? "require-trusted");
    // Other users must not be able to plant or swap files in the data root.
    const rootMode = (await lstat(root.root)).mode & 0o777;
    if (rootMode & 0o022) {
      throw new StoreError("UNSAFE_PATH", `store root is writable by group/others (mode ${rootMode.toString(8)}); chmod 700 it`, { root: root.root });
    }
    await root.ensureDir("system", "locks");
    const lock = await WriterLock.acquire(root.join("system", "locks"), { breakLockToken: opts.breakLockToken, crash: opts.crash });
    try {
      await root.ensureDir("system", "quarantine");
      const tempFilesRemoved = await removeTempFiles(root.root);
      const limits = { ...DEFAULT_LIMITS, ...opts.limits };
      return new FileStore(root, lock, limits, opts.crash, { filesystem, tempFilesRemoved, logsTruncated: [] });
    } catch (e) {
      await lock.release().catch(() => {});
      throw e;
    }
  }

  get lockInfo() {
    return this.lock.info;
  }

  private async guard(): Promise<void> {
    if (this.closed) throw new StoreError("CLOSED", "store is closed");
    await this.lock.verify();
  }

  private async checkedFile(segments: string[]): Promise<string> {
    await this.root.assertNoSymlinks(...segments);
    return this.root.join(...segments);
  }

  async exists(segments: string[]): Promise<boolean> {
    const p = await this.checkedFile(segments);
    return (await lstat(p).catch(() => null)) !== null;
  }

  async listDir(segments: string[]): Promise<string[]> {
    const p = await this.checkedFile(segments);
    const entries = await readdir(p, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    return entries.filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name).sort();
  }

  /** Regular files (not directories, not dot-files, not symlinks) directly in a directory. */
  async listFiles(segments: string[]): Promise<string[]> {
    const p = await this.checkedFile(segments);
    const entries = await readdir(p, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    return entries.filter((d) => d.isFile() && !d.name.startsWith(".")).map((d) => d.name).sort();
  }

  /** Removes one regular file. Missing is fine; anything else that is not a regular file is refused. */
  async removeFile(segments: string[]): Promise<boolean> {
    await this.guard();
    const p = await this.checkedFile(segments);
    const st = await lstat(p).catch(() => null);
    if (!st) return false;
    if (!st.isFile()) throw new StoreError("UNSAFE_PATH", "target is not a regular file", { path: segments.join("/") });
    await unlink(p);
    return true;
  }

  private async readBounded(segments: string[], max: number): Promise<Buffer | null> {
    if (this.closed) throw new StoreError("CLOSED", "store is closed");
    const p = await this.checkedFile(segments);
    const st = await lstat(p).catch(() => null);
    if (!st) return null;
    if (!st.isFile()) throw new StoreError("UNSAFE_PATH", "not a regular file", { path: segments.join("/") });
    if (st.size > max) throw new StoreError("TOO_LARGE", "file exceeds size limit", { path: segments.join("/"), size: st.size });
    return readFile(p);
  }

  /** Returns null when missing. Throws CORRUPT_SNAPSHOT when unparsable or invalid. */
  async readJson<T>(segments: string[], schema: z.ZodType<T>): Promise<T | null> {
    const buf = await this.readBounded(segments, this.limits.maxSnapshotBytes);
    if (!buf) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(buf.toString("utf8"));
    } catch {
      throw new StoreError("CORRUPT_SNAPSHOT", "invalid JSON", { path: segments.join("/") });
    }
    const res = schema.safeParse(parsed);
    if (!res.success) throw new StoreError("CORRUPT_SNAPSHOT", "snapshot does not match schema", { path: segments.join("/") });
    return res.data;
  }

  async writeJson<T>(segments: string[], schema: z.ZodType<T>, value: T): Promise<void> {
    const res = schema.safeParse(value);
    if (!res.success) throw new StoreError("VALIDATION", "snapshot does not match schema", { issues: res.error.issues.slice(0, 5) });
    const data = Buffer.from(JSON.stringify(res.data, null, 2) + "\n", "utf8");
    if (data.byteLength > this.limits.maxSnapshotBytes) throw new StoreError("TOO_LARGE", "snapshot exceeds size limit");
    await this.writeBytes(segments, data);
  }

  async readText(segments: string[]): Promise<string | null> {
    const buf = await this.readBounded(segments, this.limits.maxTextBytes);
    if (!buf) return null;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      throw new StoreError("CORRUPT_SNAPSHOT", "text is not valid UTF-8", { path: segments.join("/") });
    }
  }

  /** Markdown or other UTF-8 text, atomically replaced. */
  async writeText(segments: string[], text: string): Promise<void> {
    const data = Buffer.from(text, "utf8");
    if (data.byteLength > this.limits.maxTextBytes) throw new StoreError("TOO_LARGE", "text exceeds size limit");
    await this.writeBytes(segments, data);
  }

  private async writeBytes(segments: string[], data: Buffer): Promise<void> {
    await this.guard();
    const dir = segments.slice(0, -1);
    await this.root.ensureDir(...dir);
    const target = await this.checkedFile(segments);
    const st = await lstat(target).catch(() => null);
    if (st && !st.isFile()) throw new StoreError("UNSAFE_PATH", "target is not a regular file", { path: segments.join("/") });
    await writeFileAtomic(target, data, this.crash);
  }

  /** Opens (and caches) a log. Returns null when missing and `create` is false. */
  async openLog<T>(
    segments: string[],
    schema: z.ZodType<T>,
    opts: { create: boolean; check?: (rec: LogRecord<T>) => void },
  ): Promise<AppendLog<T> | null> {
    if (this.closed) throw new StoreError("CLOSED", "store is closed");
    const file = await this.checkedFile(segments);
    const cached = this.logs.get(file);
    if (cached) return cached as AppendLog<T>;
    if (!opts.create && !(await lstat(file).catch(() => null))) return null;
    if (opts.create) await this.root.ensureDir(...segments.slice(0, -1));
    const { log, recovery } = await AppendLog.open<T>(
      file,
      {
        schema,
        maxRecordBytes: this.limits.maxRecordBytes,
        maxLogBytes: this.limits.maxLogBytes,
        beforeWrite: () => this.guard(),
        quarantine: (bytes, info) => this.quarantine(segments, bytes, info.offset),
        ...(opts.check ? { check: opts.check } : {}),
        crash: this.crash,
      },
      opts.create,
    );
    if (recovery.truncatedBytes > 0) this.report.logsTruncated.push({ file: segments.join("/"), ...recovery });
    this.logs.set(file, log as AppendLog<unknown>);
    return log;
  }

  /** Closes a cached log (before its file is removed, for example a compacted journal segment). */
  async closeLog(segments: string[]): Promise<void> {
    const file = await this.checkedFile(segments);
    const log = this.logs.get(file);
    if (!log) return;
    this.logs.delete(file);
    await log.close().catch(() => {});
  }

  /** Preserve bytes we are about to discard (torn tails, corrupt projections). Never silent. */
  async quarantine(segments: string[], bytes: Buffer, offset: number): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const name = `${stamp}__${segments.join("__")}__at-${offset}.bin`.slice(0, 127);
    const rel = ["system", "quarantine", name];
    await this.guard();
    await writeFileAtomic(this.root.join(...rel), bytes, undefined);
    return rel.join("/");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const log of this.logs.values()) await log.close().catch(() => {});
    this.logs.clear();
    await this.lock.release();
  }
}

/** Temp files are never authoritative; under the exclusive lock they are leftovers of a crash. */
async function removeTempFiles(root: string): Promise<string[]> {
  const removed: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 12) return;
    for (const d of await readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isSymbolicLink()) continue; // never follow
      if (d.isDirectory()) await walk(p, depth + 1);
      else if (d.isFile() && d.name.startsWith(TEMP_PREFIX)) {
        await unlink(p);
        removed.push(path.relative(root, p));
      }
    }
  }
  await walk(root, 0);
  return removed;
}
