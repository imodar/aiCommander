import type { AgentIdentity } from "./identity";

/*
 * Whether a session can use its inbox tools at all.
 *
 * A Claude Code session started with `--agent X` may use only the tools on the `tools:` line of agent
 * X's definition (.claude/agents/X.md), MCP tools included. If that line does not allow the commander
 * server's check_inbox and reply_to_message, the session is connected to the Agent Channel (/mcp shows
 * it connected) but cannot read or answer a message: a wake reaches it and nothing more happens.
 *
 * Read-only: the session's launch arguments (only `--agent` is used) and the project's imported agent
 * definitions. Commander never edits an agent definition; that belongs to the project.
 */

export const INBOX_TOOLS = ["check_inbox", "reply_to_message"] as const;
const SERVER = "commander";

export interface ToolBlock {
  /** The value of --agent the session runs with. */
  agent: string;
  /** The definition's path in the project, as imported. */
  definition: string;
  /** Its tools line, as read. */
  tools: string[];
  /** Inbox tools it does not allow. */
  missing: string[];
  observedAt: string;
}

/** The value of `--agent` in a Claude Code command line, or null. */
export function agentFlag(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--agent") return argv[i + 1] && !argv[i + 1]!.startsWith("-") ? argv[i + 1]! : null;
    if (a.startsWith("--agent=")) return a.slice("--agent=".length) || null;
  }
  return null;
}

/** Inbox tools a tools line does not allow (an empty or absent line allows every tool). */
export function missingInboxTools(tools: readonly string[]): string[] {
  if (!tools.length) return [];
  const allows = (t: string) => tools.some((e) => {
    const x = e.trim();
    return x === "*" || x === `mcp__${SERVER}` || x === `mcp__${SERVER}__*` || x === `mcp__${SERVER}__${t}`;
  });
  return INBOX_TOOLS.filter((t) => !allows(t));
}

/** The plain-language reason shown with a waiting message and in the incident. */
export function toolBlockText(name: string, b: ToolBlock): string {
  const add = b.missing.map((t) => `mcp__${SERVER}__${t}`).join(", ");
  return `${name} cannot read its inbox: it runs as agent "${b.agent}", which may use only the tools on the tools: line of ${b.definition}, and ${b.missing.join(" and ")} ${b.missing.length > 1 ? "are" : "is"} not on it. Add ${add} to that line in the project, then restart ${name} (definition as last imported into Commander).`;
}

export interface RuntimeReading {
  /** The running Claude Code's arguments. */
  argv: string[];
  /** When that process started (from its age), or null when not known. */
  startedAt: string | null;
}

export interface ToolAccessDeps {
  /** The running session's process; null when not readable (not a native session, stopped). */
  probe(agent: AgentIdentity): Promise<RuntimeReading | null>;
  definitions(projectId: string): Promise<Array<{ name: string; path: string; tools: string[] }>>;
  now?: () => number;
  /** How long one reading is reused (default 10 minutes). */
  ttlMs?: number;
}

export class ToolAccess {
  private readonly cache = new Map<string, { at: number; generation: number; block: ToolBlock | null; read: boolean; startedAt: string | null }>();
  private readonly inflight = new Map<string, Promise<ToolBlock | null>>();

  constructor(private readonly deps: ToolAccessDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private fresh(agent: AgentIdentity) {
    const c = this.cache.get(agent.agentId);
    // A session that could not be read is tried again sooner than a reading is reused.
    const ttl = c?.read ? (this.deps.ttlMs ?? 10 * 60_000) : 2 * 60_000;
    return c && c.generation === agent.binding.generation && this.now() - c.at < ttl ? c : null;
  }

  /** The last reading without waiting (starts a new one in the background when there is none or it is old). */
  peek(agent: AgentIdentity): ToolBlock | null {
    const c = this.fresh(agent);
    if (!c) void this.check(agent).catch(() => undefined);
    return c?.block ?? null;
  }

  /** When the running process started, from the last reading (null: not read yet, or not known). */
  startedAt(agent: AgentIdentity): string | null {
    return this.fresh(agent)?.startedAt ?? this.cache.get(agent.agentId)?.startedAt ?? null;
  }

  /** Reads (or reuses) whether the session's agent definition hides its inbox tools. */
  check(agent: AgentIdentity): Promise<ToolBlock | null> {
    const c = this.fresh(agent);
    if (c) return Promise.resolve(c.block);
    const running = this.inflight.get(agent.agentId);
    if (running) return running;
    const p = this.read(agent).finally(() => this.inflight.delete(agent.agentId));
    this.inflight.set(agent.agentId, p);
    return p;
  }

  private async read(agent: AgentIdentity): Promise<ToolBlock | null> {
    const generation = agent.binding.generation;
    const reading = await this.deps.probe(agent).catch(() => null);
    const argv = reading?.argv ?? null;
    const flag = argv ? agentFlag(argv) : null;
    let block: ToolBlock | null = null;
    if (flag) {
      const defs = await this.deps.definitions(agent.projectId).catch(() => []);
      const base = (p: string) => p.split("/").pop()!.replace(/\.md$/i, "");
      const def = defs.find((d) => d.name === flag) ?? defs.find((d) => base(d.path) === flag) ?? null;
      const missing = def ? missingInboxTools(def.tools) : [];
      if (def && missing.length) block = { agent: flag, definition: def.path, tools: def.tools, missing, observedAt: new Date(this.now()).toISOString() };
    }
    // An unreadable session is never reported as blocked; it is read again after a short pause.
    this.cache.set(agent.agentId, { at: this.now(), generation, block, read: argv !== null, startedAt: reading?.startedAt ?? null });
    return block;
  }
}
