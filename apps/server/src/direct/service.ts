import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type ProjectId, nowTimestamp } from "@aicommander/contracts";
import { type AgentNode, parseActivity, TranscriptReader } from "./activity";
import { askOf, type ChatMessage, mergeChat, parseClaudeScreen } from "./chat";
import { type BranchInfo, parseWorktrees, type Worktree } from "./board";
import { type LaneScreen, type LaneView, readGlmLane, readLaneScreen } from "./glm-lane";
import type { CommanderStore } from "@aicommander/filestore";
import { z } from "zod";
import { stripAnsi } from "../comms/pane";
import { HttpError } from "../http/errors";
import {
  attachArgv,
  COMMANDER_SOCKET,
  ACCOUNT_SLUG,
  ACCOUNTS_BUFFER,
  ACCOUNTS_COMMAND,
  COMMANDER_SOURCE_ID,
  CONFIG_SUFFIX,
  parseAccounts,
  SIGNIN_PREFIX,
  listArgv,
  NAME,
  NATIVE_ID,
  runCommand,
  SID_OPTION,
  sidCommand,
  noServer,
  parseList,
  sq,
  sudoersFor,
  helperSetupFor,
  aliveCommand,
  mcpCheckCommand,
  MCPCK_BUFFER,
  parseMcpCheck,
  type AccountProcess,
  parseProcs,
  PROCS_BUFFER,
  PROCS_COMMAND,
  ACTIVITY_BUFFER,
  ACTIVITY_COMMAND,
  authCommand,
  AUTH_BUFFER,
  type LaunchFlag,
  parseLaunchArgv,
  tokenFile,
  validFlags,
  PARK_COMMAND,
  snapCommand,
  SNAP_BUFFER,
  xferCommand,
  XFER_BUFFER,
  type TmuxBinaries,
  type TmuxSession,
  TmuxSource,
  tmuxArgv,
} from "./tmux";

/*
 * Direct mode: the owner types into a native Claude Code session (its own terminal UI, running
 * inside tmux) through a pseudo-terminal bridge. Commander adds nothing between the owner and the
 * session: no model call, no rewriting, no context injection. Claude Code keeps its own history,
 * project instructions, skills, hooks, permissions and memory, and shows its own permission
 * prompts and questions in the terminal. Detaching ends only the bridge (tmux keeps the session).
 */

const SOURCES_FILE = ["settings", "direct-sources.json"];
const SESSIONS_FILE = ["settings", "direct-sessions.json"];
const LOG_FILE = ["system", "direct", "input.jsonl"];
const NATIVE_FILE = ["settings", "direct-native.json"];

const SourcesFile = z.strictObject({ schemaVersion: z.literal(1), sources: z.array(TmuxSource).max(20) });

export const DirectSession = z.strictObject({
  id: z.string().regex(/^ds_[0-9a-f]{16}$/),
  /** tmux session name on Commander's own socket. */
  name: z.string().regex(NAME),
  projectId: z.string().max(80),
  title: z.string().min(1).max(120),
  /** Claude account (Accounts page); null = this server's default Claude Code sign-in. */
  accountId: z.string().max(80).nullable(),
  workdir: z.string().min(1).max(4096),
  /** Claude Code's own session id (`--session-id` on start, `--resume` after a restart). */
  nativeSessionId: z.string().uuid(),
  createdAt: z.string(),
  /** Claude Code's --model for this session (secretary-started sessions); absent = the account's default. */
  model: z.enum(["haiku", "sonnet", "opus"]).optional(),
  /** Started by the secretary for one of the owner's Commander requests (secretary/service.ts). */
  secretaryRequest: z.string().regex(/^sr_[0-9a-f]{16}$/).optional(),
});
export type DirectSession = z.infer<typeof DirectSession>;
const SessionsFile = z.strictObject({ schemaVersion: z.literal(1), sessions: z.array(DirectSession).max(200) });

/**
 * A Claude Code session Commander did not start (orch, tl, ...), remembered once seen, so the owner
 * can start it again from the project screen after it stopped, in its folder, continuing its own
 * conversation (Claude Code's session id, read from its ~/.claude*\/sessions/<pid>.json).
 */
export const NativeRecord = z.strictObject({
  projectId: z.string().max(80),
  source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  name: z.string().regex(NAME),
  path: z.string().regex(/^\/[A-Za-z0-9._\/@+-]{0,500}$/),
  resumeId: z.string().regex(NATIVE_ID).nullable(),
  config: z.string().regex(CONFIG_SUFFIX).nullable(),
  idAt: z.string().nullable(),
  seenAt: z.string(),
  /** Last started or restarted from Commander. */
  startedAt: z.string().optional(),
  /**
   * The owner turned Commander's lifecycle hooks on for it: started from Commander, it reports its turns and
   * tool calls, is told about waiting messages after any tool call, and cannot run tools while STOP is set.
   */
  hooks: z.boolean().optional(),
  /** Its Claude Code launch flags as last read from the running process (--agent, --model, ...), carried by Start and Restart. */
  flags: z.array(z.strictObject({ f: z.string().max(60), v: z.string().max(300).optional() })).max(20).optional(),
});
export type NativeRecord = z.infer<typeof NativeRecord>;
const NativeFile = z.strictObject({ schemaVersion: z.literal(1), sessions: z.array(NativeRecord).max(100) });
const SID_TTL_MS = 15 * 60_000;

const InputRecord = z.strictObject({
  schemaVersion: z.literal(1),
  at: z.string(),
  target: z.string().max(200),
  projectId: z.string().max(80).nullable(),
  /** The owner's message exactly as sent (composer messages only; raw keystrokes are not kept). */
  text: z.string().max(64 * 1024),
});

export interface DirectDeps {
  store: CommanderStore;
  /** The Claude Code binary (same resolution as the relay). */
  claudePath: () => Promise<string | null>;
  /** CLAUDE_CONFIG_DIR of a Claude account; null = that account uses the server's default sign-in. */
  accountEnv: (accountId: string) => Promise<{ configDir: string | null; label: string }>;
  /** The project's local work folder, or a reason it cannot be used. */
  workdirFor: (projectId: ProjectId) => Promise<{ path: string } | { reason: string }>;
  /** Emergency pause (Backup & Recovery): terminals open watch-only and nothing new starts. */
  paused: () => boolean;
  /** The OS account Commander runs as (for the sudoers hint). */
  account?: string;
  /** sessionClaude: the claude command run inside a session's tmux server (tests use a stand-in). */
  binaries?: Partial<Omit<TmuxBinaries, "helper">> & { python?: string; helperSocket?: string; helperConf?: string; helperPath?: string; sessionClaude?: string };
  /** tmux socket name for Commander's own sessions (tests use a private one). */
  commanderSocket?: string;
  /** Agent channel: path of an --mcp-config file that connects this session to Commander (a fresh token each launch). */
  channelConfig?: (rec: DirectSession) => Promise<string | null>;
  /**
   * Commander's lifecycle hooks for native sessions (on per session by the owner): the hooks address a source's
   * sessions reach, and a fresh channel connection (token rotated, written to the session's 0600 token file)
   * made right before the session starts with hooks.
   */
  nativeHooks?: {
    url(source: string): string | null;
    /** Whether the session is a member of its project's Agent Channel (then it starts with its own channel setting). */
    member?(projectId: string, source: string, name: string): boolean;
    prepare(projectId: string, source: string, name: string, config: string, folder: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  };
  /** Path of a --settings file with the session's lifecycle hooks (reported to Commander), or null. */
  hooksConfig?: (rec: DirectSession) => Promise<string | null>;
  /** Called after a Commander-started session was ended (its channel token is revoked). */
  onEnded?: (rec: DirectSession) => Promise<void>;
  /**
   * Containers linked to the project (Project setup). Each one is searched for tmux sessions on its
   * own, so the owner never fills a source form for them.
   */
  linkedContainers?: (projectId: ProjectId) => Promise<Array<{ name: string; explicit: boolean }>>;
  /** Containers linked by name to other projects: a helper-allowed container stays with its own project. */
  linkedElsewhere?: (projectId: ProjectId) => Promise<Set<string>>;
  /**
   * How Commander reaches docker for those containers (AICOMMANDER_DIRECT_DOCKER). Unset: directly
   * as root, through the docker helper once its socket exists, else with sudo.
   */
  autoDocker?: { mode?: "direct" | "sudo" | "helper" };
  /** Where the GLM coder lane lives on this machine (AICOMMANDER_GLM_BASE, default /AI/glm). */
  glmBase?: string;
  /** Users tried inside a linked container besides its default one (uids or names). */
  probeUsers?: string[];
  /** Overridable for tests. */
  spawnFn?: typeof spawn;
  maxBridges?: number;
}

export interface SourceView {
  id: string;
  label: string;
  kind: "commander" | "local" | "docker";
  projectId: string | null;
  state: "ok" | "error";
  error?: string;
  /** For a docker source with sudo: the exact sudoers lines it needs. */
  sudoers?: string;
  /** For a docker source through the helper: the root command that allows it. */
  setup?: string;
  sessions: Array<TmuxSession & { direct?: DirectSessionView }>;
}

/** One session on the project screen: where it runs, what it is doing, its last lines of output. */
export interface LiveResult {
  sources: SourceView[];
  sessions: LiveSession[];
  paused: boolean;
  fix: { command: string; sources: string[] } | null;
  helperUpdate?: string | null;
}

export interface LiveSession {
  source: string;
  sourceLabel: string;
  sourceKind: SourceView["kind"];
  name: string;
  title: string;
  claude: boolean;
  command: string;
  path: string;
  running: boolean;
  /** working = Claude Code is busy; waiting = it asks the owner something; idle = ready for input. */
  state: "working" | "waiting" | "idle" | "stopped" | "unknown";
  attachedClients: number;
  createdAt: string | null;
  /** Last lines of the pane, plain text (null = could not be read). */
  preview: string[] | null;
  direct?: DirectSessionView;
  /** A Claude Code session Commander remembers (not one it started): it can be started or restarted from the project screen. */
  native?: { resumes: "own" | "latest" | "new"; startedAt?: string; account: string | null; hooks?: boolean };
}

/** A session that waits on the owner now (a permission prompt or a question on its screen). */
export interface WaitingItem {
  projectId: string;
  source: string;
  sourceLabel: string;
  session: string;
  title: string;
  /** When it was first seen waiting. */
  since: string;
  /** When its screen was last read. */
  seenAt: string;
  question: string | null;
  options: Array<{ key: string; label: string }>;
  /** Its last screen lines, for context. */
  lines: string[];
}

/** Keys an answer may press: a number of Claude Code's own options, arrows, Tab, Escape or Enter. */
export const ANSWER_KEY = /^(?:[1-9]|Enter|Escape|Up|Down|Tab)$/;

/** The live agent tree of a project (DirectService.activity). */
export interface ActivityView {
  at: string;
  sources: Array<{
    id: string;
    label: string;
    kind: SourceView["kind"];
    error?: string;
    sessions: Array<{ tmuxSession: string | null; running: boolean; directId?: string; label?: string; model?: string; secretaryRequest?: string; node: AgentNode }>;
  }>;
}

function unknownNode(name: string, id: string, title: string): AgentNode {
  return { kind: "session", id, name, title, lastPrompt: null, currentStep: null, lastTool: null, model: null, plan: [], usage: null, idleSeconds: null, state: "unknown", children: [] };
}

/** What a Claude Code pane shows right now, from its last lines. Pure, for tests. */
export function paneState(lines: string[] | null, running: boolean): LiveSession["state"] {
  if (!running) return "stopped";
  if (!lines) return "unknown";
  const tail = lines.slice(-25).join("\n");
  if (/esc to interrupt|ctrl\+c to interrupt/i.test(tail)) return "working";
  if (/Do you want to|Would you like to|\(y\/n\)|❯\s*1\.\s|Yes, and don't ask again|Press Enter to continue/i.test(tail)) return "waiting";
  return "idle";
}

/** Claude Code's own terminal UI, recognised from what it shows. Pure, for tests. */
export function looksLikeClaude(lines: string[]): boolean {
  return /Claude Code|\? for shortcuts|esc to interrupt|bypass permissions|accept edits on|auto-accept edits|plan mode on|\/help for help/i.test(lines.slice(-30).join("\n"));
}

/** A plain shell waiting at its prompt: Claude Code was closed in this pane, whatever its scrollback still shows. */
export function shellAtPrompt(lines: string[], command: string): boolean {
  if (!/^-?(ba|z|da|k|fi|a)?sh$/.test(command)) return false;
  const last = lines[lines.length - 1] ?? "";
  return /[$#%]\s?$/.test(last) && !/[❯│╰]/.test(last);
}

/** Plain text of a captured pane: no trailing blank lines, long lines cut. */
export function previewLines(captured: string, keep = 14): string[] {
  const lines = captured.replace(/\r/g, "").split("\n").map((l) => l.replace(/\s+$/, "").slice(0, 240));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.slice(-keep);
}

const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const autoId = (container: string, user: string) =>
  `auto-${container.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+$/, "").slice(0, 24)}${user ? `-${user.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 8)}` : ""}`.replace(/-+$/, "");
const AUTO_TTL_MS = 60_000;
/** A container made for one run (CI jobs and their databases carry a timestamp or run id in the name). */
export const looksThrowaway = (name: string) => /\d{8,}/.test(name);

export interface DirectSessionView {
  id: string;
  title: string;
  account: string;
  nativeSessionId: string;
  workdir: string;
  createdAt: string;
  running: boolean;
}

/** Commander's own tmux server; the env never carries an API key. */
const ENV_KEEP = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TMUX_TMPDIR", "XDG_RUNTIME_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"];

export function bridgeEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ENV_KEEP) if (typeof src[k] === "string") env[k] = src[k]!;
  env.TERM = "xterm-256color";
  env.LANG ??= "C.UTF-8";
  return env;
}

function findPython(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.AICOMMANDER_PYTHON) return process.env.AICOMMANDER_PYTHON;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir && existsSync(path.join(dir, "python3"))) return path.join(dir, "python3");
  }
  // AlmaLinux / RHEL 8 always ship this one, even without the python3 module.
  return existsSync("/usr/libexec/platform-python") ? "/usr/libexec/platform-python" : "python3";
}

const HELPER = fileURLToPath(new URL("./pty-helper.py", import.meta.url));
const DOCKER_CLIENT = fileURLToPath(new URL("./docker-client.py", import.meta.url));
/** The root script that installs the docker helper for a container (shown to the owner). */
const HELPER_SETUP = fileURLToPath(new URL("../../../../deploy/account/docker-access.sh", import.meta.url));
const HELPER_SOURCE = fileURLToPath(new URL("../../../../deploy/account/docker-helper.py", import.meta.url));
/** The body of a helper file without its first line (the installed copy's #! names this server's python). */
const helperBody = (text: string) => text.slice(text.indexOf("\n") + 1);
const MAX_BUFFER = 1024 * 1024;

/**
 * The one shell line that turns Claude Code's own auto-memory off for a session's folder (its
 * .claude/settings.local.json, which is the folder's and not the sign-in account's, so it stays when
 * the account changes). The project's memory then lives in Commander, reached through the agent
 * channel (read_memory / save_memory). Other settings in that file are kept; the file is kept out of
 * git through .git/info/exclude when nothing ignores it yet. Exactly the same line is in
 * deploy/account/docker-helper.py (MEMORY_COMMAND): change both together.
 */
export const MEMORY_COMMAND = String.raw`f=.claude/settings.local.json; m=1; if [ ! -L .claude ] && [ ! -L "$f" ] && mkdir -p .claude; then if [ ! -s "$f" ]; then printf '{\n  "autoMemoryEnabled": false\n}\n' > "$f" && m=0; elif grep -q '"autoMemoryEnabled": *false' "$f"; then m=0; elif command -v python3 >/dev/null 2>&1; then python3 -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d["autoMemoryEnabled"]=False; open(p,"w").write(json.dumps(d,indent=2)+"\n")' "$f" && m=0; fi; if [ $m = 0 ] && x=$(git rev-parse --git-path info/exclude 2>/dev/null); then git check-ignore -q "$f" || echo /.claude/settings.local.json >> "$x"; fi; fi; tmux set-option -g @achan-mem $m`;
/**
 * The one shell line that copies a native session's existing Claude Code memory into a tmux buffer
 * for Commander to read (no model call): the auto-memory of its folder (and its worktrees) under
 * every ~/.claude* config folder of that user, plus that user's own CLAUDE.md and agents, at most
 * 120 KB. Exactly IMPORT_COMMAND in deploy/account/docker-helper.py: change both together.
 */
export const IMPORT_COMMAND = "s=$(pwd -P | sed 's/[^A-Za-z0-9]/-/g'); o=$(mktemp) || exit 1; for f in \"$HOME\"/.claude*/projects/\"$s\"*/memory/*.md \"$HOME\"/.claude*/CLAUDE.md \"$HOME\"/.claude*/agents/*.md; do if [ -f \"$f\" ] && [ ! -L \"$f\" ]; then printf '\\n=== %s ===\\n' \"${f#\"$HOME\"/}\" >> \"$o\"; head -c 65536 \"$f\" >> \"$o\"; fi; done; if [ -s \"$o\" ]; then head -c 120000 \"$o\" > \"$o.c\" && tmux load-buffer -b achan-00000000cafe \"$o.c\"; r=$?; else r=2; fi; rm -f \"$o\" \"$o.c\"; tmux set-option -g @achan-imp $r";
export const IMPORT_BUFFER = "achan-00000000cafe";
const STREAM_WAIT_MS = 20_000;

export class DirectService {
  private sources: TmuxSource[] = [];
  private sessions: DirectSession[] = [];
  private natives: NativeRecord[] = [];
  private readonly sidLookups = new Set<string>();
  private readonly bridges = new Map<string, Bridge>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly delivering = new Map<string, Promise<unknown>>();
  private readonly bin: TmuxBinaries;
  private readonly python: string;
  private readonly helperSocket: string;
  private readonly helperConf: string;
  private readonly helperPath: string;
  private readonly spawnFn: typeof spawn;
  private readonly maxBridges: number;
  /** Sources found in the project's linked containers, per project (refreshed every minute). */
  private readonly auto = new Map<string, { at: number; sources: TmuxSource[]; pending?: Promise<TmuxSource[]> }>();
  private readonly autoById = new Map<string, TmuxSource>();

  private constructor(private readonly deps: DirectDeps) {
    this.python = findPython(deps.binaries?.python);
    const account = deps.account ?? os.userInfo().username;
    this.helperSocket = deps.binaries?.helperSocket ?? process.env.AICOMMANDER_DOCKER_HELPER_SOCKET ?? `/run/aicommander-docker-${account}.sock`;
    this.helperConf = deps.binaries?.helperConf ?? process.env.AICOMMANDER_DOCKER_HELPER_CONF ?? `/etc/aicommander/docker-${account}.conf`;
    this.helperPath = deps.binaries?.helperPath ?? process.env.AICOMMANDER_DOCKER_HELPER_PATH ?? "/usr/local/libexec/aicommander-docker-helper";
    this.bin = {
      tmux: deps.binaries?.tmux ?? process.env.AICOMMANDER_TMUX ?? "tmux",
      docker: deps.binaries?.docker ?? process.env.AICOMMANDER_DOCKER ?? "/usr/bin/docker",
      helper: [this.python, DOCKER_CLIENT, this.helperSocket],
    };
    this.spawnFn = deps.spawnFn ?? spawn;
    this.maxBridges = deps.maxBridges ?? 8;
  }

  static async load(deps: DirectDeps): Promise<DirectService> {
    const s = new DirectService(deps);
    s.sources = (await deps.store.files.readJson(SOURCES_FILE, SourcesFile))?.sources ?? [];
    s.sessions = (await deps.store.files.readJson(SESSIONS_FILE, SessionsFile))?.sessions ?? [];
    s.natives = (await deps.store.files.readJson(NATIVE_FILE, NativeFile).catch(() => null))?.sessions ?? [];
    // Hooks turned on earlier are dropped: they apply to no start from now on.
    for (const r of s.natives) delete r.hooks;
    return s;
  }

  // ---- sources ---------------------------------------------------------------

  listSources(): Array<TmuxSource & { sudoers?: string; setup?: string }> {
    return this.sources.map((s) => {
      const hint = sudoersFor(this.deps.account ?? os.userInfo().username, s, this.bin.docker);
      const setup = helperSetupFor(s, HELPER_SETUP);
      return { ...s, ...(hint ? { sudoers: hint } : {}), ...(setup ? { setup } : {}) };
    });
  }

  async setSources(next: TmuxSource[]): Promise<void> {
    const parsed = SourcesFile.parse({ schemaVersion: 1, sources: next });
    const ids = new Set<string>();
    for (const s of parsed.sources) {
      if (s.id === COMMANDER_SOURCE_ID) throw new HttpError(400, "invalid_input", `"${COMMANDER_SOURCE_ID}" is Commander's own source`);
      if (ids.has(s.id)) throw new HttpError(400, "invalid_input", `duplicate source id ${s.id}`);
      ids.add(s.id);
      if (s.kind === "docker" && !s.container) throw new HttpError(400, "invalid_input", `source ${s.id}: a docker source needs a container`);
      if (s.sudo && s.helper) throw new HttpError(400, "invalid_input", `source ${s.id}: choose sudo or the docker helper, not both`);
      if (s.kind === "local" && (s.container || s.user || s.sudo || s.helper)) throw new HttpError(400, "invalid_input", `source ${s.id}: container, user, sudo and helper are for docker sources`);
    }
    await this.deps.store.files.mutex.run("settings:direct-sources", () => this.deps.store.files.writeJson(SOURCES_FILE, SourcesFile, parsed));
    this.sources = parsed.sources;
  }

  private commanderSource(): Pick<TmuxSource, "kind" | "socket"> {
    return { kind: "local", socket: this.deps.commanderSocket ?? COMMANDER_SOCKET };
  }

  private sourceById(id: string): Pick<TmuxSource, "kind" | "container" | "user" | "socket" | "sudo" | "helper"> | null {
    if (id === COMMANDER_SOURCE_ID) return this.commanderSource();
    const s = this.sources.find((x) => x.id === id) ?? this.autoById.get(id);
    return s ? this.effective(s) : null;
  }

  /**
   * A docker source saved with sudo goes through the docker helper once the helper is installed:
   * on installs whose service cannot use sudo (NoNewPrivileges), that is the only way in.
   */
  private effective<T extends Pick<TmuxSource, "kind" | "sudo" | "helper">>(s: T): T {
    if (s.kind !== "docker" || !s.sudo || s.helper || !existsSync(this.helperSocket)) return s;
    const { sudo: _sudo, ...rest } = s;
    return { ...(rest as T), helper: true };
  }

  /** The one root command that lets Commander reach a docker source it cannot reach now, if one can. */
  private fixFor(s: TmuxSource, error: string): string | null {
    if (s.kind !== "docker" || !s.container) return null;
    const e = this.effective(s);
    const sudoBlocked = /effective uid is not 0|no new privileges|nosuid/i.test(error);
    const refused = /docker helper|not allowed|aicommander-docker/i.test(error);
    if (!(e.helper && refused) && !sudoBlocked && !/permission denied.*docker/i.test(error)) return null;
    return helperSetupFor({ ...e, sudo: false, helper: true }, HELPER_SETUP);
  }

  /** A source this project may use: its own or shared configured sources, or one found in its containers. */
  hasSource(id: string, projectId: string): boolean {
    if (this.sources.some((s) => s.id === id && (!s.projectId || s.projectId === projectId))) return true;
    return (this.auto.get(projectId)?.sources ?? []).some((s) => s.id === id);
  }

  sourceInfo(id: string): { kind: "commander" | "local" | "docker" } | null {
    if (id === COMMANDER_SOURCE_ID) return { kind: "commander" };
    const s = this.sources.find((x) => x.id === id) ?? this.autoById.get(id);
    return s ? { kind: s.kind } : null;
  }

  /**
   * The project's linked containers, each searched for tmux servers: its default user first, then
   * the usual login uids. A container that is not on this server is left out silently; one that
   * cannot be reached is shown with the reason.
   */
  private async autoSources(projectId: ProjectId): Promise<TmuxSource[]> {
    if (!this.deps.linkedContainers) return [];
    const hit = this.auto.get(projectId);
    if (hit && (Date.now() - hit.at < AUTO_TTL_MS || hit.pending)) return hit.pending ?? hit.sources;
    const pending = this.findAutoSources(projectId);
    this.auto.set(projectId, { at: hit?.at ?? 0, sources: hit?.sources ?? [], pending });
    try {
      const sources = await pending;
      this.auto.set(projectId, { at: Date.now(), sources });
      for (const s of sources) this.autoById.set(s.id, s);
      return sources;
    } catch {
      this.auto.set(projectId, { at: Date.now(), sources: hit?.sources ?? [] });
      return hit?.sources ?? [];
    }
  }

  /** Forget what was found, so the next view searches the containers again (after a link change). */
  refreshAuto(projectId?: string): void {
    if (projectId) this.auto.delete(projectId);
    else this.auto.clear();
  }

  /**
   * The containers root allowed through the docker helper (its root-owned config, readable by all),
   * each with the users allowed there ("*" = any). Null when there is no config to read.
   */
  private helperAllowed(): Map<string, Set<string>> | null {
    let text: string;
    try {
      text = readFileSync(this.helperConf, "utf8");
    } catch {
      return null;
    }
    const out = new Map<string, Set<string>>();
    for (const raw of text.split("\n")) {
      const f = raw.split("#", 1)[0]!.trim().split(/\s+/);
      if (f[0] !== "container" || (f.length !== 2 && f.length !== 3) || !CONTAINER_NAME.test(f[1]!)) continue;
      if (!out.has(f[1]!)) out.set(f[1]!, new Set());
      out.get(f[1]!)!.add(f[2] ?? "*");
    }
    return out;
  }

  private async findAutoSources(projectId: ProjectId): Promise<TmuxSource[]> {
    const linked = await this.deps.linkedContainers!(projectId).catch(() => [] as Array<{ name: string; explicit: boolean }>);
    const explicit = new Set(linked.filter((l) => l.explicit).map((l) => l.name));
    const linkedNames = new Set(linked.map((l) => l.name));
    const mode = this.deps.autoDocker?.mode ?? (process.getuid?.() === 0 ? "direct" : existsSync(this.helperSocket) ? "helper" : "sudo");
    // Through the helper, only what root allowed can be read: those containers are searched first
    // (every project sees them unless another project linked them by name); nothing else is probed.
    const allowed = mode === "helper" ? (this.helperAllowed() ?? new Map<string, Set<string>>()) : null;
    const elsewhere = allowed ? await (this.deps.linkedElsewhere?.(projectId) ?? Promise.resolve(new Set<string>())).catch(() => new Set<string>()) : new Set<string>();
    const order: string[] = [];
    const add = (n: string) => {
      if (CONTAINER_NAME.test(n) && !order.includes(n)) order.push(n);
    };
    for (const n of allowed?.keys() ?? []) if (linkedNames.has(n) || !elsewhere.has(n)) add(n);
    for (const l of linked) if (l.explicit) add(l.name);
    let members = 0;
    for (const l of linked) if (!l.explicit && !order.includes(l.name) && members++ < 30) add(l.name);
    const mine = this.sources.filter((s) => s.kind === "docker" && (!s.projectId || s.projectId === projectId));
    const defaultUsers = ["", ...(this.deps.probeUsers ?? ["1000", "1001", "1002", "1003"])];
    const perContainer = await Promise.all(
      order.map(async (container): Promise<TmuxSource[]> => {
        const mk = (user: string): TmuxSource => ({
          id: autoId(container, user),
          label: user ? `${container} (user ${user})` : container,
          kind: "docker",
          container,
          ...(user ? { user } : {}),
          ...(mode === "sudo" ? { sudo: true } : mode === "helper" ? { helper: true } : {}),
          projectId,
        });
        const allowedUsers = allowed?.get(container);
        if (allowed && !allowedUsers) {
          // Not allowed through the helper: never probed. A container the owner linked by name
          // (not a CI run) is shown once so the single root command can include it.
          return explicit.has(container) && !looksThrowaway(container) ? [mk("")] : [];
        }
        const users = (allowedUsers && !allowedUsers.has("*") ? [...allowedUsers] : defaultUsers);
        if (!users.length) return [];
        const keep = explicit.has(container) || !!allowedUsers;
        const first = await this.tmuxSessions(this.effective(mk(users[0]!)));
        if ("error" in first) {
          // Not on this server (another host's container): nothing to show here.
          if (/no such container|not running|is paused/i.test(first.error)) return [];
          return keep && !looksThrowaway(container) ? [mk(users[0]!)] : [];
        }
        const found: TmuxSource[] = first.sessions.length ? [mk(users[0]!)] : [];
        for (const u of users.slice(1)) {
          const r = await this.tmuxSessions(this.effective(mk(u)));
          if ("sessions" in r && r.sessions.length) found.push(mk(u));
        }
        if (found.length) return found;
        // Searched and empty: a container linked by name or allowed by root is still listed (as
        // "no sessions yet"), unless a saved source already names it; stack members are not.
        return keep && !mine.some((s) => s.container === container) ? [mk(users[0]!)] : [];
      }),
    );
    return perContainer.flat();
  }

  // ---- listing ---------------------------------------------------------------

  private run(argv: string[], timeoutMs = 8000): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(argv[0]!, argv.slice(1), { env: bridgeEnv(), timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
        let errText = String(stderr || (err && code === null ? err.message : ""));
        // A refusal from a root helper older than this Commander: say so, with the one command that fixes it.
        const update = code !== 0 && /docker helper refused: only Commander's own tmux commands/.test(errText) ? this.helperUpdate() : null;
        if (update) errText = `${errText.trim()}. The docker helper installed on this server is older than this Commander version; run this once as root, then try again: ${update}`;
        resolve({ code, stdout: String(stdout), stderr: errText });
      });
    });
  }

  private helperCheck: { at: number; command: string | null } | null = null;

  /**
   * The root command that brings the installed docker helper up to this Commander version, when the installed
   * copy (root-owned, readable by all) differs from this version's deploy/account/docker-helper.py. Null when it
   * matches, or when no helper is installed or used here.
   */
  helperUpdate(): string | null {
    if (this.helperCheck && Date.now() - this.helperCheck.at < 30_000) return this.helperCheck.command;
    let command: string | null = null;
    try {
      if (existsSync(this.helperSocket)) {
        const installed = readFileSync(this.helperPath, "utf8");
        const mine = readFileSync(HELPER_SOURCE, "utf8");
        if (helperBody(installed) !== helperBody(mine)) command = `bash ${HELPER_SETUP} --refresh`;
      }
    } catch {
      command = null; // not installed (or not readable): nothing to compare
    }
    this.helperCheck = { at: Date.now(), command };
    return command;
  }

  private async tmuxSessions(src: Pick<TmuxSource, "kind" | "container" | "user" | "socket" | "sudo" | "helper">): Promise<{ sessions: TmuxSession[] } | { error: string }> {
    const r = await this.run(listArgv(src, this.bin));
    if (r.code === 0) return { sessions: parseList(r.stdout) };
    if (noServer(r.stderr)) return { sessions: [] };
    const msg = r.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300) || `exit ${r.code ?? "?"}`;
    return { error: /sudo/.test(msg) && /password/.test(msg) ? `${msg} (the sudoers rule shown for this source is not installed)` : msg };
  }

  /** Every native session the owner can open from this project: Commander's own, then each source's. */
  async view(projectId: ProjectId): Promise<{ sources: SourceView[]; paused: boolean }> {
    const own = await this.tmuxSessions(this.commanderSource());
    const mine = this.sessions.filter((s) => s.projectId === projectId);
    const running = new Map(("sessions" in own ? own.sessions : []).map((s) => [s.name, s]));
    const commander: SourceView = {
      id: COMMANDER_SOURCE_ID,
      label: "Started from Commander",
      kind: "commander",
      projectId,
      state: "error" in own ? "error" : "ok",
      ...("error" in own ? { error: own.error } : {}),
      sessions: await Promise.all(
        mine.map(async (d) => {
          const live = running.get(d.name);
          const account = d.accountId ? await this.deps.accountEnv(d.accountId).then((a) => a.label).catch(() => "account removed") : "server default sign-in";
          return {
            ...(live ?? { name: d.name, attachedClients: 0, createdAt: null, command: "", path: d.workdir, claude: true }),
            direct: { id: d.id, title: d.title, account, nativeSessionId: d.nativeSessionId, workdir: d.workdir, createdAt: d.createdAt, running: !!live },
          };
        }),
      ),
    };
    const auto = await this.autoSources(projectId);
    const others = await Promise.all(
      [...this.sources.filter((s) => !s.projectId || s.projectId === projectId), ...auto]
        .map(async (s): Promise<SourceView | null> => {
          const r = await this.tmuxSessions(this.effective(s));
          // A saved source for a CI run's container that the helper refuses is noise, not a task.
          if ("error" in r && s.container && looksThrowaway(s.container) && /not allowed/i.test(r.error)) return null;
          const fix = "error" in r ? this.fixFor(s, r.error) : null;
          const hint = fix ? null : sudoersFor(this.deps.account ?? os.userInfo().username, this.effective(s), this.bin.docker);
          const setup = fix ?? helperSetupFor(this.effective(s), HELPER_SETUP);
          return {
            id: s.id,
            label: s.label,
            kind: s.kind,
            projectId: s.projectId ?? null,
            state: "error" in r ? "error" : "ok",
            ...("error" in r ? { error: r.error } : {}),
            ...(hint ? { sudoers: hint } : {}),
            ...(setup ? { setup } : {}),
            sessions: "sessions" in r ? r.sessions : [],
          };
        }),
    );
    // A saved source and the search can both cover a container (a saved source may name another
    // user or socket and see nothing). Where one of them finds sessions, the empty ones and the
    // search's duplicates of a saved source's sessions are left out.
    const all = [...this.sources.filter((s) => !s.projectId || s.projectId === projectId), ...auto];
    const containerOf = new Map(all.map((s) => [s.id, s.kind === "docker" ? (s.container ?? null) : null]));
    const kept = others.filter((x): x is SourceView => x !== null);
    const busy = new Set(kept.filter((x) => x.sessions.length).map((x) => containerOf.get(x.id)).filter(Boolean));
    const savedNames = new Map<string, Set<string>>();
    for (const x of kept) {
      const c = containerOf.get(x.id);
      if (c && !x.id.startsWith("auto-")) for (const t of x.sessions) (savedNames.get(c) ?? savedNames.set(c, new Set()).get(c)!).add(t.name);
    }
    const shown = kept.filter((x) => {
      const c = containerOf.get(x.id);
      if (!c || x.state !== "ok") return true;
      if (!x.sessions.length) return !busy.has(c);
      if (x.id.startsWith("auto-")) return !x.sessions.every((t) => savedNames.get(c)?.has(t.name));
      return true;
    });
    return { sources: [commander, ...shown], paused: this.deps.paused() };
  }

  /** The last lines a session's pane shows (read-only; never types anything). */
  async capture(source: string, session: string, lines = 60): Promise<string[] | null> {
    const src = this.sourceById(source);
    if (!src || !NAME.test(session)) return null;
    const r = await this.run(tmuxArgv(src, this.bin, ["capture-pane", "-p", "-J", "-t", `=${session}:`, "-S", `-${Math.max(1, Math.min(200, lines))}`]), 5000);
    return r.code === 0 ? previewLines(r.stdout) : null;
  }

  private readonly chats = new Map<string, { messages: ChatMessage[]; at: number }>();

  /**
   * The conversation of a session as its own screen shows it: the owner's messages and the agent's
   * replies, read from the tmux scrollback (no model involved). The screen holds only the latest
   * part, so what was read before is kept while Commander runs.
   */
  async chat(projectId: ProjectId, source: string, session: string): Promise<{ messages: ChatMessage[]; at: string } | null> {
    if (!NAME.test(session)) return null;
    if (source === COMMANDER_SOURCE_ID ? !this.sessions.some((d) => d.projectId === projectId && d.name === session) : !this.hasSource(source, projectId)) return null;
    const src = this.sourceById(source);
    if (!src) return null;
    // The docker helper allows at most 200 lines of scrollback; Commander's own and local tmux more.
    const depth = src.helper ? 200 : 3000;
    const r = await this.run(tmuxArgv(src, this.bin, ["capture-pane", "-p", "-J", "-t", `=${session}:`, "-S", `-${depth}`]), 6000);
    const key = `${projectId}|${source}|${session}`;
    const kept = this.chats.get(key)?.messages ?? [];
    if (r.code !== 0) return kept.length ? { messages: kept, at: new Date(this.chats.get(key)!.at).toISOString() } : null;
    const messages = mergeChat(kept, parseClaudeScreen(r.stdout.replace(/\r/g, "").split("\n")));
    this.chats.set(key, { messages, at: Date.now() });
    if (this.chats.size > 200) this.chats.delete(this.chats.keys().next().value!);
    return { messages, at: new Date().toISOString() };
  }

  /** Every session of the project with what it is doing now, for the project screen. */
  private readonly liveInFlight = new Map<string, Promise<LiveResult>>();

  /**
   * The project's sessions and what each screen shows now. Viewers and the observer share one read: a read
   * still in flight is reused instead of starting a second one (each read is a tmux or docker call per session).
   */
  live(projectId: ProjectId): Promise<LiveResult> {
    const running = this.liveInFlight.get(projectId);
    if (running) return running;
    const p = this.liveNow(projectId).finally(() => {
      if (this.liveInFlight.get(projectId) === p) this.liveInFlight.delete(projectId);
    });
    this.liveInFlight.set(projectId, p);
    return p;
  }

  private readonly waits = new Map<string, WaitingItem>();

  /** Remembers which of a project's sessions wait on the owner (from a live read). */
  private noteWaiting(projectId: ProjectId, rows: LiveSession[]): void {
    const now = new Date().toISOString();
    const seen = new Set<string>();
    for (const r of rows) {
      if (r.state !== "waiting") continue;
      const key = `${projectId}|${r.source}|${r.name}`;
      seen.add(key);
      const ask = askOf(r.preview);
      this.waits.set(key, {
        projectId,
        source: r.source,
        sourceLabel: r.sourceLabel,
        session: r.name,
        title: r.title,
        since: this.waits.get(key)?.since ?? now,
        seenAt: now,
        question: ask?.question ?? null,
        options: ask?.options ?? [],
        lines: (r.preview ?? []).filter((l) => l.trim()).slice(-14),
      });
    }
    for (const k of [...this.waits.keys()]) if (k.startsWith(`${projectId}|`) && !seen.has(k)) this.waits.delete(k);
  }

  /** Every session that waits on the owner, oldest first. A wait not seen for 5 minutes is dropped (its project is not read). */
  waiting(): WaitingItem[] {
    const cutoff = Date.now() - 5 * 60_000;
    for (const [k, w] of this.waits) if (Date.parse(w.seenAt) < cutoff) this.waits.delete(k);
    return [...this.waits.values()].sort((a, b) => a.since.localeCompare(b.since));
  }

  /**
   * The owner's answer to a session's question: one key (an option number, arrows, Tab, Escape, Enter) or a line of
   * text pasted and sent with Enter. Only while the screen still shows a question, so a late tap never types into
   * a session that moved on.
   */
  async answer(projectId: ProjectId, source: string, session: string, a: { key?: string; text?: string }): Promise<void> {
    if (!NAME.test(session)) throw new HttpError(400, "invalid_input", "invalid session name");
    const mine = source === COMMANDER_SOURCE_ID ? this.sessions.some((d) => d.projectId === projectId && d.name === session) : this.hasSource(source, projectId);
    const src = mine ? this.sourceById(source) : null;
    if (!src) throw new HttpError(404, "not_found", "that session is not part of this project");
    const lines = await this.capture(source, session);
    if (paneState(lines, true) !== "waiting") {
      this.waits.delete(`${projectId}|${source}|${session}`);
      throw new HttpError(409, "conflict", "that session no longer waits for an answer");
    }
    if (a.key !== undefined) {
      if (!ANSWER_KEY.test(a.key)) throw new HttpError(400, "invalid_input", "not an answer key");
      const r = await this.run(tmuxArgv(src, this.bin, ["send-keys", "-t", `=${session}:`, a.key]));
      if (r.code !== 0) throw new HttpError(409, "conflict", `could not reach that session: ${r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 200) || `exit ${r.code}`}`);
    } else if (a.text !== undefined && a.text.trim()) {
      await this.pasteText(source, session, a.text);
      await this.pressEnter(source, session);
    } else throw new HttpError(400, "invalid_input", "an answer needs a key or text");
    this.waits.delete(`${projectId}|${source}|${session}`);
  }

  private async liveNow(projectId: ProjectId): Promise<LiveResult> {
    const v = await this.view(projectId);
    const rows: LiveSession[] = [];
    for (const src of v.sources) {
      if (src.state !== "ok") continue;
      for (const t of src.sessions) {
        const running = t.direct ? t.direct.running : true;
        rows.push({
          source: src.id,
          sourceLabel: src.label,
          sourceKind: src.kind,
          name: t.name,
          title: t.direct?.title ?? t.name,
          claude: t.claude,
          command: t.command,
          path: t.path,
          running,
          state: running ? "unknown" : "stopped",
          attachedClients: t.attachedClients,
          createdAt: t.createdAt,
          preview: null,
          ...(t.direct ? { direct: t.direct } : {}),
        });
      }
    }
    // A few panes at a time: each one is a tmux (or docker exec) call.
    let next = 0;
    const worker = async () => {
      while (next < rows.length) {
        const row = rows[next++]!;
        if (!row.running) continue;
        row.preview = await this.capture(row.source, row.name).catch(() => null);
        row.state = paneState(row.preview, row.running);
        // Claude Code runs as node (or a wrapper such as pi-claude): its screen says what it is.
        if (!row.claude && row.preview && looksLikeClaude(row.preview) && !shellAtPrompt(row.preview, row.command)) row.claude = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, rows.length) }, worker));
    await this.rememberNatives(projectId, rows, v.sources);
    // One root command for everything Commander cannot reach yet (each container once).
    const fixes = [...new Set(v.sources.filter((x) => x.state === "error" && x.setup).map((x) => x.setup!))];
    const fix = fixes.length ? { command: fixes.join(" && "), sources: v.sources.filter((x) => x.state === "error" && x.setup).map((x) => x.label) } : null;
    this.noteWaiting(projectId, rows);
    return { sources: v.sources, sessions: rows, paused: v.paused, fix, helperUpdate: this.helperUpdate() };
  }

  /**
   * Adds the agent channel to a session that Commander did not start, inside its own tmux server:
   * a background window, as the session's own user, writes the session's token into its 0600 token file in the
   * account folder and removes any "commander" setting from the folder's shared (local scope) configuration, then
   * closes. Nothing is typed into the session itself. The session gets its tools, under its own identity, from its
   * next start by Commander (its own --mcp-config).
   */
  async installChannel(source: string, session: string, folder: string, url: string, token: string, config = ".claude"): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!CONFIG_SUFFIX.test(config)) return { ok: false, reason: "invalid account folder" };
    const src = this.sourceById(source);
    if (!src || source === COMMANDER_SOURCE_ID) return { ok: false, reason: "not a session source" };
    if (!NAME.test(session)) return { ok: false, reason: "invalid session name" };
    if (!/^\/[A-Za-z0-9._\/@+-]{0,500}$/.test(folder)) return { ok: false, reason: "the session's folder name has characters Commander does not pass on" };
    if (!/^https?:\/\/[A-Za-z0-9.[\]:-]+(:[0-9]{1,5})?\/agent-channel\/mcp$/.test(url)) return { ok: false, reason: "no channel address this session can reach" };
    if (!/^acht_[A-Za-z0-9_-]{43}$/.test(token)) return { ok: false, reason: "invalid token" };
    const key = `install:${source}`;
    const prev = this.delivering.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      await this.run(tmuxArgv(src, this.bin, ["set-option", "-gu", "@achan-ok"]));
      const claude = this.deps.binaries?.sessionClaude ?? "claude";
      // A window started from docker exec gets docker's default PATH: Claude Code's native installer uses ~/.local/bin.
      // The session's account (config folder): local scope lives in that folder's .claude.json.
      const env = config === ".claude" ? "" : `export CLAUDE_CONFIG_DIR="$HOME/${config}"; `;
      // The shared setting goes (a session started by hand in this folder must not borrow an identity); the token goes
      // into the session's own 0600 file next to the account's settings, read by its --mcp-config and its hooks.
      const cmd = `PATH="$HOME/.local/bin:$PATH"; ${env}${claude} mcp remove --scope local commander >/dev/null 2>&1; (umask 077; mkdir -p "$HOME/${config}" && printf '%s' '${token}' > "${tokenFile(config, session)}") 2>/dev/null; tmux set-option -g @achan-ok $?`;
      const r = await this.run(tmuxArgv(src, this.bin, ["new-window", "-d", "-n", "achan-connect", "-c", folder, "-t", `=${session}:`, cmd]));
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 200) || `exit ${r.code}`);
      for (let i = 0; i < 40; i++) {
        await new Promise((res) => setTimeout(res, 500));
        const o = await this.run(tmuxArgv(src, this.bin, ["show-options", "-gv", "@achan-ok"]));
        const v = o.code === 0 ? o.stdout.trim() : "";
        if (v === "0") return;
        if (v) throw new Error(`the session's token file could not be written (exit ${v})`);
      }
      throw new Error("the channel setting did not finish within 20 seconds");
    });
    this.delivering.set(key, run);
    try {
      await run;
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    } finally {
      if (this.delivering.get(key) === run) this.delivering.delete(key);
    }
  }

  /**
   * Reads what a native session's Claude Code remembered so far (IMPORT_COMMAND), so it can be kept
   * in Commander before its own auto-memory is turned off. null text: nothing was found.
   */
  async readAutoMemory(source: string, session: string, folder: string): Promise<{ ok: true; text: string | null } | { ok: false; reason: string }> {
    const src = this.sourceById(source);
    if (!src || source === COMMANDER_SOURCE_ID) return { ok: false, reason: "not a session source" };
    if (!NAME.test(session)) return { ok: false, reason: "invalid session name" };
    if (!/^\/[A-Za-z0-9._\/@+-]{0,500}$/.test(folder)) return { ok: false, reason: "the session's folder name has characters Commander does not pass on" };
    const key = `install:${source}`;
    const prev = this.delivering.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async (): Promise<string | null> => {
      await this.run(tmuxArgv(src, this.bin, ["set-option", "-gu", "@achan-imp"]));
      const r = await this.run(tmuxArgv(src, this.bin, ["new-window", "-d", "-n", "achan-import", "-c", folder, "-t", `=${session}:`, IMPORT_COMMAND]));
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 200) || `exit ${r.code}`);
      for (let i = 0; i < 30; i++) {
        await new Promise((res) => setTimeout(res, 500));
        const o = await this.run(tmuxArgv(src, this.bin, ["show-options", "-gv", "@achan-imp"]));
        const v = o.code === 0 ? o.stdout.trim() : "";
        if (v === "2") return null;
        if (v === "0") {
          const b = await this.run(tmuxArgv(src, this.bin, ["show-buffer", "-b", IMPORT_BUFFER]));
          await this.run(tmuxArgv(src, this.bin, ["delete-buffer", "-b", IMPORT_BUFFER]));
          if (b.code !== 0) throw new Error("could not read the copied memory");
          return b.stdout;
        }
        if (v) throw new Error("could not copy the session's existing memory");
      }
      throw new Error("copying the session's existing memory did not finish within 15 seconds");
    });
    const done = run.then(
      () => undefined,
      () => undefined,
    );
    this.delivering.set(key, done);
    try {
      return { ok: true, text: await run };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    } finally {
      if (this.delivering.get(key) === done) this.delivering.delete(key);
    }
  }

  /**
   * Turns Claude Code's auto-memory off in a native session's folder (MEMORY_COMMAND), from a
   * background window of its own tmux server, as the session's own user. Nothing is typed into the
   * session. A running session follows it once it reloads its settings or restarts.
   */
  async disableAutoMemory(source: string, session: string, folder: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const src = this.sourceById(source);
    if (!src || source === COMMANDER_SOURCE_ID) return { ok: false, reason: "not a session source" };
    if (!NAME.test(session)) return { ok: false, reason: "invalid session name" };
    if (!/^\/[A-Za-z0-9._\/@+-]{0,500}$/.test(folder)) return { ok: false, reason: "the session's folder name has characters Commander does not pass on" };
    const key = `install:${source}`;
    const prev = this.delivering.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      await this.run(tmuxArgv(src, this.bin, ["set-option", "-gu", "@achan-mem"]));
      const r = await this.run(tmuxArgv(src, this.bin, ["new-window", "-d", "-n", "achan-memory", "-c", folder, "-t", `=${session}:`, MEMORY_COMMAND]));
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 200) || `exit ${r.code}`);
      for (let i = 0; i < 20; i++) {
        await new Promise((res) => setTimeout(res, 500));
        const o = await this.run(tmuxArgv(src, this.bin, ["show-options", "-gv", "@achan-mem"]));
        const v = o.code === 0 ? o.stdout.trim() : "";
        if (v === "0") return;
        if (v) throw new Error("could not write .claude/settings.local.json in the session's folder");
      }
      throw new Error("turning auto-memory off did not finish within 10 seconds");
    });
    this.delivering.set(key, run);
    try {
      await run;
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    } finally {
      if (this.delivering.get(key) === run) this.delivering.delete(key);
    }
  }

  // ---- native sessions: start and restart on the owner's request -----------------

  private nativeResumes(rec: NativeRecord): "own" | "latest" | "new" {
    if (rec.resumeId) return "own";
    // --continue takes the folder's latest conversation, which may belong to another session there.
    const shared = this.natives.some((o) => o !== rec && o.projectId === rec.projectId && o.path === rec.path);
    return shared ? "new" : "latest";
  }

  /**
   * Remembers every Claude Code session seen in the project's sources (Commander's own are kept
   * elsewhere), looks up its conversation id now and then, and lists the remembered ones that are
   * not running as stopped, so they can be started again.
   */
  private async rememberNatives(projectId: ProjectId, rows: LiveSession[], sources: SourceView[]): Promise<void> {
    let changed = false;
    const now = nowTimestamp();
    for (const row of rows) {
      if (!row.direct && !row.claude && row.source !== COMMANDER_SOURCE_ID) {
        // Claude Code was closed by hand and its tmux session stays (a shell): still the remembered agent, so it can be started again.
        const known = this.natives.find((r) => r.projectId === projectId && r.source === row.source && r.name === row.name);
        if (known) row.state = "stopped";
        if (known) row.native = { resumes: this.nativeResumes(known), account: known.resumeId ? (known.config ?? ".claude") : null, ...(known.startedAt ? { startedAt: known.startedAt } : {}),  };
      }
      if (row.direct || !row.claude || !row.running || row.source === COMMANDER_SOURCE_ID || row.name.startsWith(SIGNIN_PREFIX)) continue;
      if (!/^\/[A-Za-z0-9._\/@+-]{0,500}$/.test(row.path)) continue;
      let rec = this.natives.find((r) => r.projectId === projectId && r.source === row.source && r.name === row.name);
      if (!rec) {
        if (this.natives.length >= 100) continue;
        rec = { projectId, source: row.source, name: row.name, path: row.path, resumeId: null, config: null, idAt: null, seenAt: now };
        this.natives.push(rec);
        changed = true;
      } else if (rec.path !== row.path) {
        rec.path = row.path;
        changed = true;
      }
      rec.seenAt = now;
      row.native = { resumes: this.nativeResumes(rec), account: rec.resumeId ? (rec.config ?? ".claude") : null, ...(rec.startedAt ? { startedAt: rec.startedAt } : {}),  };
      if (!rec.idAt || Date.now() - Date.parse(rec.idAt) > SID_TTL_MS) {
        // Its launch flags (--agent, ...) read once while it runs, so a Start after it was closed by hand keeps them.
        const r = rec;
        void this.lookupSid(r)
          .catch(() => {})
          .then(() => (r.flags ? undefined : this.readFlags(r)))
          .catch(() => {});
      }
    }
    const ok = new Map(sources.filter((x) => x.state === "ok").map((x) => [x.id, x]));
    for (const rec of this.natives) {
      if (rec.projectId !== projectId || !ok.has(rec.source)) continue;
      if (rows.some((r) => r.source === rec.source && r.name === rec.name)) continue;
      const src = ok.get(rec.source)!;
      rows.push({
        source: rec.source,
        sourceLabel: src.label,
        sourceKind: src.kind,
        name: rec.name,
        title: rec.name,
        claude: true,
        command: "",
        path: rec.path,
        running: false,
        state: "stopped",
        attachedClients: 0,
        createdAt: null,
        preview: null,
        native: { resumes: this.nativeResumes(rec), account: rec.resumeId ? (rec.config ?? ".claude") : null, ...(rec.startedAt ? { startedAt: rec.startedAt } : {}),  },
      });
    }
    if (changed) await this.saveNatives().catch(() => {});
  }

  private async readFlags(rec: NativeRecord): Promise<void> {
    const snap = await this.snapshot(rec.projectId, rec.source, rec.name);
    if (!snap) return;
    const parsed = parseLaunchArgv(snap.argv);
    if ("unknown" in parsed) return;
    const next = parsed.flags.map(([f, v]) => (v === undefined ? { f } : { f, v }));
    if (JSON.stringify(next) === JSON.stringify(rec.flags ?? null)) return;
    rec.flags = next;
    await this.saveNatives();
  }

  private async saveNatives(): Promise<void> {
    const v = NativeFile.parse({ schemaVersion: 1, sessions: this.natives });
    await this.deps.store.files.mutex.run("settings:direct-native", () => this.deps.store.files.writeJson(NATIVE_FILE, NativeFile, v));
  }

  /**
   * Which Claude Code conversation runs in the session now (sidCommand, in a hidden window of its
   * own tmux server). Keeps the last one found when Claude Code is not running there.
   */
  private async lookupSid(rec: NativeRecord): Promise<void> {
    const src = this.sourceById(rec.source);
    const key = `${rec.projectId}|${rec.source}|${rec.name}`;
    if (!src || this.sidLookups.has(key)) return;
    this.sidLookups.add(key);
    // A session option of its own, so no lock with the other hidden windows is needed.
    try {
      const t = `=${rec.name}:`;
      await this.run(tmuxArgv(src, this.bin, ["set-option", "-u", "-t", t, SID_OPTION]));
      const r = await this.run(tmuxArgv(src, this.bin, ["new-window", "-d", "-n", "achan-sid", "-t", t, sidCommand(rec.name)]));
      if (r.code !== 0) return;
      for (let i = 0; i < 20; i++) {
        await new Promise((res) => setTimeout(res, 250));
        const o = await this.run(tmuxArgv(src, this.bin, ["show-options", "-v", "-t", t, SID_OPTION]));
        const v = o.code === 0 ? o.stdout.trim() : "";
        if (!v) continue;
        const [id = "", config = ""] = v.split(" ");
        if (NATIVE_ID.test(id) && CONFIG_SUFFIX.test(config)) {
          rec.resumeId = id;
          rec.config = config;
        }
        rec.idAt = nowTimestamp();
        await this.saveNatives().catch(() => {});
        return;
      }
    } finally {
      this.sidLookups.delete(key);
    }
  }

  /**
   * Starts a remembered Claude Code session again (the owner pressed Start or Restart): in its tmux
   * server, under its name, in its folder, continuing its own conversation where Commander knows it.
   * A running one is restarted in place (tmux respawn-pane: attached terminals stay attached).
   */
  async startNative(projectId: ProjectId, source: string, name: string): Promise<{ restarted: boolean; resumes: "own" | "latest" | "new"; launch: string[]; launchKnown: boolean; hooks: boolean }> {
    if (this.deps.paused()) throw new HttpError(423, "unavailable", "AI actions are paused (Backup & Recovery). Resume them to start a session.", true);
    const rec = this.natives.find((r) => r.projectId === projectId && r.source === source && r.name === name);
    if (!rec) throw new HttpError(404, "not_found", "Commander has not seen a Claude Code session by that name in this project");
    const src = this.hasSource(source, projectId) ? this.sourceById(source) : null;
    if (!src) throw new HttpError(409, "conflict", "that session's source is not reachable now; open the project screen again");
    const list = await this.tmuxSessions(src);
    if ("error" in list) throw new HttpError(502, "unavailable", `could not reach that session's tmux: ${list.error}`);
    const running = list.sessions.some((t) => t.name === name);
    if (running) {
      // The conversation may have changed since the last look (/clear starts a new one).
      this.sidLookups.delete(`${projectId}|${source}|${name}`);
      await this.lookupSid(rec).catch(() => {});
    }
    // Its launch flags (--agent, --model, permission mode, ...) are carried exactly: a restart without them would
    // run the session as another agent, without its definition's limits. Read from the running process; for a
    // stopped one, the flags last read. When they cannot be read or carried exactly, nothing is restarted.
    let flags: LaunchFlag[];
    let snap: Awaited<ReturnType<DirectService["snapshot"]>> = null;
    if (running) {
      try {
        snap = await this.snapshot(projectId, source, name);
      } catch (e) {
        throw new HttpError(409, "conflict", `${name} was not restarted: its launch settings could not be read (${e instanceof Error ? e.message.slice(0, 160) : "error"}), and a restart without them could drop --agent and its limits`);
      }
    }
    // Its tmux session is there but Claude Code was closed in it (a shell): started again in place, as a stopped one is.
    if (snap) {
      const parsed = parseLaunchArgv(snap.argv);
      if ("unknown" in parsed) throw new HttpError(409, "conflict", `${name} was not restarted: its launch settings cannot be carried over exactly (${parsed.unknown.join(", ")}). Restart it in its own terminal.`);
      flags = parsed.flags;
      rec.flags = flags.map(([f, v]) => (v === undefined ? { f } : { f, v }));
    } else flags = (rec.flags ?? []).map((x) => (x.v === undefined ? [x.f] : [x.f, x.v]) as LaunchFlag);
    if (!validFlags(flags)) throw new HttpError(409, "conflict", `${name} was not started: its remembered launch settings are not ones Commander can pass on`);
    const ch = await this.prepareChannel(rec);
    const hooks = ch?.hooks;
    const resumes = this.nativeResumes(rec);
    const cmd = runCommand(resumes === "own" ? { id: rec.resumeId!, config: rec.config ?? ".claude" } : resumes === "latest" ? "continue" : "new", rec.config ?? ".claude", flags, hooks, ch?.channel);
    const r = await this.run(
      tmuxArgv(src, this.bin, running ? ["respawn-pane", "-k", "-t", `=${name}:`, "-c", rec.path, cmd] : ["new-session", "-d", "-s", name, "-c", rec.path, cmd]),
    );
    if (r.code !== 0) throw new HttpError(502, "unavailable", `tmux could not start ${name}: ${r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 300) || `exit ${r.code}`}`);
    rec.seenAt = nowTimestamp();
    rec.startedAt = rec.seenAt;
    rec.idAt = null; // look again once it runs
    await this.saveNatives().catch(() => {});
    return { restarted: !!snap, resumes, launch: flags.map(([f, v]) => (v === undefined ? f : `${f} ${v}`)), launchKnown: !!snap || rec.flags !== undefined, hooks: !!hooks };
  }

  /**
   * A fresh channel connection (rotated token in the session's token file) for a session that is a channel member,
   * or whose hooks are on: its own --mcp-config, and the hooks when on. Undefined for a session without either.
   * Refuses with the reason rather than starting it without its channel.
   */
  private async prepareChannel(rec: NativeRecord): Promise<{ channel: { url: string; name: string }; hooks?: { url: string; name: string } } | undefined> {
    const member = this.deps.nativeHooks?.member?.(rec.projectId, rec.source, rec.name) ?? false;
    // Commander's hooks are no longer put into a session's own turns (the owner's typing goes to Claude Code
    // with nothing in between); only the Agent Channel is passed on.
    if (!member) return undefined;
    const url = this.deps.nativeHooks?.url(rec.source) ?? null;
    if (!url || !this.deps.nativeHooks) throw new HttpError(409, "conflict", `${rec.name} was not started: it is on the Agent Channel, but there is no channel address its source can reach (AICOMMANDER_ALLOWED_ORIGINS)`);
    const r = await this.deps.nativeHooks.prepare(rec.projectId, rec.source, rec.name, rec.config ?? ".claude", rec.path);
    if (!r.ok) throw new HttpError(409, "conflict", `${rec.name} was not started: its channel connection could not be prepared (${r.reason.slice(0, 200)})`);
    const channel = { url: url.replace(/\/hooks$/, "/mcp"), name: rec.name };
    return { channel };
  }

  /**
   * Commander's hooks for a native session: only off. They ran on every prompt and tool call of the session,
   * so the owner's own typing waited on Commander; the owner's rule is plain Claude Code when typing directly,
   * with Commander delivering outside messages only (into the empty input box).
   */
  async setNativeHooks(projectId: string, source: string, name: string, on: boolean): Promise<{ hooks: boolean; appliesAt: "next start" }> {
    const rec = this.natives.find((r) => r.projectId === projectId && r.source === source && r.name === name);
    if (!rec) throw new HttpError(404, "not_found", "Commander has not seen a Claude Code session by that name in this project");
    if (on) throw new HttpError(409, "conflict", "Commander no longer runs hooks inside a session: what you type goes to Claude Code with nothing in between, and Commander only delivers outside messages when its input box is empty");
    delete rec.hooks;
    await this.saveNatives();
    return { hooks: false, appliesAt: "next start" };
  }

  /** The remembered session's account folder (".claude" when not known), for the agent channel's connect line. */
  nativeConfig(projectId: string, source: string, name: string): string {
    return this.natives.find((r) => r.projectId === projectId && r.source === source && r.name === name)?.config ?? ".claude";
  }

  private readonly accountLists = new Map<string, { at: number; list: Array<{ config: string; signedIn: boolean; email: string | null }> }>();

  /**
   * The Claude accounts signed in for the user of a source's tmux server (a config folder each in its
   * $HOME), read by a hidden window: folder names, whether a sign-in is there, and the account's email.
   * Never reads the sign-in itself.
   */
  async accounts(projectId: ProjectId, source: string, fresh = false): Promise<Array<{ config: string; signedIn: boolean; email: string | null }>> {
    if (source === COMMANDER_SOURCE_ID || !this.hasSource(source, projectId)) throw new HttpError(404, "not_found", "no such session source in this project");
    const hit = this.accountLists.get(source);
    if (hit && !fresh && Date.now() - hit.at < 30_000) return hit.list;
    const src = this.sourceById(source)!;
    const host = this.natives.find((r) => r.projectId === projectId && r.source === source);
    const list = await this.tmuxSessions(src);
    const anchor = "sessions" in list ? (list.sessions.find((t) => t.name === host?.name) ?? list.sessions[0]) : undefined;
    if (!anchor) throw new HttpError(409, "conflict", "no tmux session runs there now to read the accounts from; start one first");
    const key = `install:${source}`;
    const prev = this.delivering.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      await this.run(tmuxArgv(src, this.bin, ["set-option", "-gu", "@achan-acc"]));
      const r = await this.run(tmuxArgv(src, this.bin, ["new-window", "-d", "-n", "achan-accounts", "-t", `=${anchor.name}:`, ACCOUNTS_COMMAND]));
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 200) || `exit ${r.code}`);
      for (let i = 0; i < 20; i++) {
        await new Promise((res) => setTimeout(res, 250));
        const o = await this.run(tmuxArgv(src, this.bin, ["show-options", "-gv", "@achan-acc"]));
        const v = o.code === 0 ? o.stdout.trim() : "";
        if (!v) continue;
        if (v !== "0") throw new Error("could not list the accounts");
        const b = await this.run(tmuxArgv(src, this.bin, ["show-buffer", "-b", ACCOUNTS_BUFFER]));
        await this.run(tmuxArgv(src, this.bin, ["delete-buffer", "-b", ACCOUNTS_BUFFER]));
        if (b.code !== 0) throw new Error("could not read the account list");
        return parseAccounts(b.stdout);
      }
      throw new Error("listing the accounts did not finish within 5 seconds");
    });
    const done = run.then(
      () => undefined,
      () => undefined,
    );
    this.delivering.set(key, done);
    try {
      const got = await run;
      this.accountLists.set(source, { at: Date.now(), list: got });
      return got;
    } catch (e) {
      throw new HttpError(502, "unavailable", e instanceof Error ? e.message : String(e));
    } finally {
      if (this.delivering.get(key) === done) this.delivering.delete(key);
    }
  }

  /**
   * Opens a session that signs another Claude account in, once, in its own config folder
   * (~/.claude-<slug>): Claude Code's own sign-in, which the owner completes in that session's screen.
   */
  async signin(projectId: ProjectId, source: string, slug: string): Promise<{ session: string; config: string }> {
    if (this.deps.paused()) throw new HttpError(423, "unavailable", "AI actions are paused (Backup & Recovery).", true);
    if (!ACCOUNT_SLUG.test(slug)) throw new HttpError(400, "invalid_input", "account name: lowercase letters and digits (up to 20)");
    if (source === COMMANDER_SOURCE_ID || !this.hasSource(source, projectId)) throw new HttpError(404, "not_found", "no such session source in this project");
    const src = this.sourceById(source)!;
    const folder = this.natives.find((r) => r.projectId === projectId && r.source === source)?.path;
    if (!folder) throw new HttpError(409, "conflict", "Commander has not seen a Claude Code session there yet");
    const session = `${SIGNIN_PREFIX}${slug}`;
    const config = `.claude-${slug}`;
    const list = await this.tmuxSessions(src);
    if ("sessions" in list && list.sessions.some((t) => t.name === session)) return { session, config };
    const r = await this.run(tmuxArgv(src, this.bin, ["new-session", "-d", "-s", session, "-c", folder, runCommand("signin", config)]));
    if (r.code !== 0) throw new HttpError(502, "unavailable", `tmux could not open the sign-in: ${r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 300) || `exit ${r.code}`}`);
    this.accountLists.delete(source);
    return { session, config };
  }

  // ---- account switch steps (direct/switch.ts runs them as one recoverable operation) ----------

  /** The source of a remembered native session, checked against the project. */
  private nativeSource(projectId: string, source: string, name: string): { rec: NativeRecord; src: NonNullable<ReturnType<DirectService["sourceById"]>> } {
    const rec = this.natives.find((r) => r.projectId === projectId && r.source === source && r.name === name);
    if (!rec) throw new HttpError(404, "not_found", "Commander has not seen a Claude Code session by that name in this project");
    const src = this.hasSource(source, projectId) ? this.sourceById(source) : null;
    if (!src || source === COMMANDER_SOURCE_ID) throw new HttpError(409, "conflict", "that session's source is not reachable now; open the project screen again");
    return { rec, src };
  }

  /** Runs one of the fixed lines in a hidden window of the session's tmux server and waits for its result option. */
  /**
   * `check`: whether the result is this call's own (a window of an earlier call that timed out can still
   * finish and write the same option and buffer). A result that fails it is discarded and the wait goes on.
   */
  private async hidden(src: NonNullable<ReturnType<DirectService["sourceById"]>>, o: { window: string; target: string; cwd?: string; cmd: string; option: string; global: boolean; buffer?: string; timeoutMs: number; check?: (text: string | null) => boolean }): Promise<{ code: string; text: string | null }> {
    const key = `install:${src.container ?? "local"}:${src.socket ?? ""}`;
    const prev = this.delivering.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      const scope = o.global ? ["-gu"] : ["-u", "-t", `=${o.target}:`];
      const show = o.global ? ["-gv"] : ["-v", "-t", `=${o.target}:`];
      await this.run(tmuxArgv(src, this.bin, ["set-option", ...scope, o.option]));
      const r = await this.run(tmuxArgv(src, this.bin, ["new-window", "-d", "-n", o.window, ...(o.cwd ? ["-c", o.cwd] : []), "-t", `=${o.target}:`, o.cmd]));
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 200) || `exit ${r.code}`);
      for (let i = 0; i < Math.ceil(o.timeoutMs / 250); i++) {
        await new Promise((res) => setTimeout(res, 250));
        const v = await this.run(tmuxArgv(src, this.bin, ["show-options", ...show, o.option]));
        const code = v.code === 0 ? v.stdout.trim() : "";
        if (!code) continue;
        let text: string | null = null;
        if (o.buffer) {
          const b = await this.run(tmuxArgv(src, this.bin, ["show-buffer", "-b", o.buffer]));
          await this.run(tmuxArgv(src, this.bin, ["delete-buffer", "-b", o.buffer]));
          text = b.code === 0 ? b.stdout : null;
        }
        if (o.check && !o.check(text)) {
          await this.run(tmuxArgv(src, this.bin, ["set-option", ...scope, o.option]));
          continue;
        }
        return { code, text };
      }
      throw new Error(`${o.window} did not finish in time`);
    });
    const done = run.then(
      () => undefined,
      () => undefined,
    );
    this.delivering.set(key, done);
    try {
      return await run;
    } finally {
      if (this.delivering.get(key) === done) this.delivering.delete(key);
    }
  }

  /** A tmux session of that source to run hidden windows in (the session itself when it exists). */
  private async anchor(src: NonNullable<ReturnType<DirectService["sourceById"]>>, name: string): Promise<string> {
    const list = await this.tmuxSessions(src);
    if ("error" in list) throw new HttpError(502, "unavailable", `could not reach that session's tmux: ${list.error}`);
    const t = list.sessions.find((x) => x.name === name) ?? list.sessions[0];
    if (!t) throw new HttpError(409, "conflict", "no tmux session runs there to work from");
    return t.name;
  }

  /** `claude auth status --json` for one account folder, with every inherited auth variable removed. */
  async authStatus(projectId: string, source: string, name: string, config: string): Promise<{ ok: true; status: Record<string, unknown> } | { ok: false; reason: string }> {
    const { src } = this.nativeSource(projectId, source, name);
    try {
      const target = await this.anchor(src, name);
      const own = (t: string | null) => {
        try {
          // Claude Code names the folder it answered for; an answer that names another folder is not this call's.
          const dir = (JSON.parse(t ?? "") as { configDirectory?: unknown }).configDirectory;
          return typeof dir !== "string" || dir.endsWith(`/${config}`);
        } catch {
          return t === null || !t.trim(); // nothing usable: reported as a failure below, not as someone else's answer
        }
      };
      const r = await this.hidden(src, { window: "achan-auth", target, cmd: authCommand(config), option: "@achan-auth", global: true, buffer: AUTH_BUFFER, timeoutMs: 30_000, check: own });
      if (r.code !== "0" || !r.text) return { ok: false, reason: "claude auth status did not answer" };
      const j = JSON.parse(r.text) as Record<string, unknown>;
      return { ok: true, status: j };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message.slice(0, 200) : String(e) };
    }
  }

  /** The Claude Code process in the session's pane now: conversation, config folder and command line (null: none runs). */
  async snapshot(projectId: string, source: string, name: string): Promise<{ sessionId: string; config: string; pid: number; argv: string[]; startedAt: string | null } | null> {
    const { src } = this.nativeSource(projectId, source, name);
    const list = await this.tmuxSessions(src);
    if ("error" in list) throw new HttpError(502, "unavailable", `could not reach that session's tmux: ${list.error}`);
    if (!list.sessions.some((t) => t.name === name)) return null;
    // With the process's age; a root helper not refreshed yet refuses that line, and the one without it is used.
    const read = (withAge: boolean) => this.hidden(src, { window: "achan-snap", target: name, cmd: snapCommand(name, withAge), option: "@achan-snap", global: false, buffer: SNAP_BUFFER, timeoutMs: 10_000 });
    const r = await read(true).catch(async (e: unknown) => {
      if (src.kind !== "docker") throw e;
      return read(false);
    });
    if (r.code === "2") return null;
    if (r.code !== "0" || !r.text) throw new HttpError(502, "unavailable", "could not read the session's process");
    const [head = "", ...argv] = r.text.replace(/\n$/, "").split("\n");
    const m = /^sid ([0-9a-f-]{36}) (\S+) ([0-9]{1,8})(?: (-?[0-9]{1,10}))?$/.exec(head);
    if (!m || !NATIVE_ID.test(m[1]!) || !CONFIG_SUFFIX.test(m[2]!)) throw new HttpError(502, "unavailable", "the session's process could not be identified");
    const age = m[4] !== undefined && Number(m[4]) >= 0 ? Number(m[4]) : null;
    return { sessionId: m[1]!, config: m[2]!, pid: Number(m[3]), argv, startedAt: age === null ? null : new Date(Date.now() - age * 1000).toISOString() };
  }

  /** Whether that exact process still runs in the session's container (the old runtime after a stop). */
  async alive(projectId: string, source: string, name: string, pid: number): Promise<boolean> {
    const { src } = this.nativeSource(projectId, source, name);
    const target = await this.anchor(src, name);
    const r = await this.hidden(src, { window: "achan-alive", target, cmd: aliveCommand(pid), option: "@achan-alive", global: true, timeoutMs: 10_000 });
    if (r.code !== "0" && r.code !== "1") throw new HttpError(502, "unavailable", "could not check the old process");
    return r.code === "1";
  }

  /**
   * Every Claude Code process of the source's user, with the account folder it runs under, read from
   * Claude Code's own process registry (PROCS_COMMAND). Read-only; includes processes Commander does not
   * manage (another tmux window, no tmux at all), so the owner sees everything that uses an account.
   */
  async accountProcesses(projectId: ProjectId, source: string): Promise<AccountProcess[]> {
    if (source === COMMANDER_SOURCE_ID || !this.hasSource(source, projectId)) throw new HttpError(404, "not_found", "no such session source in this project");
    const src = this.sourceById(source)!;
    const list = await this.tmuxSessions(src);
    const anchor = "sessions" in list ? list.sessions[0]?.name : undefined;
    if (!anchor) return [];
    try {
      const r = await this.hidden(src, { window: "achan-procs", target: anchor, cmd: PROCS_COMMAND, option: "@achan-procs", global: true, buffer: PROCS_BUFFER, timeoutMs: 15_000, check: (t) => (t ?? "").startsWith("procs") });
      if (r.code !== "0" || !r.text) throw new Error("could not list the Claude Code processes");
      return parseProcs(r.text);
    } catch (e) {
      throw new HttpError(502, "unavailable", e instanceof Error ? e.message : String(e));
    }
  }

  private readonly transcripts = new TranscriptReader();
  private readonly trees = new Map<string, { at: number; value: Promise<ActivityView> }>();

  /** Commander-started sessions of a project (the secretary counts its own among them). */
  ownSessions(projectId: string): DirectSession[] {
    return this.sessions.filter((s) => s.projectId === projectId);
  }

  /**
   * The live agent tree of a project: every Claude Code session it can see and each one's subagents, with
   * what each works on and its last tool, read from Claude Code's own transcript files (direct/activity.ts).
   * Read-only and passive: no hook, nothing typed. Cached for 4 seconds.
   */
  async activity(projectId: ProjectId): Promise<ActivityView> {
    const hit = this.trees.get(projectId);
    if (hit && Date.now() - hit.at < 4000) return hit.value;
    const value = this.readActivity(projectId);
    this.trees.set(projectId, { at: Date.now(), value });
    value.catch(() => this.trees.delete(projectId));
    return value;
  }

  private async readActivity(projectId: ProjectId): Promise<ActivityView> {
    const v = await this.view(projectId);
    const seen = new Set<string>();
    const out: ActivityView["sources"] = [];
    for (const src of v.sources) {
      if (src.kind === "commander") {
        const rows: ActivityView["sources"][number]["sessions"] = [];
        for (const rec of this.sessions.filter((s) => s.projectId === projectId)) {
          const running = src.sessions.find((t) => t.name === rec.name)?.direct?.running ?? false;
          const acc = rec.accountId ? await this.deps.accountEnv(rec.accountId).catch(() => ({ configDir: null })) : { configDir: null };
          const node = await this.transcripts.session(acc.configDir ?? path.join(os.homedir(), ".claude"), rec.nativeSessionId, rec.name).catch(() => null);
          seen.add(rec.nativeSessionId);
          rows.push({ tmuxSession: rec.name, running, directId: rec.id, label: rec.title, ...(rec.model ? { model: rec.model } : {}), ...(rec.secretaryRequest ? { secretaryRequest: rec.secretaryRequest } : {}), node: node ?? unknownNode(rec.name, rec.nativeSessionId, rec.title) });
        }
        out.push({ id: src.id, label: src.label, kind: src.kind, sessions: rows });
        continue;
      }
      if (src.state !== "ok" || !src.sessions.length) continue;
      const real = this.sourceById(src.id);
      if (!real) continue;
      try {
        const r = await this.hidden(real, { window: "achan-act", target: src.sessions[0]!.name, cmd: ACTIVITY_COMMAND, option: "@achan-act", global: true, buffer: ACTIVITY_BUFFER, timeoutMs: 15_000, check: (t) => (t ?? "").startsWith("activity ") });
        if (r.code !== "0" || !r.text) throw new Error("could not read what the sessions are doing");
        const names = new Set(src.sessions.map((t) => t.name));
        const rows: ActivityView["sources"][number]["sessions"] = [];
        for (const a of parseActivity(r.text)) {
          if (seen.has(a.sessionId)) continue;
          // Outside tmux (VS Code, a plain terminal): shown for a container, whose user belongs to the project.
          if (a.tmuxSession ? !names.has(a.tmuxSession) : src.kind !== "docker") continue;
          seen.add(a.sessionId);
          rows.push({ tmuxSession: a.tmuxSession, running: true, node: a.node });
        }
        out.push({ id: src.id, label: src.label, kind: src.kind, sessions: rows });
      } catch (e) {
        const update = this.helperUpdate();
        const msg = e instanceof Error ? e.message : String(e);
        out.push({ id: src.id, label: src.label, kind: src.kind, sessions: [], error: update && /refused|older/.test(msg) ? `The docker helper on this server is older than this Commander version; run once as root: ${update}` : msg.slice(0, 300) });
      }
    }
    return { at: nowTimestamp(), sources: out };
  }

  /**
   * Claude Code's own health check of the "commander" server under one account folder, in the session's
   * folder: whether it connects, and the SHA-256 of the token stored there (the token never leaves).
   */
  async mcpCheck(projectId: string, source: string, name: string, config: string): Promise<{ tokenHash: string | null; connected: boolean | null; line: string | null }> {
    const { rec, src } = this.nativeSource(projectId, source, name);
    const target = await this.anchor(src, name);
    const r = await this.hidden(src, { window: "achan-mcpck", target, cwd: rec.path, cmd: mcpCheckCommand(config, name), option: "@achan-mcpck", global: true, buffer: MCPCK_BUFFER, timeoutMs: 90_000, check: (t) => (t ?? "").startsWith("mcpcheck") });
    return parseMcpCheck(r.text ?? "");
  }

  /** Ends the session's runtime: its pane is respawned on a parked placeholder (tmux kills the old process). */
  async park(projectId: string, source: string, name: string): Promise<void> {
    const { rec, src } = this.nativeSource(projectId, source, name);
    const r = await this.run(tmuxArgv(src, this.bin, ["respawn-pane", "-k", "-t", `=${name}:`, "-c", rec.path, PARK_COMMAND]));
    if (r.code !== 0) throw new HttpError(502, "unavailable", `tmux could not stop ${name}: ${r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 200) || `exit ${r.code}`}`);
  }

  /** Copies a conversation between two account folders of that user and verifies it (xferCommand codes). */
  async transfer(projectId: string, source: string, name: string, id: string, from: string, to: string): Promise<{ code: "0" | "1" | "3" | "4" | string; manifest: string[] }> {
    const { src } = this.nativeSource(projectId, source, name);
    const target = await this.anchor(src, name);
    // The first line names this exact transfer: a late result of another one is not taken for it.
    const header = `xfer ${id} ${from} ${to}`;
    const r = await this.hidden(src, { window: "achan-xfer", target, cmd: xferCommand(id, from, to), option: "@achan-xfer", global: true, buffer: XFER_BUFFER, timeoutMs: 60_000, check: (t) => (t ?? "").split("\n")[0] === header });
    return { code: r.code, manifest: (r.text ?? "").split("\n").filter(Boolean).slice(1, 50) };
  }

  /** Starts Claude Code in the session's pane: that conversation, that account folder, those approved flags, no shell after it. */
  async launchNative(projectId: string, source: string, name: string, id: string, config: string, flags: LaunchFlag[]): Promise<void> {
    const { rec, src } = this.nativeSource(projectId, source, name);
    // The switch's own channel install (prepared token in the target account's token file) is the connection.
    const url = this.deps.nativeHooks?.url(source) ?? null;
    const member = url !== null && (this.deps.nativeHooks?.member?.(projectId, source, name) ?? false);
    const cmd = runCommand({ id, config }, config, flags, undefined, member ? { url: url.replace(/\/hooks$/, "/mcp"), name } : undefined);
    rec.flags = flags.map(([f, v]) => (v === undefined ? { f } : { f, v }));
    const list = await this.tmuxSessions(src);
    const running = "sessions" in list && list.sessions.some((t) => t.name === name);
    const r = await this.run(tmuxArgv(src, this.bin, running ? ["respawn-pane", "-k", "-t", `=${name}:`, "-c", rec.path, cmd] : ["new-session", "-d", "-s", name, "-c", rec.path, cmd]));
    if (r.code !== 0) throw new HttpError(502, "unavailable", `tmux could not start ${name}: ${r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 200) || `exit ${r.code}`}`);
    rec.startedAt = nowTimestamp();
    rec.idAt = null;
    await this.saveNatives().catch(() => {});
  }

  /** Records the session's verified conversation and account folder after a switch. */
  async commitNative(projectId: string, source: string, name: string, id: string, config: string): Promise<void> {
    const { rec } = this.nativeSource(projectId, source, name);
    rec.resumeId = id;
    rec.config = config;
    rec.idAt = nowTimestamp();
    rec.seenAt = rec.idAt;
    await this.saveNatives();
  }

  /** The folder a remembered session works in. */
  nativePath(projectId: string, source: string, name: string): string {
    return this.nativeSource(projectId, source, name).rec.path;
  }

  /** Re-reads which conversation runs in the session (fresh, not the cached value). */
  async refreshSid(projectId: string, source: string, name: string): Promise<NativeRecord> {
    const { rec } = this.nativeSource(projectId, source, name);
    this.sidLookups.delete(`${projectId}|${source}|${name}`);
    await this.lookupSid(rec).catch(() => {});
    return rec;
  }

  /** Forgets a remembered session (it no longer shows as stopped). */
  async forgetNative(projectId: ProjectId, source: string, name: string): Promise<void> {
    const before = this.natives.length;
    this.natives = this.natives.filter((r) => !(r.projectId === projectId && r.source === source && r.name === name));
    if (this.natives.length !== before) await this.saveNatives();
  }

  /** Local branches of the project's work folder, newest first (read-only git). */
  private readonly lanes = new Map<string, { at: number; view: Promise<LaneView | null> }>();

  /** The GLM coder lane serving this project's repository, read from files (cached a few seconds). */
  glmLane(projectId: ProjectId): Promise<LaneView | null> {
    const hit = this.lanes.get(projectId);
    if (hit && Date.now() - hit.at < 5000) return hit.view;
    const view = (async () => {
      const wd = await this.deps.workdirFor(projectId).catch(() => ({ reason: "" }));
      if ("reason" in wd) return null;
      return readGlmLane(this.deps.glmBase ?? process.env.AICOMMANDER_GLM_BASE ?? "/AI/glm", wd.path);
    })().catch(() => null);
    this.lanes.set(projectId, { at: Date.now(), view });
    return view;
  }

  /** The lane's service log or one of its rounds, for the project screen (read-only). */
  async glmScreen(projectId: ProjectId, target: string): Promise<LaneScreen | null> {
    const lane = await this.glmLane(projectId);
    if (!lane || (target !== "serve" && !lane.rounds.some((r) => r.id === target))) return null;
    return readLaneScreen(this.deps.glmBase ?? process.env.AICOMMANDER_GLM_BASE ?? "/AI/glm", target);
  }

  async branches(projectId: ProjectId): Promise<{ current: string | null; branches: Array<{ name: string; at: string | null; subject: string }> } | null> {
    const wd = await this.deps.workdirFor(projectId).catch(() => ({ reason: "" }));
    if ("reason" in wd) return null;
    const git = (args: string[]) => this.run(["git", "-c", "safe.directory=*", "-C", wd.path, ...args], 5000);
    const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const r = await git(["for-each-ref", "--sort=-committerdate", "--count=20", "--format=%(refname:short)%09%(committerdate:iso-strict)%09%(subject)", "refs/heads"]);
    if (r.code !== 0) return null;
    const branches = r.stdout.split("\n").filter(Boolean).map((l) => {
      const [name = "", at = "", ...rest] = l.split("\t");
      return { name: name.slice(0, 200), at: at || null, subject: rest.join("\t").slice(0, 200) };
    });
    return { current: head.code === 0 ? head.stdout.trim() || null : null, branches };
  }

  /**
   * The work folder's worktrees and branches for the project board, each with how far it is ahead of the base
   * branch (origin's default, else main/master). Read-only git, at most a few dozen calls.
   */
  async gitBoard(projectId: ProjectId): Promise<{ base: string | null; worktrees: Worktree[]; branches: BranchInfo[] } | null> {
    const wd = await this.deps.workdirFor(projectId).catch(() => ({ reason: "" }));
    if ("reason" in wd) return null;
    const git = (args: string[], cwd = wd.path) => this.run(["git", "-c", "safe.directory=*", "-C", cwd, ...args], 5000);
    const ok = (r: { code: number | null; stdout: string }) => (r.code === 0 ? r.stdout.trim() : null);
    const originHead = ok(await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]));
    let base: string | null = originHead ? originHead.replace(/^origin\//, "") : null;
    if (!base) for (const b of ["main", "master"]) if (ok(await git(["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]))) { base = b; break; }
    const baseRef = originHead ?? base;
    const count = async (ref: string): Promise<[number, number] | null> => {
      if (!baseRef) return null;
      const r = ok(await git(["rev-list", "--left-right", "--count", `${baseRef}...${ref}`]));
      const m = r ? /^([0-9]+)\s+([0-9]+)$/.exec(r) : null;
      return m ? [Number(m[1]), Number(m[2])] : null;
    };
    const worktrees: Worktree[] = [];
    for (const w of parseWorktrees(ok(await git(["worktree", "list", "--porcelain"])) ?? "")) {
      if (!/^[0-9a-f]{40}$/.test(w.head)) continue;
      const c = await count(w.head);
      const st = await git(["status", "--porcelain=v1", "--untracked-files=no"], w.path);
      const last = ok(await git(["log", "-1", "--format=%cI%x09%s", w.head]));
      const [at = null, ...subj] = last ? last.split("\t") : [];
      worktrees.push({ path: w.path, branch: w.branch, head: w.head, behind: c ? c[0] : null, ahead: c ? c[1] : null, dirty: st.code === 0 ? st.stdout.split("\n").filter(Boolean).length : null, subject: subj.join("\t").slice(0, 200) || null, at });
    }
    const listed = await this.branches(projectId);
    const branches: BranchInfo[] = [];
    for (const b of (listed?.branches ?? []).slice(0, 20)) {
      const c = b.name === base ? null : await count(`refs/heads/${b.name}`);
      branches.push({ ...b, ahead: c ? c[1] : null });
    }
    return { base, worktrees, branches };
  }

  // ---- Commander's own sessions ---------------------------------------------

  /** Starts Claude Code's own terminal UI in a new tmux session in the project's work folder. */
  async start(projectId: ProjectId, input: { accountId: string | null; title?: string | undefined; model?: DirectSession["model"]; prompt?: string; secretaryRequest?: string }): Promise<DirectSession> {
    if (this.deps.paused()) throw new HttpError(423, "unavailable", "AI actions are paused (Backup & Recovery). Resume them to start a session.", true);
    const wd = await this.deps.workdirFor(projectId);
    if ("reason" in wd) throw new HttpError(409, "conflict", wd.reason);
    if (input.accountId) await this.deps.accountEnv(input.accountId); // throws for an unknown or non-Claude account
    const rec: DirectSession = {
      id: `ds_${randomBytes(8).toString("hex")}`,
      name: `cc-${randomBytes(4).toString("hex")}`,
      projectId,
      title: (input.title?.trim() || "Claude Code").slice(0, 120),
      accountId: input.accountId,
      workdir: wd.path,
      nativeSessionId: randomUUID(),
      createdAt: nowTimestamp(),
      ...(input.model ? { model: input.model } : {}),
      ...(input.secretaryRequest ? { secretaryRequest: input.secretaryRequest } : {}),
    };
    await this.launch(rec, false, input.prompt);
    await this.saveSessions([...this.sessions, rec]);
    this.trees.delete(projectId); // the tree shows it (and the secretary counts it) at once
    return rec;
  }

  /** Native resume: a session whose tmux session is gone (server restart) continues with `claude --resume`. */
  private async launch(rec: DirectSession, resume: boolean, prompt?: string): Promise<void> {
    const claude = await this.deps.claudePath();
    if (!claude) throw new HttpError(409, "conflict", "Claude Code CLI not found on this server (CLAUDE_PATH or PATH)");
    const acc = rec.accountId ? await this.deps.accountEnv(rec.accountId) : { configDir: null };
    // Memory stays in Commander (the agent channel's read_memory/save_memory), not in the account's ~/.claude.
    const envArgs = ["-u", "ANTHROPIC_API_KEY", "-u", "ANTHROPIC_AUTH_TOKEN", "-u", "CLAUDE_CONFIG_DIR", ...(acc.configDir ? [`CLAUDE_CONFIG_DIR=${acc.configDir}`] : []), "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1"];
    // The agent channel is an extra: if its config cannot be written, the session still starts, without it.
    const mcpConfig = this.deps.channelConfig ? await this.deps.channelConfig(rec).catch(() => null) : null;
    // Lifecycle hooks go with the channel (same token): without the channel there is nothing to report to.
    const hooks = mcpConfig && this.deps.hooksConfig ? await this.deps.hooksConfig(rec).catch(() => null) : null;
    // A first request (from the secretary) is Claude Code's own positional prompt: the session starts working on it
    // in its normal interactive terminal, which the owner can open, read and type into like any other.
    const first = !resume && prompt?.trim() ? [prompt.replace(/^-+/, "").slice(0, 16_000)] : [];
    const claudeArgs = [...(resume ? ["--resume", rec.nativeSessionId] : ["--session-id", rec.nativeSessionId]), ...(rec.model ? ["--model", rec.model] : []), ...(mcpConfig ? ["--mcp-config", mcpConfig] : []), ...(hooks ? ["--settings", hooks] : []), ...(first.length ? ["--", ...first] : [])];
    // One shell string (tmux 2.x runs the command with sh -c); every value is quoted.
    const cmd = ["exec", "env", ...envArgs, claude, ...claudeArgs].map((a, i) => (i === 0 ? a : sq(a))).join(" ");
    const r = await this.run(tmuxArgv(this.commanderSource(), this.bin, ["new-session", "-d", "-s", rec.name, "-x", "200", "-y", "50", "-c", rec.workdir, cmd]));
    if (r.code !== 0 && mcpConfig) await this.deps.onEnded?.(rec).catch(() => {});
    if (r.code !== 0) throw new HttpError(502, "unavailable", `tmux could not start the session: ${r.stderr.trim().slice(0, 300) || `exit ${r.code}`}`);
  }

  private async transcriptExists(rec: DirectSession): Promise<boolean> {
    const acc = rec.accountId ? await this.deps.accountEnv(rec.accountId).catch(() => ({ configDir: null })) : { configDir: null };
    const root = path.join(acc.configDir ?? path.join(os.homedir(), ".claude"), "projects");
    const dirs = await readdir(root).catch(() => [] as string[]);
    return dirs.some((d) => existsSync(path.join(root, d, `${rec.nativeSessionId}.jsonl`)));
  }

  private async ensureRunning(rec: DirectSession): Promise<void> {
    const own = await this.tmuxSessions(this.commanderSource());
    if ("sessions" in own && own.sessions.some((s) => s.name === rec.name)) return;
    if (this.deps.paused()) throw new HttpError(423, "unavailable", "AI actions are paused: a stopped session is not restarted until they are resumed.", true);
    await this.launch(rec, await this.transcriptExists(rec));
  }

  /** Ends a Commander-started session (its Claude Code process stops) and forgets it. */
  async end(id: string): Promise<void> {
    const rec = this.sessions.find((s) => s.id === id);
    if (!rec) throw new HttpError(404, "not_found", "no such session");
    await this.run(tmuxArgv(this.commanderSource(), this.bin, ["kill-session", "-t", `=${rec.name}`]));
    for (const b of this.bridges.values()) if (b.target === `${COMMANDER_SOURCE_ID}/${rec.name}`) b.close();
    await this.saveSessions(this.sessions.filter((s) => s.id !== id));
    await this.deps.onEnded?.(rec).catch(() => {}); // the session is ended either way
  }

  // ---- message wake transport (comms/dispatcher.ts decides when; these only do one thing each) ----

  /** What runs in a session's pane and its last lines (read-only: list-sessions and capture-pane). */
  async paneObserve(source: string, session: string): Promise<{ command: string; lines: string[] | null; styled?: string[]; dead: boolean }> {
    const src = this.sourceById(source);
    if (!src || !NAME.test(session)) throw new HttpError(404, "not_found", "that agent's session source no longer exists");
    const list = await this.tmuxSessions(src);
    if ("error" in list) throw new HttpError(502, "unavailable", list.error.slice(0, 200));
    const t = list.sessions.find((x) => x.name === session);
    if (!t) return { command: "", lines: null, dead: true };
    // With styles (-e), so a dim suggestion in the input box is told apart from typed text. A helper that has
    // not been refreshed yet refuses -e: the plain capture is used then (suggestions read as typed text).
    let r = await this.run(tmuxArgv(src, this.bin, ["capture-pane", "-e", "-p", "-J", "-t", `=${session}:`, "-S", "-60"]), 5000);
    if (r.code === 0) {
      const styled = r.stdout.replace(/\r/g, "").split("\n");
      return { command: t.command, lines: styled.map(stripAnsi), styled, dead: false };
    }
    r = await this.run(tmuxArgv(src, this.bin, ["capture-pane", "-p", "-J", "-t", `=${session}:`, "-S", "-60"]), 5000);
    return { command: t.command, lines: r.code === 0 ? r.stdout.replace(/\r/g, "").split("\n") : null, dead: false };
  }

  /** Pastes `text` into the session's pane as one bracketed paste. Never presses Enter. */
  async pasteText(source: string, session: string, text: string): Promise<void> {
    const src = this.sourceById(source);
    if (!src || !NAME.test(session)) throw new HttpError(404, "not_found", "that agent's session source no longer exists");
    const buf = `achan-${randomBytes(6).toString("hex")}`;
    const fail = (r: { code: number | null; stderr: string }) => new HttpError(409, "conflict", `could not reach that session: ${r.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 200) || `exit ${r.code}`}`);
    // "--": the text is never read as options. tmux ends a command at a trailing ";", so one is padded.
    let r = await this.run(tmuxArgv(src, this.bin, ["set-buffer", "-b", buf, "--", text.endsWith(";") ? `${text} ` : text]));
    if (r.code !== 0) throw fail(r);
    r = await this.run(tmuxArgv(src, this.bin, ["paste-buffer", "-p", "-d", "-b", buf, "-t", `=${session}:`]));
    if (r.code !== 0) {
      await this.run(tmuxArgv(src, this.bin, ["delete-buffer", "-b", buf]));
      throw fail(r);
    }
  }

  /** Presses Enter once in the session's pane. */
  async pressEnter(source: string, session: string): Promise<void> {
    const src = this.sourceById(source);
    if (!src || !NAME.test(session)) throw new HttpError(404, "not_found", "that agent's session source no longer exists");
    const r = await this.run(tmuxArgv(src, this.bin, ["send-keys", "-t", `=${session}:`, "Enter"]));
    if (r.code !== 0) throw new HttpError(409, "conflict", "could not press Enter in that session");
  }

  /** The remembered native session (orch, tl, ...) behind a source and tmux name, if any. */
  nativeRecord(projectId: string, source: string, name: string): NativeRecord | null {
    return this.natives.find((r) => r.projectId === projectId && r.source === source && r.name === name) ?? null;
  }

  /** A Commander-started session by its tmux name. */
  directByName(name: string): DirectSession | null {
    return this.sessions.find((d) => d.name === name) ?? null;
  }

  private async saveSessions(next: DirectSession[]): Promise<void> {
    const v = SessionsFile.parse({ schemaVersion: 1, sessions: next });
    await this.deps.store.files.mutex.run("settings:direct-sessions", () => this.deps.store.files.writeJson(SESSIONS_FILE, SessionsFile, v));
    this.sessions = v.sessions;
  }

  // ---- terminal bridge -------------------------------------------------------

  async attach(input: { source: string; session: string; cols: number; rows: number; readOnly: boolean; projectId: string | null }): Promise<{ id: string; readOnly: boolean; target: string; note?: string }> {
    const src = this.sourceById(input.source);
    if (!src) throw new HttpError(404, "not_found", "no such session source");
    if (!NAME.test(input.session)) throw new HttpError(400, "invalid_input", "invalid session name");
    if (this.bridges.size >= this.maxBridges) throw new HttpError(429, "unavailable", "too many open terminals; close one first", true);
    if (input.source === COMMANDER_SOURCE_ID) {
      const rec = this.sessions.find((s) => s.name === input.session);
      if (!rec) throw new HttpError(404, "not_found", "no such Commander session");
      // One start at a time per session: two tabs opening a stopped session must not both launch it.
      const prev = this.starting.get(rec.name) ?? Promise.resolve();
      const run = prev.catch(() => {}).then(() => this.ensureRunning(rec));
      this.starting.set(rec.name, run);
      try {
        await run;
      } finally {
        if (this.starting.get(rec.name) === run) this.starting.delete(rec.name);
      }
      if (this.bridges.size >= this.maxBridges) throw new HttpError(429, "unavailable", "too many open terminals; close one first", true);
    }
    const paused = this.deps.paused();
    const readOnly = input.readOnly || paused;
    const argv = attachArgv(src, this.bin, input.session, readOnly);
    const proc = this.spawnFn(this.python, [HELPER, String(clamp(input.rows, 2, 500)), String(clamp(input.cols, 10, 1000)), "--", ...argv], {
      env: bridgeEnv(),
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const target = `${input.source}/${input.session}`;
    const id = `tb_${randomBytes(12).toString("hex")}`;
    const bridge = new Bridge(id, target, readOnly, input.projectId, proc, () => this.bridges.delete(id));
    this.bridges.set(id, bridge);
    return { id, readOnly, target, ...(paused && !input.readOnly ? { note: "AI actions are paused, so this terminal is watch-only." } : {}) };
  }

  paused(): boolean {
    return this.deps.paused();
  }

  /** Typing stops as soon as AI actions are paused, also in terminals opened before the pause. */
  checkInput(): void {
    if (this.deps.paused()) throw new HttpError(423, "unavailable", "AI actions are paused (Backup & Recovery): terminals are watch-only until they are resumed.", true);
  }

  bridge(id: string): Bridge {
    const b = this.bridges.get(id);
    if (!b) throw new HttpError(404, "not_found", "this terminal is closed; open it again");
    return b;
  }

  /** Keeps the owner's composer messages exactly as sent, for display and audit. */
  async record(b: Bridge, text: string): Promise<void> {
    const log = (await this.deps.store.files.openLog(LOG_FILE, InputRecord, { create: true }))!;
    await this.deps.store.files.mutex.run("direct-input-log", () => log.append(() => ({ schemaVersion: 1, at: nowTimestamp(), target: b.target, projectId: b.projectId, text })));
  }

  closeAll(): void {
    for (const b of [...this.bridges.values()]) b.close();
  }
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number.isFinite(n) ? n : lo)));

/** One attached terminal: the pty helper process and the one event stream that shows it. */
export class Bridge {
  private res: ServerResponse | null = null;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private exited: { code: number | null } | null = null;
  private stderr = "";
  private readonly waitTimer: ReturnType<typeof setTimeout>;
  private closing = false;

  constructor(
    readonly id: string,
    readonly target: string,
    readonly readOnly: boolean,
    readonly projectId: string | null,
    private readonly proc: ChildProcess,
    private readonly onGone: () => void,
  ) {
    proc.stdout?.on("data", (d: Buffer) => this.out(d));
    // A helper that already exited makes writes fail with EPIPE: never let that reach the process.
    const ignore = () => {};
    proc.stdin?.on("error", ignore);
    (proc.stdio[3] as NodeJS.WritableStream | null | undefined)?.on?.("error", ignore);
    proc.stderr?.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + d.toString("utf8")).slice(-2000);
    });
    proc.on("error", (e) => {
      this.stderr += `\r\n${e.message}`;
      this.finish(null);
    });
    proc.on("close", (code) => this.finish(code));
    // Nobody opened the stream: do not leave an attached client behind.
    this.waitTimer = setTimeout(() => {
      if (this.res) return;
      if (this.exited) this.onGone();
      else this.close();
    }, STREAM_WAIT_MS);
    this.waitTimer.unref?.();
  }

  private out(d: Buffer): void {
    if (this.res) {
      this.res.write(`data: ${d.toString("base64")}\n\n`);
      // A browser that stopped reading: detach rather than buffer without limit (it reconnects).
      if (this.res.writableLength > 8 * MAX_BUFFER) this.close();
      return;
    }
    this.pending.push(d);
    this.pendingBytes += d.length;
    while (this.pendingBytes > MAX_BUFFER && this.pending.length > 1) this.pendingBytes -= this.pending.shift()!.length;
  }

  private finish(code: number | null): void {
    if (this.exited) return;
    this.exited = { code };
    if (!this.res) {
      // Exited before anyone opened the stream (tmux attach failed at once): keep it until the
      // stream is opened, so the browser sees why, or until the wait timer runs out.
      return;
    }
    clearTimeout(this.waitTimer);
    this.onGone();
    if (!this.res.writableEnded) {
      this.res.write(`event: exit\ndata: ${JSON.stringify({ code, detail: this.stderr.trim().slice(-500) })}\n\n`);
      this.res.end();
    }
  }

  /** Serves the output stream. One stream per terminal; closing it detaches. */
  stream(res: ServerResponse, headers: Record<string, string>, heartbeatMs: number, stillAuthorized: () => boolean): void {
    if (this.res) throw new HttpError(409, "conflict", "this terminal is already shown elsewhere");
    this.res = res;
    clearTimeout(this.waitTimer);
    res.writeHead(200, headers);
    res.write(`event: ready\ndata: ${JSON.stringify({ readOnly: this.readOnly, target: this.target })}\n\n`);
    for (const d of this.pending) res.write(`data: ${d.toString("base64")}\n\n`);
    this.pending = [];
    this.pendingBytes = 0;
    if (this.exited) {
      this.onGone();
      res.write(`event: exit\ndata: ${JSON.stringify({ code: this.exited.code, detail: this.stderr.trim().slice(-500) })}\n\n`);
      res.end();
      return;
    }
    const hb = setInterval(() => {
      if (!stillAuthorized()) return this.close();
      res.write(": hb\n\n");
    }, heartbeatMs);
    hb.unref?.();
    res.on("close", () => {
      clearInterval(hb);
      this.close();
    });
  }

  input(data: string): void {
    if (this.readOnly) throw new HttpError(403, "forbidden", "this terminal is watch-only");
    if (this.exited || this.closing) throw new HttpError(410, "not_found", "this terminal is closed; open it again");
    this.proc.stdin?.write(Buffer.from(data, "utf8"));
  }

  resize(cols: number, rows: number): void {
    if (this.exited || this.closing) return;
    const ctl = this.proc.stdio[3] as NodeJS.WritableStream | null | undefined;
    ctl?.write(`R ${clamp(rows, 2, 500)} ${clamp(cols, 10, 1000)}\n`);
  }

  /** Detach: closing the helper's stdin hangs up the tmux client; the tmux session keeps running. */
  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.proc.stdin?.end();
    const t = setTimeout(() => {
      if (!this.exited) this.proc.kill("SIGTERM");
    }, 3000);
    t.unref?.();
    if (this.res && !this.res.writableEnded) this.res.end();
  }
}
