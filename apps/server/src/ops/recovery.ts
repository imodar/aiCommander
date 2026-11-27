import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type ActorRef,
  AppliedRestore,
  BackupId,
  BackupManifest,
  type BackupPolicy,
  type BackupSummary,
  type CheckpointInfo,
  EventEnvelope,
  nowTimestamp,
  PendingRestore,
  type RestoreDryRun,
  SecurityEvent,
  type StorageHealth,
  type VerificationResult,
} from "@aicommander/contracts";
import { CommanderStore, FileStore, fsyncDir } from "@aicommander/filestore";
import type { z } from "zod";

/*
 * Backups, verification and restore for the file store.
 *
 * Backup = a copy of every authoritative file (event logs, documents, the
 * security log, controls and the endpoint registry) taken while holding the
 * same per-entity mutexes the store uses, so each log is copied between two
 * appends and never half-written. Projections are copied too but are only
 * caches: the store rebuilds them on open. Every file is listed in
 * manifest.json with its SHA-256.
 *
 * Restore never swaps data under the running server. It is staged (after a
 * full dry-run that opens a copy of the backup as a store) and applied at the
 * next start, before the store opens: the current data is moved aside to
 * system/restore-previous/<time>/, never deleted.
 */

const MANIFEST = "manifest.json";
const PENDING = ["system", "controls", "restore-pending.json"];
const LAST_RESTORE = ["system", "controls", "last-restore.json"];
/** Top-level entries (relative to the data root) a backup contains. */
const BACKED_UP = ["projects", "system/audit", "system/controls", "system/endpoints.json", "settings"];
/**
 * Entries that older backups do not have. A restore replaces one only when the backup holds it, so
 * restoring an older backup never empties the owner's accounts, GitHub bindings, MCP servers,
 * monitored servers or runtime choices. (The MCP OAuth grants in system/mcp are deliberately not
 * backed up: a restore must never bring back a grant that was revoked since.)
 */
const ONLY_IF_IN_BACKUP = new Set(["settings"]);

type BackupBy = z.infer<typeof BackupManifest>["reason"];

export interface RecoveryOptions {
  dataRoot: string;
  backupRoot: string;
  keep: number;
  intervalHours: number;
  allowUntrustedFilesystem: boolean;
  now?: () => number;
}

export function defaultBackupRoot(dataRoot: string): string {
  return `${path.resolve(dataRoot)}-backups`;
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function walkFiles(root: string, rel: string, out: string[], depth = 0): Promise<void> {
  if (depth > 12) return;
  const abs = path.join(root, rel);
  const st = await lstat(abs).catch(() => null);
  if (!st || st.isSymbolicLink()) return;
  if (st.isFile()) {
    if (!path.basename(rel).startsWith(".tmp.")) out.push(rel);
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of (await readdir(abs)).sort()) await walkFiles(root, path.join(rel, name), out, depth + 1);
}

async function writeDurable(file: string, data: Buffer): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const fh = await open(file, "wx", 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

function backupStamp(t: number): string {
  return `bkp-${new Date(t).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")}`;
}

// ---- log verification (read-only, never repairs) -------------------------------

const LINE = /^\{"seq":(\d{1,15}),"sha256":"([0-9a-f]{64})","data":(.*)\}$/s;

export async function verifyLogFile(abs: string, rel: string, schema: z.ZodType<unknown> | null): Promise<{ records: number; bytes: number; problems: VerificationResult["problems"] }> {
  const buf = await readFile(abs);
  const problems: VerificationResult["problems"] = [];
  const text = buf.toString("utf8");
  const lines = text.split("\n");
  // A final segment without a newline is an append in flight (or a torn tail the next open quarantines).
  const complete = lines.slice(0, -1);
  let expect = 1;
  for (let i = 0; i < complete.length; i++) {
    const line = complete[i]!;
    const m = LINE.exec(line);
    if (!m) {
      problems.push({ file: rel, line: i + 1, problem: "malformed line" });
      break;
    }
    const seq = Number(m[1]);
    if (seq !== expect) problems.push({ file: rel, line: i + 1, problem: `sequence ${seq}, expected ${expect}` });
    expect = seq + 1;
    if (createHash("sha256").update(m[3]!, "utf8").digest("hex") !== m[2]) {
      problems.push({ file: rel, line: i + 1, problem: "checksum mismatch" });
      continue;
    }
    if (schema) {
      let data: unknown;
      try {
        data = JSON.parse(m[3]!);
      } catch {
        problems.push({ file: rel, line: i + 1, problem: "invalid JSON" });
        continue;
      }
      if (!schema.safeParse(data).success) problems.push({ file: rel, line: i + 1, problem: "record does not match schema" });
    }
    if (problems.length > 50) break;
  }
  return { records: complete.length, bytes: buf.byteLength, problems };
}

// ---- service ------------------------------------------------------------------

export class RecoveryService {
  readonly openedAt = nowTimestamp();
  private lastVerification: VerificationResult | null = null;
  private readonly checks = new Map<string, { at: string; ok: boolean; detail: string }>();
  private timer: NodeJS.Timeout | null = null;
  private nextAt: number | null = null;
  private running: Promise<unknown> | null = null;
  private readonly now: () => number;

  constructor(
    private readonly store: CommanderStore,
    readonly opts: RecoveryOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  get verification(): VerificationResult | null {
    return this.lastVerification;
  }

  policy(): BackupPolicy {
    return { root: this.opts.backupRoot, keep: this.opts.keep, intervalHours: this.opts.intervalHours, nextScheduledAt: this.nextAt ? new Date(this.nextAt).toISOString() : null };
  }

  /** Runs `fn` alone: backups, dry-runs and verifications never overlap. */
  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    while (this.running) await this.running.catch(() => {});
    const p = fn();
    this.running = p;
    try {
      return await p;
    } finally {
      this.running = null;
    }
  }

  // ---- storage health ----

  async storageHealth(): Promise<StorageHealth> {
    const root = this.store.files.root.root;
    const fs = await statfs(root).catch(() => null);
    const r = this.store.report;
    const lock = this.store.files.lockInfo;
    const quarantine = await readdir(path.join(root, "system", "quarantine")).catch(() => []);
    const logs: string[] = [];
    await walkFiles(root, "projects", logs);
    let logBytes = 0;
    let logFiles = 0;
    for (const f of logs) {
      if (!f.endsWith(".jsonl")) continue;
      logFiles++;
      logBytes += (await stat(path.join(root, f)).catch(() => ({ size: 0 }))).size;
    }
    const projects = await this.store.listProjects();
    let sessions = 0;
    for (const p of projects) sessions += (await this.store.listSessions(p.id)).length;
    return {
      dataRoot: root,
      filesystem: r.filesystem ? { type: r.filesystem.fstype, trusted: r.filesystem.trusted } : null,
      freeBytes: fs ? fs.bavail * fs.bsize : null,
      totalBytes: fs ? fs.blocks * fs.bsize : null,
      lock: lock ? { pid: lock.pid, hostname: lock.hostname, startedAt: lock.startedAt, generation: lock.generation } : null,
      openedAt: this.openedAt,
      startupRecovery: {
        logsTruncated: r.logsTruncated.length,
        projectionsRebuilt: r.projectionsRebuilt.length,
        incompleteCreates: r.incompleteCreates.length,
        tempFilesRemoved: r.tempFilesRemoved.length,
      },
      quarantinedFiles: quarantine.filter((n) => !n.startsWith(".")).length,
      projects: projects.length,
      sessions,
      logFiles,
      logBytes,
    };
  }

  /** Re-reads every log on disk and checks line format, checksums, sequence and schema. Read-only. */
  verify(): Promise<VerificationResult> {
    return this.exclusive(async () => {
      const t0 = performance.now();
      const root = this.store.files.root.root;
      const files: string[] = [];
      await walkFiles(root, "projects", files);
      await walkFiles(root, path.join("system", "audit"), files);
      const res: VerificationResult = { at: nowTimestamp(new Date(this.now())), ok: true, filesChecked: 0, recordsChecked: 0, bytesChecked: 0, problems: [], durationMs: 0 };
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const schema = f.startsWith("system") ? SecurityEvent : EventEnvelope;
        const r = await verifyLogFile(path.join(root, f), f, schema as z.ZodType<unknown>);
        res.filesChecked++;
        res.recordsChecked += r.records;
        res.bytesChecked += r.bytes;
        res.problems.push(...r.problems);
      }
      res.problems = res.problems.slice(0, 200);
      res.ok = res.problems.length === 0;
      res.durationMs = Math.round(performance.now() - t0);
      this.lastVerification = res;
      return res;
    });
  }

  // ---- backups ----

  private backupDir(id: string): string {
    if (!BackupId.safeParse(id).success) throw Object.assign(new Error("invalid backup id"), { code: "INVALID_ID" });
    return path.join(this.opts.backupRoot, id);
  }

  private async ensureRoot(): Promise<void> {
    await mkdir(this.opts.backupRoot, { recursive: true, mode: 0o700 });
    const st = await lstat(this.opts.backupRoot);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("backup root is not a directory");
    if ((st.mode & 0o077) !== 0) throw new Error(`backup root ${this.opts.backupRoot} must not be accessible by group/others (chmod 700)`);
  }

  async readManifest(id: string): Promise<BackupManifest | null> {
    const dir = this.backupDir(id);
    const raw = await readFile(path.join(dir, MANIFEST), "utf8").catch(() => null);
    if (raw === null) return null;
    const parsed = BackupManifest.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.id === id ? parsed.data : null;
  }

  async list(): Promise<BackupSummary[]> {
    const names = await readdir(this.opts.backupRoot).catch(() => [] as string[]);
    const out: BackupSummary[] = [];
    for (const n of names) {
      if (!BackupId.safeParse(n).success) continue;
      const m = await this.readManifest(n).catch(() => null);
      if (!m) continue;
      out.push({ id: m.id, createdAt: m.createdAt, createdBy: m.createdBy, reason: m.reason, projects: m.projects, sessions: m.sessions, files: m.files.length, totalBytes: m.totalBytes, lastCheck: this.checks.get(m.id) ?? null });
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  create(actor: ActorRef, reason: BackupBy = "manual"): Promise<BackupSummary> {
    return this.exclusive(() => this.createLocked(actor, reason));
  }

  private async createLocked(actor: ActorRef, reason: BackupBy): Promise<BackupSummary> {
    await this.ensureRoot();
    const t = this.now();
    let id = backupStamp(t);
    for (let n = 1; await lstat(path.join(this.opts.backupRoot, id)).catch(() => null); n++) id = `${backupStamp(t)}-${n}`;
    const tmp = path.join(this.opts.backupRoot, `.tmp-${id}-${randomBytes(4).toString("hex")}`);
    await mkdir(tmp, { mode: 0o700 });
    const files: BackupManifest["files"] = [];
    const root = this.store.files.root.root;
    const mutex = this.store.files.mutex;
    const copy = async (rel: string) => {
      const list: string[] = [];
      await walkFiles(root, rel, list);
      for (const f of list) {
        const buf = await readFile(path.join(root, f));
        await writeDurable(path.join(tmp, f), buf);
        files.push({ path: f.split(path.sep).join("/"), bytes: buf.byteLength, sha256: sha256(buf) });
      }
    };
    try {
      const projects = await this.store.listProjects();
      let sessions = 0;
      for (const p of projects) {
        // Same lock order as the store: project, then each session.
        await mutex.run(`project:${p.id}`, async () => {
          for (const entry of await readdir(path.join(root, "projects", p.id)).catch(() => [] as string[])) {
            if (entry !== "sessions") await copy(path.join("projects", p.id, entry));
          }
          for (const sid of await readdir(path.join(root, "projects", p.id, "sessions")).catch(() => [] as string[])) {
            sessions++;
            await mutex.run(`session:${sid}`, () => copy(path.join("projects", p.id, "sessions", sid)));
          }
        });
      }
      await mutex.run("security-log", () => copy(path.join("system", "audit")));
      await copy(path.join("system", "controls"));
      await mutex.run("endpoints", () => copy(path.join("system", "endpoints.json")));
      // Owner settings (account metadata, GitHub bindings, MCP servers, monitored servers, runtime
      // choices). Each file is replaced atomically, so a copy reads one whole version. Secrets live
      // in the secret store outside the data root and are not part of a backup.
      await copy("settings");
      const manifest: BackupManifest = {
        schemaVersion: 1,
        id,
        createdAt: nowTimestamp(new Date(t)),
        createdBy: actor,
        reason,
        projects: projects.length,
        sessions,
        files,
        totalBytes: files.reduce((s, f) => s + f.bytes, 0),
      };
      await writeDurable(path.join(tmp, MANIFEST), Buffer.from(JSON.stringify(BackupManifest.parse(manifest), null, 2) + "\n"));
      await fsyncDir(tmp);
      await rename(tmp, path.join(this.opts.backupRoot, id));
      await fsyncDir(this.opts.backupRoot);
      await this.prune(id);
      return { id, createdAt: manifest.createdAt, createdBy: actor, reason, projects: manifest.projects, sessions, files: files.length, totalBytes: manifest.totalBytes, lastCheck: null };
    } catch (e) {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }

  /** Keeps the newest `keep` backups. Never removes `justMade`. */
  private async prune(justMade: string): Promise<void> {
    const all = await this.list();
    for (const b of all.slice(this.opts.keep)) {
      if (b.id === justMade) continue;
      await rm(this.backupDir(b.id), { recursive: true, force: true });
      this.checks.delete(b.id);
    }
  }

  async remove(id: string): Promise<boolean> {
    const pending = await this.pending();
    if (pending?.backupId === id) throw Object.assign(new Error("this backup is staged for restore; cancel the restore first"), { code: "CONFLICT" });
    if (!(await this.readManifest(id))) return false;
    await this.exclusive(() => rm(this.backupDir(id), { recursive: true, force: true }));
    this.checks.delete(id);
    return true;
  }

  /** Checks every checksum, then opens a copy of the backup as a store (full verification + replay). */
  dryRun(id: string): Promise<RestoreDryRun> {
    return this.exclusive(() => this.dryRunLocked(id));
  }

  private async dryRunLocked(id: string): Promise<RestoreDryRun> {
    const at = nowTimestamp(new Date(this.now()));
    const res: RestoreDryRun = { backupId: id, at, ok: false, checksumsOk: false, filesChecked: 0, projects: null, sessions: null, messages: null, problems: [] };
    const m = await this.readManifest(id);
    if (!m) {
      res.problems.push("manifest missing or invalid");
      this.checks.set(id, { at, ok: false, detail: res.problems[0]! });
      return res;
    }
    const dir = this.backupDir(id);
    const present: string[] = [];
    await walkFiles(dir, "", present);
    const listed = new Set(m.files.map((f) => f.path));
    for (const p of present) {
      const posix = p.split(path.sep).join("/");
      if (posix !== MANIFEST && !listed.has(posix)) res.problems.push(`unlisted file ${posix}`);
    }
    for (const f of m.files) {
      if (f.path.includes("..") || path.isAbsolute(f.path)) {
        res.problems.push(`unsafe path ${f.path}`);
        continue;
      }
      const buf = await readFile(path.join(dir, f.path)).catch(() => null);
      res.filesChecked++;
      if (!buf) res.problems.push(`missing ${f.path}`);
      else if (buf.byteLength !== f.bytes || sha256(buf) !== f.sha256) res.problems.push(`checksum mismatch ${f.path}`);
    }
    res.checksumsOk = res.problems.length === 0;
    if (res.checksumsOk) {
      const tmp = path.join(this.opts.backupRoot, `.dryrun-${randomBytes(6).toString("hex")}`);
      try {
        await mkdir(tmp, { mode: 0o700 });
        for (const f of m.files) await writeDurable(path.join(tmp, f.path), await readFile(path.join(dir, f.path)));
        const s = await CommanderStore.open(tmp, { filesystemPolicy: this.opts.allowUntrustedFilesystem ? "allow-untrusted-for-tests" : "require-trusted" });
        try {
          const projects = await s.listProjects();
          let sessions = 0;
          let messages = 0;
          for (const p of projects) {
            for (const ss of await s.listSessions(p.id)) {
              sessions++;
              messages += ss.messageCount;
            }
          }
          res.projects = projects.length;
          res.sessions = sessions;
          res.messages = messages;
          if (s.report.logsTruncated.length) res.problems.push(`${s.report.logsTruncated.length} log(s) had torn tails`);
        } finally {
          await s.close();
        }
      } catch (e) {
        res.problems.push(`opening the backup as a store failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
    }
    res.ok = res.problems.length === 0;
    this.checks.set(id, { at, ok: res.ok, detail: res.ok ? `${res.projects} project(s), ${res.sessions} session(s), ${res.messages} message(s)` : res.problems.slice(0, 3).join("; ") });
    return res;
  }

  // ---- restore staging ----

  async pending(): Promise<PendingRestore | null> {
    return this.store.files.readJson(PENDING, PendingRestore).catch(() => null);
  }

  async lastApplied(): Promise<AppliedRestore | null> {
    return this.store.files.readJson(LAST_RESTORE, AppliedRestore).catch(() => null);
  }

  /** Dry-runs the backup, then records it to be applied at the next start. */
  async stage(id: string, actor: ActorRef): Promise<{ dryRun: RestoreDryRun; pending: PendingRestore | null }> {
    const dryRun = await this.dryRun(id);
    if (!dryRun.ok) return { dryRun, pending: null };
    const pending: PendingRestore = { schemaVersion: 1, backupId: BackupId.parse(id), stagedAt: nowTimestamp(new Date(this.now())), stagedBy: actor };
    await this.store.files.writeJson(PENDING, PendingRestore, pending);
    return { dryRun, pending };
  }

  async cancel(): Promise<boolean> {
    const p = await this.pending();
    if (!p) return false;
    await rm(this.store.files.root.join(...PENDING), { force: true });
    return true;
  }

  // ---- checkpoints ----

  async checkpoints(): Promise<CheckpointInfo[]> {
    const root = this.store.files.root.root;
    const out: CheckpointInfo[] = [];
    for (const p of await this.store.listProjects()) {
      const dir = path.join(root, "projects", p.id, "checkpoints");
      const documents: CheckpointInfo["documents"] = [];
      for (const n of (await readdir(dir).catch(() => [] as string[])).sort()) {
        if (!n.endsWith(".md")) continue;
        const st = await lstat(path.join(dir, n)).catch(() => null);
        if (st?.isFile()) documents.push({ name: n, bytes: st.size, modifiedAt: st.mtime.toISOString() });
      }
      const unresolved = await this.store.unresolvedOperations(p.id);
      out.push({
        projectId: p.id,
        projectName: p.name,
        documents,
        unresolvedOperations: unresolved.map((u) => ({ operationId: u.intent.payload.operationId, action: u.intent.payload.action, startedAt: u.intent.occurredAt, outcome: u.outcome === "unknown" ? "unknown" : "pending", actor: u.intent.actor })),
      });
    }
    return out;
  }

  // ---- schedule ----

  startSchedule(actor: ActorRef, onResult: (r: { ok: true; backup: BackupSummary } | { ok: false; error: unknown }) => void): void {
    if (this.opts.intervalHours <= 0 || this.timer) return;
    const every = this.opts.intervalHours * 3_600_000;
    const arm = async () => {
      const last = (await this.list().catch(() => []))[0];
      const due = last ? Math.max(this.now() + 60_000, Date.parse(last.createdAt) + every) : this.now() + 60_000;
      this.nextAt = due;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.create(actor, "scheduled").then(
          (backup) => onResult({ ok: true, backup }),
          (error: unknown) => onResult({ ok: false, error }),
        ).finally(() => void arm());
      }, Math.min(due - this.now(), 2 ** 31 - 1));
      this.timer.unref();
    };
    void arm();
  }

  stopSchedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextAt = null;
  }
}

/**
 * Applies a staged restore. Runs at startup BEFORE CommanderStore.open, under
 * the writer lock. Returns what was applied, or null when nothing was staged.
 * Refuses (throws) when the backup fails its checksums; the staged marker
 * stays so the operator sees why the server did not start.
 */
export async function applyPendingRestore(dataRoot: string, backupRoot: string, opts: { allowUntrustedFilesystem: boolean }): Promise<AppliedRestore | null> {
  const files = await FileStore.open(dataRoot, { filesystemPolicy: opts.allowUntrustedFilesystem ? "allow-untrusted-for-tests" : "require-trusted" });
  try {
    const pending = await files.readJson(PENDING, PendingRestore);
    if (!pending) return null;
    const dir = path.join(backupRoot, pending.backupId);
    const raw = await readFile(path.join(dir, MANIFEST), "utf8");
    const m = BackupManifest.parse(JSON.parse(raw));
    if (m.id !== pending.backupId) throw new Error("staged backup manifest does not match its id");
    const contents = new Map<string, Buffer>();
    for (const f of m.files) {
      if (f.path.includes("..") || path.isAbsolute(f.path) || !BACKED_UP.some((b) => f.path === b || f.path.startsWith(`${b}/`))) throw new Error(`unsafe path in backup: ${f.path}`);
      const buf = await readFile(path.join(dir, f.path));
      if (buf.byteLength !== f.bytes || sha256(buf) !== f.sha256) throw new Error(`backup ${m.id} failed its checksum for ${f.path}; restore not applied`);
      contents.set(f.path, buf);
    }
    const root = files.root.root;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const aside = path.join(root, "system", "restore-previous", stamp);
    await mkdir(aside, { recursive: true, mode: 0o700 });
    for (const rel of BACKED_UP) {
      if (ONLY_IF_IN_BACKUP.has(rel) && ![...contents.keys()].some((f) => f.startsWith(`${rel}/`))) continue;
      const from = path.join(root, rel);
      if (!(await lstat(from).catch(() => null))) continue;
      const to = path.join(aside, rel);
      await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      await rename(from, to);
    }
    await fsyncDir(path.join(root, "system"));
    for (const [rel, buf] of contents) await writeDurable(path.join(root, rel), buf);
    // The staged marker moved aside with system/controls; the backup's own controls never hold one.
    await rm(path.join(root, ...PENDING), { force: true });
    const applied: AppliedRestore = { schemaVersion: 1, backupId: m.id, appliedAt: nowTimestamp(), previousDataKeptAt: path.relative(root, aside) };
    await mkdir(path.join(root, "system", "controls"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(root, ...LAST_RESTORE), JSON.stringify(applied, null, 2) + "\n", { mode: 0o600 });
    await fsyncDir(path.join(root, "system", "controls"));
    return applied;
  } finally {
    await files.close();
  }
}
