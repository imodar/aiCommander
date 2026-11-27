import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { query as sdkQuery, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AdapterStatus, Orchestrator, OrchestratorEvent, OrchestratorRequest, OrchestratorResult } from "./adapters";

/**
 * Claude orchestrator over the Claude Agent SDK, authenticated with an
 * Anthropic Console API key.
 *
 * Policy: Anthropic does not allow claude.ai subscription login in products
 * built on the Agent SDK. This adapter therefore passes only
 * ANTHROPIC_API_KEY to the subprocess and aborts the run if the SDK reports
 * any other credential source.
 *
 * Isolation for the first slice:
 * - read-only tools only: `tools` limits the session to Read, Glob, Grep and
 *   `permissionMode: "dontAsk"` denies anything not pre-approved;
 * - no filesystem settings, hooks or CLAUDE.md auto-loading (`settingSources: []`);
 *   imported project instructions are data, not authority;
 * - no MCP servers;
 * - a dedicated CLAUDE_CONFIG_DIR so native sessions are resumable and never
 *   mix with an operator's own ~/.claude;
 * - the subprocess environment is replaced, not inherited: no other secrets leak in;
 * - turn, budget and wall-clock limits.
 */

export const READ_ONLY_TOOLS = ["Read", "Glob", "Grep"] as const;

export interface ClaudeOrchestratorConfig {
  apiKey?: string | undefined;
  model?: string | undefined;
  /** Directory Claude may read. Should be an isolated worktree or checkout. */
  workdir?: string | undefined;
  /** Where the SDK keeps native session transcripts (for resume). */
  configDir?: string | undefined;
  maxTurns?: number;
  maxBudgetUsd?: number;
  timeoutMs?: number;
  maxResultChars?: number;
  /** true = each request brings the project's work location; no default folder is required. */
  workdirOptional?: boolean | undefined;
}

export type QueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

const SYSTEM_APPEND = [
  "You are the Claude orchestrator for the AI Command Center, answering a request relayed by the OpenAI advisor.",
  "You have read-only access to the working directory. You cannot edit files or run commands.",
  "Answer concisely with evidence (file paths, line numbers). Say clearly what you could not verify.",
].join("\n");

export class ClaudeOrchestrator implements Orchestrator {
  /** Its own name: native sessions of the API runtime and of the CLI are not interchangeable. */
  readonly runtime = "claude-api";
  private readonly cfg: {
    model: string;
    workdir: string | undefined;
    configDir: string | undefined;
    maxTurns: number;
    maxBudgetUsd: number;
    timeoutMs: number;
    maxResultChars: number;
  };
  private readonly apiKey: string | undefined;
  private readonly reason: string | undefined;

  constructor(
    config: ClaudeOrchestratorConfig,
    private readonly queryFn: QueryFn = sdkQuery as unknown as QueryFn,
  ) {
    this.apiKey = config.apiKey;
    this.cfg = {
      model: config.model ?? DEFAULT_CLAUDE_MODEL,
      workdir: config.workdir ? path.resolve(config.workdir) : undefined,
      configDir: config.configDir ? path.resolve(config.configDir) : undefined,
      maxTurns: config.maxTurns ?? 12,
      maxBudgetUsd: config.maxBudgetUsd ?? 1,
      timeoutMs: config.timeoutMs ?? 10 * 60_000,
      maxResultChars: config.maxResultChars ?? 24_000,
    };
    const missing: string[] = [];
    if (!this.apiKey) missing.push("ANTHROPIC_API_KEY");
    if (!this.cfg.workdir) {
      if (!config.workdirOptional) missing.push("CLAUDE_ORCHESTRATOR_WORKDIR");
    } else if (!existsSync(this.cfg.workdir) || !statSync(this.cfg.workdir).isDirectory()) missing.push("CLAUDE_ORCHESTRATOR_WORKDIR (not a directory)");
    if (!this.cfg.configDir) missing.push("CLAUDE_ORCHESTRATOR_CONFIG_DIR");
    this.reason = missing.length ? `missing ${missing.join(", ")}` : undefined;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env, extra: Pick<ClaudeOrchestratorConfig, "workdirOptional"> = {}): ClaudeOrchestrator {
    return new ClaudeOrchestrator({
      ...extra,
      apiKey: env.ANTHROPIC_API_KEY,
      model: env.CLAUDE_ORCHESTRATOR_MODEL,
      workdir: env.CLAUDE_ORCHESTRATOR_WORKDIR,
      configDir: env.CLAUDE_ORCHESTRATOR_CONFIG_DIR,
    });
  }

  status(): AdapterStatus {
    const base = {
      runtime: this.runtime,
      capabilities: { sendMessage: "supported", streamEvents: "supported", resume: "supported", cancel: "supported" } as const,
    };
    if (this.reason) return { ...base, state: "not_configured", reason: this.reason };
    return { ...base, state: "ready", model: this.cfg.model };
  }

  /** Exposed for tests: the exact options handed to the SDK. */
  buildOptions(req: OrchestratorRequest, abortController: AbortController): Options {
    const configDir = this.cfg.configDir!;
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const options: Options = {
      abortController,
      cwd: req.workspace?.kind === "local" ? req.workspace.path : this.cfg.workdir!,
      model: this.cfg.model,
      tools: [...READ_ONLY_TOOLS],
      // Only these tools exist. They are deliberately not pre-approved: a blanket
      // allow rule lets them read anywhere. Without one, reads inside `cwd` are
      // allowed and "dontAsk" denies everything else (absolute paths, symlinks out).
      permissionMode: "dontAsk",
      settingSources: [],
      mcpServers: {},
      strictMcpConfig: true,
      maxTurns: this.cfg.maxTurns,
      maxBudgetUsd: this.cfg.maxBudgetUsd,
      systemPrompt: { type: "preset", preset: "claude_code", append: SYSTEM_APPEND },
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: configDir,
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_API_KEY: this.apiKey!,
        CLAUDE_AGENT_SDK_CLIENT_APP: "aicommander/0.1.0",
      },
    };
    if (req.resumeNativeSessionId) options.resume = req.resumeNativeSessionId;
    return options;
  }

  async run(req: OrchestratorRequest, onEvent?: (e: OrchestratorEvent) => void): Promise<OrchestratorResult> {
    if (this.reason) return { ok: false, text: "", nativeSessionId: null, error: `Claude orchestrator not configured: ${this.reason}`, toolUses: [] };
    if (req.signal.aborted) return { ok: false, text: "", nativeSessionId: null, error: "cancelled", toolUses: [] };
    // This runtime runs on this machine and stays read-only; say so instead of half-honouring a project's setup.
    const refuse = (error: string): OrchestratorResult => ({ ok: false, text: "", nativeSessionId: null, error, toolUses: [] });
    if (req.workspace?.kind === "ssh") return refuse("the Anthropic API orchestrator runs on this machine only; choose Claude Code as the orchestrator for a project that lives on another server");
    if (req.workspace?.access === "write") return refuse("work mode needs the Claude Code orchestrator; the Anthropic API orchestrator is read-only");
    const dir = req.workspace?.kind === "local" ? req.workspace.path : this.cfg.workdir;
    if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) return refuse("this project has no work location on this machine: set one in Project setup, or configure CLAUDE_ORCHESTRATOR_WORKDIR");

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    req.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(), this.cfg.timeoutMs);
    try {
      return await consumeClaudeStream(this.queryFn({ prompt: req.prompt, options: this.buildOptions(req, ac) }), {
        abort: ac,
        onEvent,
        maxResultChars: this.cfg.maxResultChars,
        checkCredential: (src) => (src === "ANTHROPIC_API_KEY" ? null : `refused: credential source is "${src}", only an Anthropic API key is permitted`),
      }).then((r) => (req.signal.aborted ? { ...r, ok: false, error: "cancelled" } : r));
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener("abort", onAbort);
    }
  }
}

export interface ConsumeOptions {
  abort: AbortController;
  onEvent?: ((e: OrchestratorEvent) => void) | undefined;
  maxResultChars: number;
  /** Returns a refusal reason for an unacceptable credential source, or null to continue. */
  checkCredential: (apiKeySource: string) => string | null;
}

/**
 * Turns a Claude Code message stream (Agent SDK messages, or the CLI's
 * `--output-format stream-json` lines, which have the same shape) into one
 * orchestrator result. Only the final `result` message counts as success.
 */
export async function consumeClaudeStream(stream: AsyncIterable<SDKMessage>, o: ConsumeOptions): Promise<OrchestratorResult> {
  const toolUses: string[] = [];
  let nativeSessionId: string | null = null;
  let lastText = "";
  const clip = (t: string) => (t.length <= o.maxResultChars ? t : `${t.slice(0, o.maxResultChars)}\n[truncated by Commander]`);
  try {
    for await (const msg of stream) {
      if (msg.type === "system" && msg.subtype === "init") {
        nativeSessionId = msg.session_id;
        o.onEvent?.({ type: "session", nativeSessionId });
        const refusal = o.checkCredential(String(msg.apiKeySource));
        if (refusal) {
          o.abort.abort();
          return { ok: false, text: "", nativeSessionId, error: refusal, toolUses };
        }
      } else if (msg.type === "assistant" && msg.parent_tool_use_id === null) {
        for (const block of msg.message.content) {
          if (block.type === "tool_use") {
            // Delegations name the subagent, so the log can show which project agent did the work.
            const sub = (block.name === "Task" || block.name === "Agent") && typeof (block.input as { subagent_type?: unknown } | undefined)?.subagent_type === "string" ? (block.input as { subagent_type: string }).subagent_type : null;
            toolUses.push(sub ? `Task:${sub.slice(0, 64)}` : block.name);
            o.onEvent?.({ type: "tool_use", tool: block.name });
          } else if (block.type === "text" && block.text.trim()) {
            lastText = block.text;
            o.onEvent?.({ type: "text", text: block.text });
          }
        }
      } else if (msg.type === "result") {
        nativeSessionId = msg.session_id ?? nativeSessionId;
        const base = { nativeSessionId, numTurns: msg.num_turns, costUsd: msg.total_cost_usd, toolUses };
        if (msg.subtype === "success" && !msg.is_error) return { ...base, ok: true, text: clip(msg.result || lastText) };
        const detail = msg.subtype === "success" ? msg.result : [msg.subtype, ...(msg.errors ?? [])].join(": ");
        return { ...base, ok: false, text: clip(lastText), error: `Claude run failed: ${String(detail).slice(0, 500)}` };
      }
    }
    return { ok: false, text: clip(lastText), nativeSessionId, error: o.abort.signal.aborted ? "cancelled or timed out" : "Claude run ended without a result", toolUses };
  } catch (e) {
    const why = o.abort.signal.aborted ? "cancelled or timed out" : e instanceof Error ? e.message.slice(0, 300) : "unknown error";
    return { ok: false, text: clip(lastText), nativeSessionId, error: `Claude run failed: ${why}`, toolUses };
  }
}
