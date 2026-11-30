import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AdapterStatus, Orchestrator, OrchestratorEvent, OrchestratorRequest, OrchestratorResult, RunWorkspace, SubagentDefinition } from "./adapters";
import { consumeClaudeStream, READ_ONLY_TOOLS } from "./claude-orchestrator";

/**
 * Claude orchestrator that runs the owner's own, unmodified Claude Code CLI in
 * headless mode (`claude -p --output-format stream-json`). The CLI uses
 * whatever login it already holds (the owner's Claude subscription), so no API
 * key is needed. Commander never reads or copies the CLI's credentials: it only
 * starts the binary with an allowlisted environment, and ANTHROPIC_API_KEY is
 * never passed through.
 *
 * This is a LOCAL Claude Code session started by Commander. It is not any
 * other orchestrator that may already be running (for example the one that
 * manages plusINTRANET). Status and docs say so plainly.
 *
 * Isolation: only Read, Glob and Grep exist in the session (`--tools`). They
 * are deliberately NOT pre-approved with `--allowedTools`: a blanket allow
 * rule lets them read anywhere on the machine. Without one, Claude Code allows
 * reads inside the working directory only, and `--permission-mode dontAsk`
 * denies everything else, including absolute paths and symlinks that point
 * outside (verified against the real CLI 2.1.332). No settings files, hooks
 * or MCP servers are loaded. Turns and computed spend are capped. Each platform session binds
 * one native CLI session id, which is resumed with `--resume`.
 */

export interface ClaudeCliOrchestratorConfig {
  /** Directory Claude may read. An isolated checkout or an empty folder. */
  workdir?: string | undefined;
  /** Absolute path to the owner's `claude` executable. Defaults to `claude` on PATH. */
  claudePath?: string | undefined;
  /** Model override; when unset, the CLI's own default is used. */
  model?: string | undefined;
  /** Upper bound on agent turns per request (`--max-turns`). */
  maxTurns?: number;
  /** Upper bound on computed spend per request (`--max-budget-usd`). */
  maxBudgetUsd?: number;
  timeoutMs?: number;
  maxResultChars?: number;
  /** Environment for the CLI. Defaults to an allowlist of the current environment. */
  env?: Record<string, string> | undefined;
  /** Built-in tools the session gets. Defaults to Read, Glob, Grep; [] means no tools at all. */
  tools?: readonly string[] | undefined;
  /** Replaces the default orchestrator system prompt addition. */
  systemAppend?: string | undefined;
  /** JSON Schema for structured output (`--json-schema`); the result text is then that JSON. */
  jsonSchema?: object | undefined;
  /**
   * MCP servers the owner enabled for this role (`{name: config}`), secrets already resolved.
   * Written to a private 0600 file per run (never on the command line) and pre-approved by
   * server name; nothing else is loaded (`--strict-mcp-config`).
   */
  mcpServers?: Record<string, unknown> | undefined;
  /**
   * true = no default folder is required: each request brings the project's own work location
   * (a request without one is refused at run time). Used by the switching orchestrator.
   */
  workdirOptional?: boolean | undefined;
}

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

const SYSTEM_APPEND = [
  "You are a local Claude Code session acting as the orchestrator for the AI Command Center (Commander), answering a request relayed by the advisor.",
  "You have read-only access to the working directory. You cannot edit files or run commands.",
  "Answer concisely with evidence (file paths, line numbers). Say clearly what you could not verify.",
].join("\n");

/** System prompt addition for a project the owner put in work mode. */
const workSystemAppend = (commands: readonly string[]) =>
  [
    "You are a Claude Code session acting as the orchestrator for the AI Command Center (Commander), carrying out a request relayed by the advisor.",
    "The owner put this project in work mode: you may read and edit files inside the working directory only.",
    commands.length ? `You may run only shell commands that start with one of: ${commands.join(" | ")}. Every other command is denied.` : "You cannot run shell commands.",
    "When something is denied, say so plainly instead of working around it. Do not commit, push or deploy unless an allowed command covers it and the request asks for it.",
    "Report exactly what you changed (files, commands and their results) and what you could not verify.",
  ].join("\n");

/** What the CLI needs to find its install, config and login. API keys are deliberately absent. */
const ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "TEMP", "TMP",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "CLAUDE_CONFIG_DIR",
  "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "ComSpec", "PATHEXT",
  "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
];

export function claudeCliEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ENV_ALLOWLIST) {
    const v = src[k];
    if (typeof v === "string") out[k] = v;
  }
  // A project's memory lives in Commander (steering), never in the sign-in account's own auto-memory:
  // the account behind a run can change, and its ~/.claude files go with it.
  out.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  return out;
}

/** Credential sources that mean a separately billed key, which this adapter refuses. */
const API_KEY_SOURCES = new Set(["ANTHROPIC_API_KEY", "apiKeyHelper"]);

export class ClaudeCliOrchestrator implements Orchestrator {
  readonly runtime = "claude-code";
  private readonly cfg: { workdir: string | undefined; claudePath: string; model: string | undefined; maxTurns: number; maxBudgetUsd: number; timeoutMs: number; maxResultChars: number; env: Record<string, string>; tools: readonly string[]; systemAppend: string; jsonSchema: object | undefined; mcpServers: Record<string, unknown> };
  private readonly reason: string | undefined;
  /** A caller-supplied system prompt (the advisor's) is never replaced by the work-mode one. */
  private readonly customPrompt: boolean;
  /** Credential source the CLI reported on its last run, for status display. */
  lastCredentialSource: string | null = null;

  constructor(
    config: ClaudeCliOrchestratorConfig,
    private readonly spawnFn: SpawnFn = nodeSpawn,
  ) {
    const env = { ...(config.env ?? claudeCliEnv()) };
    delete env.ANTHROPIC_API_KEY;
    this.cfg = {
      workdir: config.workdir ? path.resolve(config.workdir) : undefined,
      claudePath: config.claudePath ?? "claude",
      model: config.model,
      maxTurns: config.maxTurns ?? 12,
      maxBudgetUsd: config.maxBudgetUsd ?? 2,
      timeoutMs: config.timeoutMs ?? 10 * 60_000,
      maxResultChars: config.maxResultChars ?? 24_000,
      env,
      tools: config.tools ?? READ_ONLY_TOOLS,
      systemAppend: config.systemAppend ?? SYSTEM_APPEND,
      jsonSchema: config.jsonSchema,
      mcpServers: Object.fromEntries(Object.entries(config.mcpServers ?? {}).filter(([n]) => MCP_NAME.test(n))),
    };
    this.customPrompt = config.systemAppend !== undefined;
    const missing: string[] = [];
    if (!this.cfg.workdir) {
      if (!config.workdirOptional) missing.push("CLAUDE_ORCHESTRATOR_WORKDIR");
    }
    else if (!existsSync(this.cfg.workdir) || !statSync(this.cfg.workdir).isDirectory()) missing.push("CLAUDE_ORCHESTRATOR_WORKDIR (not a directory)");
    // Canonical path: the CLI scopes file access to its working directory, so give it the real one.
    else this.cfg.workdir = realpathSync(this.cfg.workdir);
    if (config.claudePath && !existsSync(config.claudePath)) missing.push("CLAUDE_PATH (file not found)");
    this.reason = missing.length ? `missing ${missing.join(", ")}` : undefined;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): ClaudeCliOrchestrator {
    return new ClaudeCliOrchestrator({ workdir: env.CLAUDE_ORCHESTRATOR_WORKDIR, claudePath: env.CLAUDE_PATH, model: env.CLAUDE_ORCHESTRATOR_MODEL });
  }

  status(): AdapterStatus {
    const base = {
      runtime: this.runtime,
      capabilities: { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const,
    };
    if (this.reason) return { ...base, state: "not_configured", reason: this.reason };
    return { ...base, state: "ready", model: `${this.cfg.workdir ? "local Claude Code session" : "Claude Code session in each project's work location"} (${this.cfg.model ?? "CLI default model"})` };
  }

  /** Tools the session has: read-only by default; work mode adds edits, and Bash only when commands are allowed. */
  private toolsFor(work: Pick<RunWorkspace, "access" | "allowedCommands"> | undefined): readonly string[] {
    if (!this.cfg.tools.length || work?.access !== "write") return this.cfg.tools;
    return [...this.cfg.tools, "Edit", "Write", ...(work.allowedCommands.length ? ["Bash"] : [])];
  }

  /**
   * Exposed for tests: the exact CLI arguments. The prompt goes on stdin, never on the command line.
   * `agents` is a file path or inline JSON. `work` is the project's access level.
   */
  buildArgs(req: Pick<OrchestratorRequest, "resumeNativeSessionId">, mcpConfigPath?: string, agents?: string, work?: Pick<RunWorkspace, "access" | "allowedCommands" | "existingSession">): string[] {
    const canDelegate = !!agents && this.cfg.tools.length > 0;
    const writing = this.cfg.tools.length > 0 && work?.access === "write";
    // Delegation needs the Task tool; subagents only get tools the session itself has.
    const tools = [...this.toolsFor(work), ...(canDelegate ? ["Task"] : [])].join(",");
    const prompt = writing && !this.customPrompt ? workSystemAppend(work.allowedCommands) : this.cfg.systemAppend;
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--tools", tools,
      // dontAsk denies whatever is not pre-approved. acceptEdits additionally lets file edits inside the
      // working directory through; edits elsewhere and unlisted commands still need a prompt, which a
      // headless run cannot answer, so they are denied (verified against the real CLI 2.1.332).
      "--permission-mode", writing ? "acceptEdits" : "dontAsk",
      "--max-turns", String(this.cfg.maxTurns),
      "--max-budget-usd", String(this.cfg.maxBudgetUsd),
      "--setting-sources", "",
      "--strict-mcp-config",
      "--append-system-prompt", mcpConfigPath && this.mcpNames().length ? `${prompt}\nThe owner also enabled these MCP servers for you: ${this.mcpNames().join(", ")}.` : prompt,
    ];
    const allowed = [
      ...(mcpConfigPath ? this.mcpNames().map((n) => `mcp__${n}`) : []),
      ...(canDelegate ? ["Task"] : []),
      ...(writing ? work.allowedCommands.filter((c) => COMMAND_PREFIX.test(c)).map((c) => `Bash(${c}:*)`) : []),
    ];
    if (mcpConfigPath && this.mcpNames().length) args.push("--mcp-config", mcpConfigPath);
    if (canDelegate) args.push("--agents", agents);
    if (allowed.length) args.push("--allowedTools", ...allowed);
    if (this.cfg.jsonSchema) args.push("--json-schema", JSON.stringify(this.cfg.jsonSchema));
    if (this.cfg.model) args.push("--model", this.cfg.model);
    // Commander's own native session for this conversation wins. Without one, the work location's
    // existing session (the owner's own, started in a terminal there) is continued when the project
    // says so; otherwise the CLI starts a new session.
    if (req.resumeNativeSessionId) args.push("--resume", req.resumeNativeSessionId);
    else if (work?.existingSession && SESSION_ID.test(work.existingSession.sessionId)) args.push("--resume", work.existingSession.sessionId);
    return args;
  }

  /** MCP server names, already restricted to safe characters. */
  mcpNames(): string[] {
    return Object.keys(this.cfg.mcpServers);
  }

  async run(req: OrchestratorRequest, onEvent?: (e: OrchestratorEvent) => void): Promise<OrchestratorResult> {
    const fail = (error: string): OrchestratorResult => ({ ok: false, text: "", nativeSessionId: null, error, toolUses: [] });
    if (this.reason) return fail(`Claude orchestrator not configured: ${this.reason}`);
    if (req.signal.aborted) return fail("cancelled");

    // The project's work location wins; without one, the configured default folder, read-only.
    const ws: RunWorkspace | null = req.workspace ?? (this.cfg.workdir ? { kind: "local", path: this.cfg.workdir, access: "read", allowedCommands: [] } : null);
    if (!ws) return fail("this project has no work location yet: set one in Project setup (a folder here, or the project's server), or configure CLAUDE_ORCHESTRATOR_WORKDIR");
    let cwd: string | undefined;
    if (ws.kind === "local") {
      try {
        // Canonical path: the CLI scopes file access to its working directory, so give it the real one.
        cwd = realpathSync(ws.path);
        // A project's location arrives already resolved and checked against the allowed folders. If it
        // resolves somewhere else now, something replaced it with a link in between: do not follow it.
        if (req.workspace && cwd !== path.resolve(ws.path)) return fail("the project's work location changed while the request was starting; nothing was run");
        if (!statSync(cwd).isDirectory()) return fail("the project's work location is not a folder");
      } catch {
        return fail("the project's work location does not exist on this machine");
      }
    } else if (!SSH_DESTINATION.test(ws.destination) || !ABSOLUTE_PATH.test(ws.path) || (ws.claudePath !== undefined && !ABSOLUTE_PATH.test(ws.claudePath))) {
      return fail("the project's server location is not valid");
    }

    if (ws.existingSession && !SESSION_ID.test(ws.existingSession.sessionId)) return fail("the existing session id set for this project is not valid");
    // Continuing the owner's existing session: a failure is reported as that, and nothing else is started.
    const continuing = !req.resumeNativeSessionId && !!ws.existingSession;
    const mark = (r: OrchestratorResult): OrchestratorResult => {
      if (!continuing) return r;
      if (!r.ok) return { ...r, error: `could not continue the project's existing Claude Code session (${r.error ?? "unknown error"}); no new session was started in its place` };
      if (r.nativeSessionId?.toLowerCase() === ws.existingSession!.sessionId.toLowerCase()) return { ...r, continuedExisting: true };
      // The CLI answered from another session than the one asked for (a fork, or an id it resolved
      // differently). That is not the owner's session: the run does not count, and its session id is
      // dropped so nothing binds to it. Whatever it wrote is kept as text for the owner to see.
      const got = r.nativeSessionId && SESSION_ID.test(r.nativeSessionId) ? ` (${r.nativeSessionId.slice(0, 8)})` : "";
      return { ...r, ok: false, nativeSessionId: null, error: `the CLI answered from a different session${got} than the project's existing one, so this is not counted as continuing it and nothing is bound to it${ws.access === "write" ? "; in work mode it may already have changed files" : ""}` };
    };
    const tools = this.toolsFor(ws);
    const agents = this.cfg.tools.length ? subagents(req.agents, tools) : {};
    const hasAgents = Object.keys(agents).length > 0;
    // A remote server cannot read files written here: agents go inline, and MCP servers (whose
    // config can hold secrets) are not sent to another machine.
    if (ws.kind === "ssh") return mark(await this.runWith(req, onEvent, ws, cwd, undefined, hasAgents ? JSON.stringify(agents) : undefined));
    if (!this.mcpNames().length && !hasAgents) return mark(await this.runWith(req, onEvent, ws, cwd));
    // The config can hold secrets: a private directory, removed as soon as the run ends.
    const dir = await mkdtemp(path.join(os.tmpdir(), "aic-mcp-"));
    try {
      let mcpFile: string | undefined;
      let agentsFile: string | undefined;
      if (this.mcpNames().length) {
        mcpFile = path.join(dir, "mcp.json");
        await writeFile(mcpFile, JSON.stringify({ mcpServers: this.cfg.mcpServers }), { mode: 0o600, flag: "wx" });
      }
      if (hasAgents) {
        agentsFile = path.join(dir, "agents.json");
        await writeFile(agentsFile, JSON.stringify(agents), { mode: 0o600, flag: "wx" });
      }
      return mark(await this.runWith(req, onEvent, ws, cwd, mcpFile, agentsFile));
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Exposed for tests: the process to start. A local run starts the CLI in the folder. A server run
   * starts this machine's own ssh client (batch mode, strict host keys: its keys and known_hosts, no
   * password prompt) and runs the server's CLI in the project folder there, under that server's sign-in.
   */
  command(args: string[], ws: RunWorkspace, cwd: string | undefined): { command: string; args: string[]; options: SpawnOptions } {
    if (ws.kind === "local") return { command: this.cfg.claudePath, args, options: { cwd: cwd!, env: this.cfg.env, stdio: ["pipe", "pipe", "pipe"], shell: false } };
    const remote = `cd -- ${shq(ws.path)} && exec ${shq(ws.claudePath ?? "claude")} ${args.map(shq).join(" ")}`;
    const env = sshEnv(this.cfg.env);
    return { command: "ssh", args: sshArgs(ws, remote), options: { env, stdio: ["pipe", "pipe", "pipe"], shell: false } };
  }

  private async runWith(req: OrchestratorRequest, onEvent: ((e: OrchestratorEvent) => void) | undefined, ws: RunWorkspace, cwd: string | undefined, mcpConfigPath?: string, agents?: string): Promise<OrchestratorResult> {
    const ac = new AbortController();
    let child: ChildProcess;
    const cmd = this.command(this.buildArgs(req, mcpConfigPath, agents, ws), ws, cwd);
    try {
      child = this.spawnFn(cmd.command, cmd.args, cmd.options);
    } catch (e) {
      return { ok: false, text: "", nativeSessionId: null, error: `could not start ${cmd.command}: ${e instanceof Error ? e.message : String(e)}`, toolUses: [] };
    }

    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
    const exited = new Promise<{ code: number | null; error?: Error }>((resolve) => {
      child.once("error", (error) => resolve({ code: null, error }));
      child.once("close", (code) => resolve({ code }));
    });

    // stdout is consumed with bounds: a process (or a grandchild) that keeps the pipe open after it
    // was killed or exited must not hang the request, and output past the cap is not buffered.
    let cutoff: NodeJS.Timeout | undefined;
    const closeOutput = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const scheduleCutoff = (ms: number) => {
      if (cutoff) return;
      cutoff = setTimeout(closeOutput, ms);
      cutoff.unref?.();
    };
    child.once("exit", () => scheduleCutoff(EXIT_DRAIN_MS));
    let outBytes = 0;
    let overflow = false;
    child.stdout?.on("data", (d: Buffer) => {
      outBytes += d.length;
      if (outBytes > MAX_STDOUT_BYTES && !overflow) {
        overflow = true;
        kill();
        closeOutput();
      }
    });

    let escalate: NodeJS.Timeout | undefined;
    const kill = () => {
      ac.abort();
      // Whatever happens to the process, stop reading its output after the grace periods.
      scheduleCutoff(KILL_GRACE_MS * 2);
      if (child.exitCode !== null || escalate) return;
      child.kill("SIGTERM");
      // Escalate if the CLI ignores SIGTERM.
      escalate = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, KILL_GRACE_MS);
      escalate.unref?.();
    };
    let timedOut = false;
    req.signal.addEventListener("abort", kill, { once: true });
    const timer = setTimeout(() => ((timedOut = true), kill()), this.cfg.timeoutMs);
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(req.prompt);

    try {
      const result = await consumeClaudeStream(jsonLines(child), {
        abort: ac,
        onEvent,
        maxResultChars: this.cfg.maxResultChars,
        checkCredential: (src) => {
          this.lastCredentialSource = src;
          return API_KEY_SOURCES.has(src) ? `refused: the local Claude CLI reported credential source "${src}"; this adapter uses only the CLI's own login` : null;
        },
      });
      if (overflow) {
        kill();
        return { ...result, ok: false, error: `Claude CLI output exceeded ${MAX_STDOUT_BYTES} bytes; the run was stopped` };
      }
      if (!result.ok) {
        kill();
        // Bounded wait: never hang on a process that refuses to exit.
        const { code, error } = await Promise.race([exited, new Promise<{ code: number | null; error?: Error }>((r) => setTimeout(() => r({ code: null }), KILL_GRACE_MS * 2).unref?.())]);
        if (error) return { ...result, error: `could not start claude: ${error.message}` };
        const tail = redact(stderr.trim().split(/\r?\n/).at(-1) ?? "").slice(0, 300);
        if (result.error === "Claude run ended without a result" && (code !== 0 || tail)) {
          return { ...result, error: `Claude CLI exited (${code ?? "signal"})${tail ? `: ${tail}` : ""}` };
        }
      }
      // A run that finished while the request was being cancelled, or after the time limit, does not count.
      if (req.signal.aborted) return { ...result, ok: false, error: "cancelled" };
      if (timedOut) return { ...result, ok: false, error: "timed out" };
      return result;
    } finally {
      clearTimeout(timer);
      clearTimeout(cutoff);
      req.signal.removeEventListener("abort", kill);
    }
  }
}

const KILL_GRACE_MS = 5_000;
/** Same shapes the contracts accept; checked again here because this is where they reach a command line. */
const SSH_DESTINATION = /^(?:[A-Za-z_][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const ABSOLUTE_PATH = /^\/[^\x00-\x1f\x7f]*$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** No ":" inside a prefix: it is the separator of the CLI's own rule syntax, `Bash(<prefix>:*)`. */
const COMMAND_PREFIX = /^[A-Za-z0-9][A-Za-z0-9 ._\/=@+-]{0,119}$/;
/** What ssh itself needs; the CLI's profile variables stay on this machine. */
const SSH_ENV = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "USERPROFILE", "SystemRoot"];
/** POSIX single-quoting for the one remote command line. */
const shq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
export const shellQuote = shq;

/**
 * Arguments for this machine's ssh client: batch mode (never a password prompt), strict host keys
 * (an unknown server is refused, not trusted on first use), and one remote command line.
 */
/** Commander's own ssh folder: $HOME/.ssh of the Commander process. */
export function commanderSshDir(): string {
  return path.join(process.env.HOME || os.homedir(), ".ssh");
}

/**
 * ssh resolves "~" from the account's passwd entry, not from $HOME. When Commander runs with its
 * own HOME (the account install does), ssh would read another known_hosts and offer other keys than
 * the ones Commander shows and trusts. So both are named explicitly.
 */
export function sshArgs(ws: { destination: string; port?: number | undefined }, remote: string, sshDir: string = commanderSshDir()): string[] {
  if (!SSH_DESTINATION.test(ws.destination)) throw new Error("invalid ssh destination");
  const q = (p: string) => `"${p.replace(/["\\]/g, "")}"`;
  const own = ["id_ed25519", "id_ecdsa", "id_rsa"].flatMap((n) => ["-o", `IdentityFile=${q(path.join(sshDir, n))}`]);
  return ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${q(path.join(sshDir, "known_hosts"))}`, ...own, "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30", ...(ws.port ? ["-p", String(ws.port)] : []), "--", ws.destination, remote];
}

/** The environment ssh itself needs, taken from an allowlisted environment. */
export function sshEnv(src: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of SSH_ENV) if (typeof src[k] === "string") env[k] = src[k]!;
  if (typeof process.env.SSH_AUTH_SOCK === "string") env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
  return env;
}

/** MCP server names become tool prefixes (`mcp__<name>`); anything else is dropped. */
const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Project agents as CLI subagents: safe names, tools narrowed to what the orchestrator itself has. */
function subagents(defs: Record<string, SubagentDefinition> | undefined, allowedTools: readonly string[]): Record<string, { description: string; prompt: string; tools: string[]; model?: string }> {
  const out: Record<string, { description: string; prompt: string; tools: string[]; model?: string }> = {};
  for (const [name, d] of Object.entries(defs ?? {}).slice(0, 32)) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) continue;
    const tools = (d.tools?.length ? d.tools.filter((t) => allowedTools.includes(t)) : [...allowedTools]);
    out[name] = { description: d.description.slice(0, 1000) || name, prompt: d.prompt.slice(0, 20_000), tools: tools.length ? tools : [...allowedTools], ...(d.model && /^[A-Za-z0-9._:\[\]-]{1,100}$/.test(d.model) ? { model: d.model } : {}) };
  }
  return out;
}

/** After the CLI exits, how long a grandchild may keep stdout open before it is closed. */
const EXIT_DRAIN_MS = 2_000;
const MAX_STDOUT_BYTES = 32 * 1024 * 1024;

const redact = (s: string) => s.replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted]");

/** Parses the CLI's stream-json stdout. Non-JSON lines are ignored. */
async function* jsonLines(child: ChildProcess): AsyncGenerator<SDKMessage> {
  if (!child.stdout) return;
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  // A destroyed stream emits "close" but not "end"; end the line iterator then too.
  child.stdout.once("close", () => rl.close());
  try {
    for await (const line of rl) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        yield JSON.parse(t) as SDKMessage;
      } catch {
        /* partial or non-JSON line */
      }
    }
  } finally {
    rl.close();
  }
}
