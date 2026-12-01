import type { ActorRef, ImportFromWorkspaceResult, Project, ProjectId, WorkspaceDiscovery, WorkspaceLocation } from "@aicommander/contracts";
import { shellQuote } from "@aicommander/relay";
import { type BrainService, classify, IMPORT_LIMITS, type ScannedDoc } from "../brain/importer";
import { HttpError } from "../http/errors";
import type { WorkspaceService } from "./service";

/*
 * What is already in a project's folder, read over the same ssh login (or locally),
 * without changing anything there:
 *
 *   - scan(): lists the steering files Commander can import (CLAUDE.md, AGENTS.md,
 *     .claude/{agents,skills,rules,commands}, notes in .claude), and names what
 *     stays on the server: docs/.plan/.doc and other record folders, settings,
 *     MCP config, hooks, scheduled tasks, worktrees, git branches (record/*).
 *     Only file names and sizes are read; settings and hooks are never opened.
 *   - import(paths): copies the chosen Markdown files into Commander's own store
 *     (the same snapshot as a local import: redacted, content-addressed). Each
 *     path is checked again there: a regular file, not a symlink, inside the
 *     folder, at most 512 KB. Nothing is written in the folder.
 *
 * git runs with core.fsmonitor off and with safe.directory set to this folder
 * only, so a checkout owned by another user can still be read (rev-parse,
 * symbolic-ref, for-each-ref: none of them runs repository-configured commands).
 */

const PRUNE = [".git", "node_modules", "vendor", "dist", "build", "coverage", ".next", ".cache", ".venv", "__pycache__", ".aicommander-work"];
const MAX_LIST = 3000;
const STAY_DIRS: Array<[string, string]> = [
  ["docs", "Project documents (laws, decisions, specs). The project's agents read them there."],
  [".plan", "The plan: phases and tasks."],
  [".doc", "What was done: status, handoff, journal, reviews."],
  ["archive", "Archive: context only."],
  [".delegate", "Delegation scripts."],
  [".github", "GitHub workflows."],
];
const STAY_FILES: Array<[string, string]> = [
  [".claude/settings.json", "Claude Code settings: permissions, sandbox, hooks. They apply when Claude runs in this folder."],
  [".claude/settings.local.json", "Local Claude Code settings (may hold private values: never copied)."],
  [".mcp.json", "MCP servers for this project."],
  [".claude/.mcp.json", "MCP servers (in .claude)."],
  [".claude/scheduled_tasks.json", "Scheduled tasks of the project's own sessions."],
  [".claude/launch.json", "Launch settings."],
  [".plan/config.yaml", "Limits for parallel agents."],
];

/** How an import from a work location names its source (kept in the brain manifest). */
const locationUri = (l: Exclude<WorkspaceLocation, { kind: "none" }>) => (l.kind === "ssh" ? `ssh://${l.destination}${l.port ? `:${l.port}` : ""}${l.path.startsWith("/") ? "" : "/"}${l.path}` : l.path);

const plain = (s: string, max = 300) => s.replace(/\r/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, " ").trim().slice(0, max);
const CTRL = /[\x00-\x1f\x7f]/;
const SHA = /^[0-9a-f]{40,64}$/;
type SkipReason = "symlink" | "too_large" | "not_utf8" | "not_regular_file" | "limit_reached" | "unreadable";

/**
 * g: git for read-only plumbing (rev-parse, symbolic-ref, for-each-ref), allowed on a folder owned
 * by another user. Never used for status or anything that may run filters or write the index.
 */
export function gitPrelude(): string {
  return [
    `R=$(pwd -P)`,
    `g() { LC_ALL=C git --no-optional-locks -c core.fsmonitor=false -c "safe.directory=$R" -c "safe.directory=$PWD" "$@"; }`,
    // Whether git alone would refuse this folder: then the login is not its owner.
    `if LC_ALL=C git -c core.fsmonitor=false rev-parse --git-dir 2>&1 >/dev/null | grep -q 'dubious ownership'; then echo AIC_FOREIGN; fi`,
  ].join("\n");
}

/** A path as the owner may ask for it: relative, inside, no tricks, and a file Commander imports. */
export function cleanRelPath(p: string): string | null {
  if (!p || p.length > 1024 || CTRL.test(p) || p.startsWith("/") || p.includes("\\")) return null;
  const parts = p.split("/");
  if (parts.some((x) => x === "" || x === "." || x === "..")) return null;
  return classify(p) ? p : null;
}

/** The project's own top-level instructions and .claude files are ticked; nested and archived copies are not. */
export function suggestedPath(p: string): boolean {
  if (p === "CLAUDE.md" || p === "AGENTS.md") return true;
  return p.startsWith(".claude/");
}

export class ProjectDiscovery {
  constructor(
    private readonly workspace: WorkspaceService,
    private readonly brain: BrainService,
  ) {}

  async scan(projectId: ProjectId): Promise<WorkspaceDiscovery> {
    const w = await this.workspace.get(projectId);
    const last = await this.brain.getIndex(projectId).catch(() => null);
    const lastImport = last ? { at: last.importedAt, documents: last.documents.length, commit: last.source.commit } : null;
    const empty = { found: [], stays: [], worktrees: [], git: null, truncated: false, lastImport };
    if (!w || w.location.kind === "none") return { ...empty, state: "no-location", detail: "Choose where this project's code lives first." };
    const prune = PRUNE.map((n) => `-name ${shellQuote(n)}`).join(" -o ");
    const script = [
      `cd -- ${shellQuote(w.location.path)} 2>/dev/null || { echo AIC_MISSING; exit 0; }`,
      `echo AIC_OK`,
      gitPrelude(),
      ...STAY_DIRS.map(([d]) => `[ -d ${shellQuote(d)} ] && [ ! -L ${shellQuote(d)} ] && echo "AIC_DIR $(find ${shellQuote(d)} -type f 2>/dev/null | head -n 100000 | wc -l) ${d}"`),
      ...STAY_FILES.map(([f]) => `[ -f ${shellQuote(f)} ] && echo "AIC_CFG $(wc -c < ${shellQuote(f)}) ${f}"`),
      `[ -d .claude/hooks ] && echo "AIC_HOOKS $(find .claude/hooks -type f ! -path '*/__pycache__/*' 2>/dev/null | wc -l)"`,
      // Ref names cannot hold a newline, so these lines cannot be forged.
      `if g rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo AIC_GIT; echo "AIC_BRANCH $(g symbolic-ref -q --short HEAD 2>/dev/null)"; echo "AIC_HEAD $(g rev-parse -q --verify HEAD 2>/dev/null)"; g for-each-ref --format='AIC_REF %(refname)' refs/heads refs/remotes 2>/dev/null | head -n 3000; fi`,
      `echo AIC_END`,
      // After AIC_END only NUL-separated names, which may hold newlines: file records ("<size> <path>"), then
      // AIC_WTS and the worktree folder names. No file record starts with a letter, so none can pose as AIC_WTS.
      `find . -maxdepth 10 \\( -type d \\( ${prune} -o -path ./.claude/worktrees -o -path '*/.claude/worktrees' -o \\( -name '.?*' ! -name .claude \\) \\) \\) -prune -o -type f -name '*.md' \\( -name CLAUDE.md -o -name AGENTS.md -o -path '*/.claude/*' \\) -printf '%s %P\\0' 2>/dev/null | head -z -n ${MAX_LIST + 1}`,
      `printf 'AIC_WTS\\0'`,
      `[ -d .claude/worktrees ] && find .claude/worktrees -mindepth 1 -maxdepth 1 -type d -printf '%f\\0' 2>/dev/null | head -z -n 300`,
    ].join("\n");
    const r = await this.workspace.locationShell(projectId, script, 60_000, 2 * 1024 * 1024);
    const out = r.stdout;
    const first = out.split("\n", 1)[0]?.trim();
    if (first === "AIC_MISSING") return { ...empty, state: "missing", detail: "The folder does not exist yet: clone the code into it first." };
    if (first !== "AIC_OK") return { ...empty, state: "unreachable", detail: plain(r.error ?? r.stderr) || "Could not look at the folder." };

    // Marker lines up to AIC_END; after it, NUL-separated file records, AIC_WTS, worktree names.
    const endAt = out.indexOf("\nAIC_END\n");
    if (endAt < 0) return { ...empty, state: "unreachable", detail: "The folder could not be listed completely." };
    const lines = out.slice(0, endAt).split("\n").map((l) => l.trim());
    const tail = out.slice(endAt + "\nAIC_END\n".length).split("\0");
    const wtAt = tail.indexOf("AIC_WTS");
    const records = (wtAt < 0 ? tail : tail.slice(0, wtAt)).filter(Boolean);
    const worktrees = wtAt < 0 ? [] : tail.slice(wtAt + 1).filter((n) => n && !CTRL.test(n)).slice(0, 300);
    const byMark = (m: string) => lines.filter((l) => l.startsWith(`${m} `)).map((l) => l.slice(m.length + 1));
    const one = (m: string) => byMark(m)[0]?.trim() || null;

    const prev = new Map((last?.documents ?? []).map((d) => [d.path, d.bytes]));
    const found: WorkspaceDiscovery["found"] = [];
    for (const rec of records.slice(0, MAX_LIST)) {
      const m = /^(\d+) (.+)$/s.exec(rec);
      if (!m) continue;
      const path = cleanRelPath(m[2]!);
      if (!path) continue;
      const bytes = Number(m[1]);
      found.push({ path, kind: classify(path)!, bytes, suggested: suggestedPath(path) && bytes <= IMPORT_LIMITS.maxFileBytes, imported: prev.get(path) === bytes });
    }
    const order = { "root-instructions": 0, agent: 1, skill: 2, rule: 3, command: 4, other: 5 } as const;
    found.sort((a, b) => Number(b.suggested) - Number(a.suggested) || order[a.kind] - order[b.kind] || (a.path < b.path ? -1 : 1));

    const stays: WorkspaceDiscovery["stays"] = [];
    for (const v of byMark("AIC_DIR")) {
      const m = /^(\d+) (.+)$/.exec(v);
      const what = STAY_DIRS.find(([d]) => d === m?.[2]);
      if (m && what) stays.push({ path: `${what[0]}/`, what: what[1], files: Number(m[1]) });
    }
    for (const v of byMark("AIC_CFG")) {
      const m = /^\d+ (.+)$/.exec(v);
      const what = STAY_FILES.find(([f]) => f === m?.[1]);
      if (what) stays.push({ path: what[0], what: what[1], files: null });
    }
    const hooks = one("AIC_HOOKS");
    if (hooks !== null) stays.push({ path: ".claude/hooks/", what: "Hooks: scripts Claude Code runs in this folder (guards on writes, shell and reads). They keep working there; Commander never runs or copies them.", files: Number(hooks) || 0 });

    let git: WorkspaceDiscovery["git"] = null;
    if (lines.includes("AIC_GIT")) {
      const refs = byMark("AIC_REF").filter((n) => !CTRL.test(n) && n.length <= 300);
      const local = refs.filter((n) => n.startsWith("refs/heads/")).map((n) => n.slice("refs/heads/".length));
      const remote = refs.filter((n) => n.startsWith("refs/remotes/") && !n.endsWith("/HEAD")).map((n) => n.slice("refs/remotes/".length));
      const recordBranches = [...new Set([...local, ...remote.map((n) => n.replace(/^[^/]+\//, ""))].filter((n) => n.startsWith("record/")))].sort();
      const headSha = one("AIC_HEAD");
      git = { branch: one("AIC_BRANCH"), head: headSha && SHA.test(headSha) ? headSha : null, local: local.slice(0, 500), remote: remote.slice(0, 500), records: recordBranches.slice(0, 200), otherOwner: lines.includes("AIC_FOREIGN") };
    }
    const truncated = records.length > MAX_LIST || wtAt < 0;
    const agents = found.filter((f) => f.kind === "agent").length;
    const detail = found.length
      ? `Found ${found.length} steering file(s)${agents ? `, ${agents} of them agent(s)` : ""}. Pick what to copy into Commander; everything else stays on the server.`
      : "No CLAUDE.md, AGENTS.md or .claude files here. The project can use Commander's agents.";
    return { state: "ok", detail, found, stays, worktrees, git, truncated, lastImport };
  }

  /**
   * Keeps Commander's copy of the project's steering files in step with its folder: files the owner
   * imported before are read again when their content changed (by SHA-256), new steering files
   * (a new agent in .claude/agents, a new skill) are added, and deleted ones are dropped. Only for a
   * project whose last import came from its current work location; nothing is written in the folder.
   * Returns null when nothing changed or the folder could not be read completely.
   */
  async sync(project: Project, actor: ActorRef, force = false): Promise<(ImportFromWorkspaceResult & { added: string[]; changed: string[]; removed: string[] }) | null> {
    const last = await this.brain.getIndex(project.id).catch(() => null);
    const w = await this.workspace.get(project.id);
    if (!w || w.location.kind === "none") return null;
    // Automatic runs only follow an import made from this same folder; the owner's Re-import always reads it.
    const same = !!last && last.source.uri === locationUri(w.location);
    if (!force && !same) return null;
    const found = await this.scan(project.id);
    if (found.state !== "ok" || found.truncated) return null;
    const before = new Map(same ? last!.documents.map((d) => [d.path, d.sourceSha256]) : []);
    const seen = new Set([...before.keys(), ...(same ? last!.skipped.map((x) => x.path) : [])]);
    const present = new Set(found.found.map((f) => f.path));
    // What was imported and is still there, plus steering files that are new since the last import.
    const wanted = found.found.filter((f) => before.has(f.path) || (f.suggested && !seen.has(f.path))).map((f) => f.path);
    if (wanted.length === 0) return null;
    const removed = [...before.keys()].filter((p) => !present.has(p));
    const added = wanted.filter((p) => !before.has(p));
    const known = wanted.filter((p) => before.has(p));
    const changed: string[] = [];
    if (known.length) {
      const script = [`cd -- ${shellQuote(w.location.path)} || exit 3`, `for p in ${known.map(shellQuote).join(" ")}; do if [ -f "$p" ] && [ ! -L "$p" ]; then printf 'AIC_SUM %s\\n' "$(sha256sum < "$p" | cut -c1-64)"; else echo AIC_SUM -; fi; done`, `echo AIC_END`].join("\n");
      const r = await this.workspace.locationShell(project.id, script, 60_000, 256 * 1024);
      const sums = r.stdout.split("\n").filter((l) => l.startsWith("AIC_SUM ")).map((l) => l.slice(8).trim());
      if (!r.stdout.includes("AIC_END") || sums.length !== known.length) return null;
      known.forEach((p, i) => {
        if (sums[i] !== before.get(p)) changed.push(p);
      });
    }
    if (!force && !added.length && !changed.length && !removed.length) return null;
    const result = await this.import(project, wanted, actor);
    return { ...result, added, changed, removed };
  }

  async import(project: Project, rawPaths: string[], actor: ActorRef): Promise<ImportFromWorkspaceResult> {
    const w = await this.workspace.get(project.id);
    if (!w || w.location.kind === "none") throw new HttpError(409, "conflict", "Choose where this project's code lives first.");
    const paths: string[] = [];
    for (const p of rawPaths) {
      const c = cleanRelPath(p);
      if (!c) throw new HttpError(400, "invalid_input", `not a steering file Commander imports: ${plain(p, 120)}`);
      if (!paths.includes(c)) paths.push(c);
    }
    if (paths.length === 0 || paths.length > IMPORT_LIMITS.maxFiles) throw new HttpError(400, "invalid_input", `choose between 1 and ${IMPORT_LIMITS.maxFiles} files`);
    const script = [
      `cd -- ${shellQuote(w.location.path)} || exit 3`,
      gitPrelude(),
      `for p in ${paths.map(shellQuote).join(" ")}; do`,
      `  if [ -L "$p" ] || [ ! -f "$p" ]; then echo AIC_MISS; continue; fi`,
      `  r=$(readlink -f -- "$p"); case "$r" in "$R"/*) ;; *) echo AIC_OUT; continue;; esac`,
      `  s=$(wc -c < "$p"); if [ "$s" -gt ${IMPORT_LIMITS.maxFileBytes} ]; then echo AIC_BIG; continue; fi`,
      `  echo AIC_BEGIN; base64 < "$p"; echo AIC_STOP`,
      `done`,
      `if g rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "AIC_BRANCH $(g symbolic-ref -q --short HEAD 2>/dev/null)"; echo "AIC_HEAD $(g rev-parse -q --verify HEAD 2>/dev/null)"; fi`,
      `echo AIC_END`,
    ].join("\n");
    const r = await this.workspace.locationShell(project.id, script, 5 * 60_000, Math.ceil(IMPORT_LIMITS.maxTotalBytes * 1.4) + 64 * 1024);
    const lines = r.stdout.split("\n").map((l) => l.trim());
    if (!lines.includes("AIC_END")) throw new HttpError(502, "unavailable", `could not read the files: ${plain(r.error ?? r.stderr) || "no answer"}`);
    // One answer per path, in order: AIC_MISS / AIC_OUT / AIC_BIG, or AIC_BEGIN, base64 lines, AIC_STOP.
    // base64 output has no letters outside [A-Za-z0-9+/=], so a file cannot end its own block.
    const docs: ScannedDoc[] = [];
    const skipped: Array<{ path: string; reason: SkipReason }> = [];
    let i = 0;
    let total = 0;
    let head: string | null = null;
    let branch: string | null = null;
    for (let n = 0; n < lines.length; n++) {
      const l = lines[n]!;
      if (l.startsWith("AIC_BRANCH")) branch = l.slice("AIC_BRANCH".length).trim() || null;
      else if (l.startsWith("AIC_HEAD")) head = l.slice("AIC_HEAD".length).trim() || null;
      if (i >= paths.length) continue;
      const path = paths[i]!;
      const skip = (reason: SkipReason) => {
        skipped.push({ path, reason });
        i++;
      };
      if (l === "AIC_MISS") skip("not_regular_file");
      else if (l === "AIC_OUT") skip("symlink");
      else if (l === "AIC_BIG") skip("too_large");
      else if (l === "AIC_BEGIN") {
        const b64: string[] = [];
        while (++n < lines.length && lines[n] !== "AIC_STOP") b64.push(lines[n]!);
        const bytes = Buffer.from(b64.join(""), "base64");
        if (bytes.length > IMPORT_LIMITS.maxFileBytes) skip("too_large");
        else if (total + bytes.length > IMPORT_LIMITS.maxTotalBytes) skip("limit_reached");
        else {
          total += bytes.length;
          docs.push({ path, kind: classify(path)!, bytes });
          i++;
        }
      }
    }
    for (; i < paths.length; i++) skipped.push({ path: paths[i]!, reason: "unreadable" });
    const uri = locationUri(w.location);
    const { index } = await this.brain.importDocs(project, { kind: "workspace", uri }, { commit: head && SHA.test(head) ? head : null, branch }, docs, skipped, actor);
    return {
      documents: index.documents.length,
      agents: index.documents.filter((d) => d.kind === "agent").length,
      skipped: index.skipped.map((s) => ({ path: s.path, reason: s.reason })),
      redactions: index.documents.reduce((n, d) => n + d.redactions, 0),
      commit: index.source.commit,
    };
  }
}
