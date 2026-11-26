import { createHash } from "node:crypto";
import { lstat, open, readFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import type { CrashHook } from "./crash";
import { StoreError } from "./errors";
import { fsyncDir, writeAll } from "./fsutil";

/**
 * Line format (valid JSONL, byte-exact checksum):
 *
 *   {"seq":<n>,"sha256":"<hex of data bytes>","data":<json>}\n
 *
 * The checksum covers the exact serialized `data` bytes, so verification never
 * depends on re-serialization. `seq` starts at 1 and increases by exactly 1.
 */
const LINE = /^\{"seq":(\d{1,15}),"sha256":"([0-9a-f]{64})","data":(.*)\}$/s;

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

export function encodeLine(seq: number, data: unknown): string {
  const json = JSON.stringify(data);
  return `{"seq":${seq},"sha256":"${sha256(json)}","data":${json}}\n`;
}

export interface LogRecord<T> {
  seq: number;
  data: T;
  /** Byte offset of this record's line, for diagnostics. */
  offset: number;
}

export interface LogRecovery {
  /** A torn, unacknowledged tail was cut off and preserved at `quarantinedTo`. */
  truncatedBytes: number;
  quarantinedTo: string | null;
}

export interface LogOptions<T> {
  schema: z.ZodType<T>;
  maxRecordBytes: number;
  maxLogBytes: number;
  /** Writes torn bytes somewhere durable before they are cut off. Returns the path. */
  quarantine: (bytes: Buffer, info: { file: string; offset: number }) => Promise<string>;
  /** Called before each mutation: fencing check for the writer lock. */
  beforeWrite: () => Promise<void>;
  /** Extra semantic check for each record, e.g. that envelope.seq matches. */
  check?: (rec: LogRecord<T>) => void;
  crash?: CrashHook | undefined;
}

function corrupt(file: string, offset: number, lineNo: number, why: string): StoreError {
  return new StoreError("CORRUPT_LOG", `${why} at line ${lineNo}`, { file, offset, line: lineNo });
}

/**
 * Append-only, checksummed JSONL log for one stream. Owned by the single
 * writer; all appends to one log are serialized by the caller (KeyedMutex).
 *
 * Recovery rules on open (deterministic, no silent repair):
 *  - bytes after the last newline are a torn write that was never
 *    acknowledged (ack happens after fsync of the full line). They are
 *    quarantined and truncated.
 *  - a trailing run of NUL bytes (seen after power loss on some filesystems)
 *    is treated the same way.
 *  - any complete line that fails checksum, parse, schema or sequence checks
 *    is corruption: the log refuses to open. An operator restores from backup.
 */
export class AppendLog<T> {
  private poisoned = false;

  private constructor(
    readonly file: string,
    private fh: FileHandle,
    private size: number,
    private readonly records: LogRecord<T>[],
    private readonly opts: LogOptions<T>,
  ) {}

  get lastSeq(): number {
    return this.records.length === 0 ? 0 : this.records[this.records.length - 1]!.seq;
  }

  get byteSize(): number {
    return this.size;
  }

  static async open<T>(file: string, opts: LogOptions<T>, create: boolean): Promise<{ log: AppendLog<T>; recovery: LogRecovery }> {
    const st = await lstat(file).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (st?.isSymbolicLink()) throw new StoreError("UNSAFE_PATH", "log is a symlink", { file });
    if (st && !st.isFile()) throw new StoreError("UNSAFE_PATH", "log is not a regular file", { file });
    if (!st) {
      if (!create) throw new StoreError("NOT_FOUND", "log does not exist", { file });
      await opts.beforeWrite();
      const fh = await open(file, "wx", 0o600);
      await fh.sync();
      await fsyncDir(path.dirname(file));
      return { log: new AppendLog<T>(file, fh, 0, [], opts), recovery: { truncatedBytes: 0, quarantinedTo: null } };
    }
    if (st.size > opts.maxLogBytes) throw new StoreError("TOO_LARGE", "log exceeds size limit", { file, size: st.size });

    const buf = await readFile(file);
    const { records, goodBytes } = AppendLog.scan(file, buf, opts);
    let recovery: LogRecovery = { truncatedBytes: 0, quarantinedTo: null };
    const fh = await open(file, "r+");
    if (goodBytes < buf.byteLength) {
      await opts.beforeWrite();
      const torn = buf.subarray(goodBytes);
      const quarantinedTo = await opts.quarantine(Buffer.from(torn), { file, offset: goodBytes });
      await fh.truncate(goodBytes);
      await fh.sync();
      recovery = { truncatedBytes: torn.byteLength, quarantinedTo };
    }
    return { log: new AppendLog<T>(file, fh, goodBytes, records, opts), recovery };
  }

  private static scan<T>(file: string, buf: Buffer, opts: LogOptions<T>): { records: LogRecord<T>[]; goodBytes: number } {
    const records: LogRecord<T>[] = [];
    let offset = 0;
    let lineNo = 0;
    while (offset < buf.byteLength) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) break; // torn tail
      lineNo++;
      const lineBuf = buf.subarray(offset, nl);
      if (lineBuf.every((b) => b === 0) && buf.subarray(offset).every((b) => b === 0 || b === 0x0a)) break; // NUL tail
      const line = lineBuf.toString("utf8");
      const m = LINE.exec(line);
      if (!m) throw corrupt(file, offset, lineNo, "malformed record");
      const [, seqStr, sum, json] = m as unknown as [string, string, string, string];
      if (sha256(json) !== sum) throw corrupt(file, offset, lineNo, "checksum mismatch");
      const seq = Number(seqStr);
      if (seq !== records.length + 1) throw corrupt(file, offset, lineNo, `sequence gap (expected ${records.length + 1}, got ${seq})`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        throw corrupt(file, offset, lineNo, "invalid JSON");
      }
      const res = opts.schema.safeParse(parsed);
      if (!res.success) throw corrupt(file, offset, lineNo, "record does not match schema");
      const rec: LogRecord<T> = { seq, data: res.data, offset };
      try {
        opts.check?.(rec);
      } catch (e) {
        throw corrupt(file, offset, lineNo, e instanceof Error ? e.message : "record check failed");
      }
      records.push(rec);
      offset = nl + 1;
    }
    return { records, goodBytes: offset };
  }

  /** Records with seq > afterSeq, in order. */
  read(afterSeq = 0, limit = Number.MAX_SAFE_INTEGER): LogRecord<T>[] {
    if (afterSeq < 0) afterSeq = 0;
    return this.records.slice(afterSeq, afterSeq + limit);
  }

  all(): readonly LogRecord<T>[] {
    return this.records;
  }

  /**
   * Append one record. `build` receives the seq it will get. Resolves only
   * after the record is fsynced: that is the acknowledgement point.
   */
  async append(build: (seq: number) => T): Promise<LogRecord<T>> {
    if (this.poisoned) throw new StoreError("POISONED", "log is poisoned after a failed write; reopen the store", { file: this.file });
    await this.opts.beforeWrite();
    const seq = this.lastSeq + 1;
    const candidate = build(seq);
    const res = this.opts.schema.safeParse(candidate);
    if (!res.success) throw new StoreError("VALIDATION", "record does not match schema", { issues: res.error.issues.slice(0, 5) });
    const rec: LogRecord<T> = { seq, data: res.data, offset: this.size };
    this.opts.check?.(rec);
    const line = Buffer.from(encodeLine(seq, res.data), "utf8");
    if (line.byteLength > this.opts.maxRecordBytes) throw new StoreError("TOO_LARGE", "record exceeds size limit", { bytes: line.byteLength });
    if (this.size + line.byteLength > this.opts.maxLogBytes) throw new StoreError("TOO_LARGE", "log would exceed size limit", { file: this.file });

    try {
      if (this.opts.crash) {
        const half = Math.floor(line.byteLength / 2);
        await writeAll(this.fh, line.subarray(0, half), this.size);
        this.opts.crash("log:mid-write");
        await writeAll(this.fh, line.subarray(half), this.size + half);
      } else {
        await writeAll(this.fh, line, this.size);
      }
      this.opts.crash?.("log:after-write");
      await this.fh.datasync();
    } catch (e) {
      // Restore the known-good length so the next append does not land after garbage.
      try {
        await this.fh.truncate(this.size);
        await this.fh.datasync();
      } catch {
        this.poisoned = true;
      }
      throw e;
    }
    this.size += line.byteLength;
    this.records.push(rec);
    this.opts.crash?.("log:after-fsync");
    return rec;
  }

  async close(): Promise<void> {
    await this.fh.close();
  }
}
