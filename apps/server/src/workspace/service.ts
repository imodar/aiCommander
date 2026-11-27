import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { nowTimestamp, type ProjectId, ProjectWorkspace, type SetWorkspaceRequest, type WorkspaceTestResult, type WorkspaceView } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { claudeCliEnv, type RunWorkspace, shellQuote, sshArgs, sshEnv } from "@aicommander/relay";
import { HttpError } from "../http/errors";

/**
 * A project's work location: where its code lives and where the orchestrator
 * works on it. Commander stores only this pointer (`projects/<id>/settings/workspace.json`);
 * the code, its saves and its deploys stay in that folder, on that machine.
 * Steering files are the opposite: they stay in Commander and never go there.
 *
 * A local folder must be inside a folder the server's operator allowed. A
 * server folder is reached with this machine's own ssh client: its keys and
 * known_hosts, batch mode, strict host keys. No key or password is stored.
 *
 * Work mode (edits and allowed commands) needs two switches: the server's
 * AICOMMANDER_ORCHESTRATOR_WRITES=1 and the project's own "write" access. The
 * emergency stop turns every project back to read-only while it is on.
 */

const FILE = (p: ProjectId) => ["projects", p, "settings", "workspace.json"];

export interface WorkspaceOptions {
  /** Folders a local work location may be under. */
  roots: string[];
  /** AICOMMANDER_ORCHESTRATOR_WRITES. */
  writesEnabled: boolean;
  /** The orchestrator's default folder (CLAUDE_ORCHESTRATOR_WORKDIR), used when a project has no location. */
  defaultWorkdir: string | null;
  /** `claude` on this machine, for the connection test. */
  claudePath?: string | undefined;
  /** true while the owner's emergency stop is on. */
  paused?: () => boolean;
  onChange?: (projectId: ProjectId) => void;
  /** Overridable for tests. */
  exec?: Exec;
  now?: () => number;
}

export type Exec = (command: string, args: string[], opts: { cwd?: string; env: Record<string, string>; timeoutMs: number; /** stdout kept, default 4000 characters. */ maxStdout?: number }) => Promise<{ code: number | null; stdout: string; stderr: string; error?: string }>;

export const defaultExec: Exec = (command, args, opts) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    const max = opts.maxStdout ?? 4000;
    const keep = Math.max(8000, max);
    const finish = (r: { code: number | null; error?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ...r, stdout: stdout.slice(0, max), stderr: stderr.slice(-2000) });
    };
    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = nodeSpawn(command, args, { ...(opts.cwd ? { cwd: opts.cwd } : {}), env: opts.env, stdio: ["ignore", "pipe", "pipe"], shell: false });
    } catch (e) {
      resolve({ code: null, stdout: "", stderr: "", error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, error: "timed out" });
    }, opts.timeoutMs);
    child.stdout?.on("data", (d: Buffer) => (stdout = (stdout + d.toString()).slice(0, keep)));
    child.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
    child.on("error", (e) => finish({ code: null, error: e.message }));
    child.on("close", (code) => finish({ code }));
  });

function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** One line a person can read, with no control characters. */
const plain = (s: string, max = 300) => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

const describe = (w: ProjectWorkspace["location"]): string =>
  w.kind === "local" ? `Folder on this machine: ${w.path}` : w.kind === "ssh" ? `Folder on ${w.destination}${w.port ? `:${w.port}` : ""}: ${w.path}` : "Not set";

/** How the orchestrator's session starts there, for the owner. A session id is not a secret, but only its start is shown. */
const describeSession = (e: ProjectWorkspace["existingSession"]): string =>
  e ? ` Continues the existing Claude Code session ${e.sessionId.slice(0, 8)}.` : "";
const sessionKey = (e: ProjectWorkspace["existingSession"]): string => (e ? `|existing:${e.sessionId.toLowerCase()}` : "");

/** Short token for "this place under these terms"; a path never goes into a message reference. */
const keyOf = (kind: string, where: string, access: string) => `${kind}-${createHash("sha256").update(where).digest("hex").slice(0, 16)}-${access}`;

export class WorkspaceService {
  private readonly now: () => number;
  private readonly exec: Exec;

  constructor(
    private readonly store: CommanderStore,
    private readonly opts: WorkspaceOptions,
  ) {
    this.now = opts.now ?? Date.now;
    this.exec = opts.exec ?? defaultExec;
  }

  /** Folders a local work location may be under. */
  get localRoots(): string[] {
    return this.opts.roots;
  }

  /** The real folder for a local path inside the allowed folders, or why it cannot be used. */
  checkLocal(p: string): Promise<{ ok: true; real: string } | { ok: false; reason: string }> {
    return this.localFolder(p);
  }

  get writesEnabled(): boolean {
    return this.opts.writesEnabled;
  }

  /** A default folder (CLAUDE_ORCHESTRATOR_WORKDIR) is used for projects without a location of their own. */
  get hasDefault(): boolean {
    return !!this.opts.defaultWorkdir;
  }

  async get(projectId: ProjectId): Promise<ProjectWorkspace | null> {
    return this.store.files.readJson(FILE(projectId), ProjectWorkspace);
  }

  /** The real folder for a local location, or a plain reason why it cannot be used. */
  private async localFolder(p: string): Promise<{ ok: true; real: string } | { ok: false; reason: string }> {
    if (this.opts.roots.length === 0) return { ok: false, reason: "no folders are allowed on this machine yet (set AICOMMANDER_WORKSPACE_ROOTS on the server)" };
    const real = await realpath(p).catch(() => null);
    if (!real) return { ok: false, reason: "the folder does not exist on this machine" };
    if (!(await lstat(real)).isDirectory()) return { ok: false, reason: "that path is not a folder" };
    for (const r of this.opts.roots) {
      const rr = await realpath(r).catch(() => null);
      if (rr && isInside(rr, real)) return { ok: true, real };
    }
    return { ok: false, reason: "the folder is outside the folders this server allows" };
  }

  private effectiveAccess(w: ProjectWorkspace): "read" | "write" {
    return w.access === "write" && this.opts.writesEnabled && !this.opts.paused?.() ? "write" : "read";
  }

  async view(projectId: ProjectId): Promise<WorkspaceView> {
    const w = await this.get(projectId);
    const base = { workspace: w, writesEnabled: this.opts.writesEnabled, localRoots: this.opts.roots };
    if (w && w.location.kind !== "none") return { ...base, effective: { source: "project", summary: describe(w.location) + describeSession(w.existingSession), access: this.effectiveAccess(w) } };
    if (this.opts.defaultWorkdir) return { ...base, effective: { source: "server-default", summary: `Server default folder: ${this.opts.defaultWorkdir}`, access: "read" } };
    return { ...base, effective: { source: "none", summary: "No work location: the orchestrator cannot look at this project's code yet", access: "read" } };
  }

  async set(projectId: ProjectId, req: SetWorkspaceRequest, by: string): Promise<WorkspaceView> {
    const project = await this.store.getProject(projectId);
    if (!project) throw new HttpError(404, "not_found", "project not found");
    if (project.status === "archived") throw new HttpError(409, "conflict", "project is archived: its work location cannot change");
    const access = req.access ?? "read";
    const allowedCommands = [...new Set((req.allowedCommands ?? []).map((c) => c.trim().replace(/\s+/g, " ")).filter(Boolean))];
    let location = req.location;
    if (location.kind === "none") {
      if (access === "write") throw new HttpError(400, "invalid_input", "work mode needs a work location");
    } else if (location.kind === "local") {
      const f = await this.localFolder(location.path);
      if (!f.ok) throw new HttpError(400, "invalid_input", `cannot use that folder: ${f.reason}`);
      location = { kind: "local", path: f.real };
    }
    if (access === "write" && !this.opts.writesEnabled) {
      throw new HttpError(409, "conflict", "work mode is switched off on this server (AICOMMANDER_ORCHESTRATOR_WRITES is not 1)");
    }
    if (access === "read" && allowedCommands.length) throw new HttpError(400, "invalid_input", "commands can only be allowed in work mode");
    if (req.existingSession && location.kind === "none") throw new HttpError(400, "invalid_input", "continuing an existing session needs a work location");
    const existingSession = req.existingSession ? { sessionId: req.existingSession.sessionId.toLowerCase() } : undefined;
    await this.store.files.mutex.run(`workspace:${projectId}`, () =>
      this.store.files.writeJson(FILE(projectId), ProjectWorkspace, { version: 1, location, access, allowedCommands, ...(existingSession ? { existingSession } : {}), updatedAt: nowTimestamp(new Date(this.now())), updatedBy: by.slice(0, 120) }),
    );
    this.opts.onChange?.(projectId);
    return this.view(projectId);
  }

  /**
   * What the orchestrator gets for one request. null = the project has no location of its own
   * (the adapter's default folder applies). Throws a plain Error when the project has one that
   * cannot be used: the caller must fail the request, never fall back to another folder.
   * `key` changes whenever the place or what is allowed there changes, so a native session
   * started under other terms is not resumed.
   */
  async resolve(projectId: ProjectId): Promise<{ workspace: RunWorkspace; key: string } | null> {
    const w = await this.get(projectId);
    if (!w || w.location.kind === "none") return null;
    const access = this.effectiveAccess(w);
    const allowedCommands = access === "write" ? w.allowedCommands : [];
    const existing = w.existingSession ? { existingSession: w.existingSession } : {};
    if (w.location.kind === "local") {
      const f = await this.localFolder(w.location.path);
      if (!f.ok) throw new Error(`this project's work folder cannot be used: ${f.reason}`);
      return { workspace: { kind: "local", path: f.real, access, allowedCommands, ...existing }, key: keyOf("local", f.real + sessionKey(w.existingSession), access) };
    }
    const l = w.location;
    return {
      workspace: { kind: "ssh", destination: l.destination, ...(l.port ? { port: l.port } : {}), path: l.path, ...(l.claudePath ? { claudePath: l.claudePath } : {}), access, allowedCommands, ...existing },
      key: keyOf("ssh", `${l.destination}:${l.port ?? 22}:${l.path}${sessionKey(w.existingSession)}`, access),
    };
  }

  /**
   * Runs a short sh script in the project's work location: on this machine with `sh -c`, on a
   * server through ssh. Used for the git steps that give each edit task its own copy. Every value
   * in the script must already be shell-quoted. The script starts in the location's folder.
   */
  async shell(projectId: ProjectId, script: string, timeoutMs = 120_000): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
    const w = await this.get(projectId);
    if (!w || w.location.kind === "none") return { code: null, stdout: "", stderr: "", error: "no work location is set for this project" };
    const env = claudeCliEnv();
    if (w.location.kind === "local") {
      const f = await this.localFolder(w.location.path);
      if (!f.ok) return { code: null, stdout: "", stderr: "", error: f.reason };
      return this.exec("sh", ["-c", script], { cwd: f.real, env: { ...env, ...sshEnv(env) }, timeoutMs });
    }
    const l = w.location;
    return this.exec("ssh", sshArgs(l, `cd -- ${shellQuote(l.path)} && { ${script}\n}`), { env: sshEnv(env), timeoutMs });
  }

  /**
   * Like `shell`, but the script starts outside the work folder, which may not exist yet (it is
   * named in the script). A local folder, or the folder it would be made in, must be inside the
   * allowed folders. Used to look at the folder and to clone into it.
   */
  async locationShell(projectId: ProjectId, script: string, timeoutMs = 60_000, maxStdout = 16_000): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
    const w = await this.get(projectId);
    if (!w || w.location.kind === "none") return { code: null, stdout: "", stderr: "", error: "no work location is set for this project" };
    const env = claudeCliEnv();
    if (w.location.kind === "local") {
      const here = await this.localFolder(w.location.path);
      const parent = here.ok ? here : await this.localFolder(path.dirname(w.location.path));
      if (!parent.ok) return { code: null, stdout: "", stderr: "", error: parent.reason };
      return this.exec("sh", ["-c", script], { cwd: parent.real, env: { ...env, ...sshEnv(env) }, timeoutMs, maxStdout });
    }
    return this.exec("ssh", sshArgs(w.location, script), { env: sshEnv(env), timeoutMs, maxStdout });
  }

  /** Checks that the work location can really be used, step by step. Reads nothing from it and changes nothing. */
  async test(projectId: ProjectId): Promise<WorkspaceTestResult> {
    const w = await this.get(projectId);
    const steps: WorkspaceTestResult["steps"] = [];
    const done = (): WorkspaceTestResult => {
      // Whether the session to continue exists is the CLI's own knowledge: it is found out on the first
      // request, which fails plainly (and starts nothing else) when it does not.
      if (w?.existingSession && steps.length > 0 && steps.every((s) => s.ok)) {
        steps.push({ name: "Existing session", ok: true, detail: `${describeSession(w.existingSession).trim()} This is checked on the first request: if that session cannot be continued, the request fails and no new session is started in its place.` });
      }
      return { ok: steps.length > 0 && steps.every((s) => s.ok), checkedAt: nowTimestamp(new Date(this.now())), steps };
    };
    if (!w || w.location.kind === "none") {
      steps.push({ name: "Work location", ok: false, detail: "No work location is set for this project." });
      return done();
    }
    const env = claudeCliEnv();
    if (w.location.kind === "local") {
      const f = await this.localFolder(w.location.path);
      steps.push({ name: "Folder", ok: f.ok, detail: f.ok ? `${f.real} exists and is allowed.` : plain(f.reason) });
      if (!f.ok) return done();
      const git = await lstat(path.join(f.real, ".git")).catch(() => null);
      steps.push({ name: "Git checkout", ok: true, detail: git ? "This folder is a git checkout." : "This folder is not a git checkout (that is allowed)." });
      const v = await this.exec(this.opts.claudePath ?? "claude", ["--version"], { cwd: f.real, env, timeoutMs: 20_000 });
      steps.push({ name: "Claude Code", ok: v.code === 0, detail: v.code === 0 ? plain(v.stdout) || "found" : plain(v.error ?? v.stderr) || "claude did not start" });
      return done();
    }
    const l = w.location;
    const claude = l.claudePath ?? "claude";
    // One connection: each check prints its own marker, so a failure names its step.
    const remote = [
      `if cd -- ${shellQuote(l.path)} 2>/dev/null; then echo AIC_DIR_OK; else echo AIC_DIR_MISSING; exit 0; fi`,
      `if [ -e .git ]; then echo AIC_GIT_YES; else echo AIC_GIT_NO; fi`,
      `if v=$(${shellQuote(claude)} --version 2>/dev/null); then echo "AIC_CLAUDE_OK $v"; else echo AIC_CLAUDE_MISSING; fi`,
    ].join("; ");
    let args: string[];
    try {
      args = sshArgs(l, remote);
    } catch {
      steps.push({ name: "Connection", ok: false, detail: "The server address is not valid." });
      return done();
    }
    const r = await this.exec("ssh", args, { env: sshEnv(env), timeoutMs: 30_000 });
    const out = r.stdout;
    const connected = /AIC_DIR_(OK|MISSING)/.test(out);
    steps.push({
      name: "Connection",
      ok: connected,
      detail: connected
        ? `Connected to ${l.destination} with this machine's ssh key.`
        : plain(r.error ?? r.stderr) || "ssh could not connect, or the account's login shell there is not bash, zsh or sh. The server's key must be in known_hosts and a key must be set up for it on this machine.",
    });
    if (!connected) return done();
    const dir = out.includes("AIC_DIR_OK");
    steps.push({ name: "Folder", ok: dir, detail: dir ? `${l.path} exists on the server.` : `${l.path} does not exist on the server.` });
    if (!dir) return done();
    steps.push({ name: "Git checkout", ok: true, detail: out.includes("AIC_GIT_YES") ? "This folder is a git checkout." : "This folder is not a git checkout (that is allowed)." });
    const m = /AIC_CLAUDE_OK ([^\n]*)/.exec(out);
    steps.push({ name: "Claude Code", ok: Boolean(m), detail: m ? plain(m[1]!) || "found" : `${claude} was not found on the server. Install Claude Code there and sign in, or give its full path.` });
    return done();
  }
}
