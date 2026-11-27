import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ActorRef,
  BrainIndex,
  type BrainDocKind,
  type BrainDocMeta,
  type BrainDocument,
  nowTimestamp,
  type Project,
  type SourceRef,
} from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { HttpError } from "../http/errors";
import { redactSecrets } from "./redact";

/*
 * Read-only import of a project's instruction Markdown (CLAUDE.md, AGENTS.md,
 * .claude/{agents,rules,skills,commands}/...). The source is never written,
 * never executed, and no git command is run (git config can carry hooks or
 * fsmonitor commands). We store a snapshot per file with the source path,
 * the original SHA-256 and the commit read from .git, and a manifest that is
 * written last as the commit point of the import.
 */

export const IMPORT_LIMITS = {
  maxDepth: 8,
  maxFiles: 1000,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
  maxEntriesVisited: 100_000,
};

const SKIP_DIRS = new Set([".git", "node_modules", "vendor", "dist", "build", "coverage", ".next", ".cache", ".venv", "__pycache__"]);
const ROOT_FILES = new Set(["CLAUDE.md", "AGENTS.md"]);

/** Which files are instruction documents, and what kind. null = not imported. */
export function classify(rel: string): BrainDocKind | null {
  const parts = rel.split("/");
  const base = parts[parts.length - 1]!;
  if (!base.endsWith(".md")) return null;
  // A worktree under .claude/worktrees is a whole other checkout, not this project's instructions.
  if (parts.some((p, i) => p === ".claude" && parts[i + 1] === "worktrees")) return null;
  if (ROOT_FILES.has(base)) return "root-instructions";
  const ci = parts.indexOf(".claude");
  if (ci < 0) return null;
  const sub = parts[ci + 1];
  // Notes directly in .claude (README.md, loop.md), output styles, routines and workflows.
  if (parts.length === ci + 2) return "other";
  if (sub === "output-styles" || sub === "routines" || sub === "workflows") return "other";
  if (sub === "agents") return "agent";
  if (sub === "rules") return "rule";
  if (sub === "skills") return "skill";
  if (sub === "commands") return "command";
  return null;
}

function sha256(b: Buffer | string): string {
  return createHash("sha256").update(b).digest("hex");
}

function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Resolves a workspace SourceRef to a real directory inside an allowed import root. */
export async function resolveSource(ref: SourceRef, importRoots: string[]): Promise<string> {
  if (ref.kind !== "workspace") {
    throw new HttpError(400, "unsupported", "only workspace sources (a mounted read-only checkout) can be imported; git URLs are not fetched");
  }
  if (importRoots.length === 0) throw new HttpError(403, "forbidden", "brain import is disabled: no AICOMMANDER_IMPORT_ROOTS configured");
  const raw = ref.uri.startsWith("file://") ? fileURLToPath(ref.uri) : ref.uri;
  if (!path.isAbsolute(raw)) throw new HttpError(400, "invalid_input", "workspace source must be an absolute path");
  let real: string;
  try {
    real = await realpath(raw);
  } catch {
    throw new HttpError(404, "not_found", "workspace source path does not exist");
  }
  for (const r of importRoots) {
    const rr = await realpath(r).catch(() => null);
    if (rr && isInside(rr, real)) {
      if (!(await lstat(real)).isDirectory()) throw new HttpError(400, "invalid_input", "workspace source is not a directory");
      return real;
    }
  }
  throw new HttpError(403, "forbidden", "workspace source is outside the allowed import roots");
}

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Reads HEAD without running git. Returns nulls when unknown. */
export async function readGitHead(root: string): Promise<{ commit: string | null; branch: string | null }> {
  const unknown = { commit: null, branch: null };
  const gitDir = path.join(root, ".git");
  const st = await lstat(gitDir).catch(() => null);
  if (!st?.isDirectory()) return unknown; // worktrees/submodules (".git" file) are reported as unknown
  // Every read goes through the same descriptor check as documents: a symlinked
  // HEAD, refs/heads directory or packed-refs must not pull a file from outside.
  const read = async (p: string, maxBytes: number) => {
    const res = await readContained(gitDir, p, maxBytes);
    return typeof res === "string" ? null : res.toString("utf8");
  };
  const head = (await read(path.join(gitDir, "HEAD"), 4096))?.trim();
  if (!head) return unknown;
  if (SHA_RE.test(head)) return { commit: head, branch: null };
  const m = /^ref: (refs\/[A-Za-z0-9._\/-]{1,240})$/.exec(head);
  if (!m || m[1]!.includes("..")) return unknown;
  const ref = m[1]!;
  const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
  const loose = (await read(path.join(gitDir, ...ref.split("/")), 4096))?.trim();
  if (loose && SHA_RE.test(loose)) return { commit: loose, branch };
  const packed = await read(path.join(gitDir, "packed-refs"), 4 * 1024 * 1024);
  for (const line of packed?.split("\n") ?? []) {
    const [sha, name] = line.split(" ");
    if (name === ref && sha && SHA_RE.test(sha)) return { commit: sha, branch };
  }
  return { commit: null, branch };
}

type Skip = BrainIndex["skipped"][number];

/** Opens without following symlinks, then confirms via /proc that the fd is really inside root. */
async function readContained(root: string, abs: string, maxBytes: number): Promise<Buffer | Skip["reason"]> {
  let fh;
  try {
    fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ELOOP" ? "symlink" : "unreadable";
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return "not_regular_file";
    if (st.size > maxBytes) return "too_large";
    // Linux: the descriptor's real path. Elsewhere: the path's realpath (racy, best effort).
    const real =
      process.platform === "linux"
        ? await readlink(`/proc/self/fd/${fh.fd}`).catch(() => null)
        : await realpath(abs).catch(() => null);
    if (!real || !isInside(root, real)) return "symlink";
    const buf = Buffer.alloc(st.size);
    const { bytesRead } = await fh.read(buf, 0, st.size, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export interface ScannedDoc {
  path: string;
  kind: BrainDocKind;
  bytes: Buffer;
}

/** Walks the source tree read-only and returns the instruction files found. */
export async function scanSource(root: string, limits = IMPORT_LIMITS): Promise<{ docs: ScannedDoc[]; skipped: Skip[] }> {
  const docs: ScannedDoc[] = [];
  const skipped: Skip[] = [];
  let visited = 0;
  let total = 0;
  const walk = async (relDir: string, depth: number): Promise<void> => {
    if (depth > limits.maxDepth) return;
    const entries = await readdir(path.join(root, relDir), { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (++visited > limits.maxEntriesVisited) return;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) {
        if (classify(rel)) skipped.push({ path: rel, reason: "symlink" });
        continue;
      }
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        if (ent.name.startsWith(".") && ent.name !== ".claude") continue;
        await walk(rel, depth + 1);
        continue;
      }
      const kind = classify(rel);
      if (!kind) continue;
      if (!ent.isFile()) {
        skipped.push({ path: rel, reason: "not_regular_file" });
        continue;
      }
      if (docs.length >= limits.maxFiles || total >= limits.maxTotalBytes) {
        skipped.push({ path: rel, reason: "limit_reached" });
        continue;
      }
      const res = await readContained(root, path.join(root, rel), limits.maxFileBytes);
      if (typeof res === "string") {
        skipped.push({ path: rel, reason: res });
        continue;
      }
      if (total + res.length > limits.maxTotalBytes) {
        skipped.push({ path: rel, reason: "limit_reached" });
        continue;
      }
      total += res.length;
      docs.push({ path: rel, kind, bytes: res });
    }
  };
  await walk("", 0);
  return { docs, skipped };
}

const MANIFEST = (p: Project["id"]) => ["projects", p, "brain", "manifest.json"];

export class BrainService {
  constructor(
    private readonly store: CommanderStore,
    private readonly importRoots: string[],
  ) {}

  /**
   * Imports a fresh snapshot, then removes document files that the new manifest no longer points at
   * (superseded snapshots). Removal runs only after the new manifest is durable, so a crash leaves
   * extra files at worst, which the next import removes.
   */
  async import(project: Project, sourceIndex: number, actor: ActorRef): Promise<{ index: BrainIndex; prunedSnapshots: number }> {
    const ref = project.sourceRefs[sourceIndex];
    if (!ref) throw new HttpError(400, "invalid_input", "project has no source at that index");
    const root = await resolveSource(ref, this.importRoots);
    const head = await readGitHead(root);
    const { docs, skipped } = await scanSource(root);
    return this.importDocs(project, { kind: ref.kind, uri: ref.uri }, head, docs, skipped, actor);
  }

  /**
   * Stores a snapshot of instruction files read from anywhere (a local checkout, or the project's
   * work location over ssh): redacted, content-addressed, with the manifest written last.
   */
  async importDocs(
    project: Project,
    source: { kind: SourceRef["kind"]; uri: string },
    head: { commit: string | null; branch: string | null },
    docs: ScannedDoc[],
    skippedIn: Skip[],
    actor: ActorRef,
  ): Promise<{ index: BrainIndex; prunedSnapshots: number }> {
    const skipped = [...skippedIn];
    return this.store.files.mutex.run(`brain-import:${project.id}`, async () => {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const documents: BrainDocMeta[] = [];
      for (const d of docs) {
        let text: string;
        try {
          text = decoder.decode(d.bytes);
        } catch {
          skipped.push({ path: d.path, reason: "not_utf8" });
          continue;
        }
        const { text: stored, count } = redactSecrets(text);
        const storedSha256 = sha256(stored);
        // Content-addressed name: a crash mid-import never changes a file the current manifest points at.
        const id = `d${sha256(`${d.path}\0${storedSha256}`).slice(0, 24)}`;
        await this.store.writeDocument(project.id, "brain", `${id}.md`, stored);
        documents.push({
          id,
          path: d.path,
          kind: d.kind,
          sourceSha256: sha256(d.bytes),
          storedSha256,
          bytes: d.bytes.length,
          redactions: count,
          applicability: "unknown",
        });
      }
      const index: BrainIndex = {
        schemaVersion: 1,
        source: { kind: source.kind, uri: source.uri.slice(0, 2048), commit: head.commit && /^[0-9a-f]{40,64}$/.test(head.commit) ? head.commit : null, branch: head.branch ? head.branch.slice(0, 256) : null },
        importedAt: nowTimestamp(),
        importedBy: actor,
        documents,
        skipped: skipped.slice(0, 2000),
      };
      await this.store.files.writeJson(MANIFEST(project.id), BrainIndex, index);
      const keep = new Set(documents.map((d) => `${d.id}.md`));
      let prunedSnapshots = 0;
      for (const name of await this.store.listDocuments(project.id, "brain")) {
        if (!/^d[0-9a-f]{24}\.md$/.test(name) || keep.has(name)) continue;
        if (await this.store.deleteDocument(project.id, "brain", name)) prunedSnapshots++;
      }
      return { index, prunedSnapshots };
    });
  }

  getIndex(projectId: Project["id"]): Promise<BrainIndex | null> {
    return this.store.files.readJson(MANIFEST(projectId), BrainIndex);
  }

  async getDocument(projectId: Project["id"], docId: string): Promise<BrainDocument | null> {
    const index = await this.getIndex(projectId);
    const meta = index?.documents.find((d) => d.id === docId);
    if (!meta) return null;
    const markdown = await this.store.readDocument(projectId, "brain", `${meta.id}.md`);
    if (markdown === null) return null;
    if (sha256(markdown) !== meta.storedSha256) throw new HttpError(500, "storage_corrupt", "stored brain document does not match its recorded hash");
    return { meta, markdown };
  }
}
