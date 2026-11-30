import { createHash } from "node:crypto";
import type { AdapterStatus, Advisor, AdvisorRequest, AdvisorResult, Orchestrator, OrchestratorEvent, OrchestratorRequest, OrchestratorResult } from "./adapters";
import { ClaudeCliAdvisor } from "./claude-cli-advisor";
import { ClaudeCliOrchestrator, claudeCliEnv } from "./claude-cli-orchestrator";
import { ClaudeOrchestrator } from "./claude-orchestrator";
import { allowlistedEnv, CodexAdvisor, codexIsolation } from "./codex-advisor";
import { OpenAIAdvisor } from "./openai-advisor";

/**
 * Runtime switching for Agent Studio: the owner picks which provider (and
 * model) fills the advisor and orchestrator roles, and the next owner message
 * uses that choice without a restart.
 *
 * The relay calls `resolve()` once at the start of each exchange and uses the
 * returned adapter for that whole exchange, so one request never mixes
 * runtimes, even while another session switches.
 */

export interface RoleAssignment {
  providerId: string;
  /** null = the runtime's own default model. */
  model: string | null;
  /** Managed account (sign-in profile or key) to run under; absent = this machine's default. */
  accountId?: string | null | undefined;
}

/** Where the current choice comes from: Agent Studio's runtime registry. */
export interface RuntimeLookup {
  assignmentFor(role: string): Promise<RoleAssignment | null>;
  /** Env to add for the role's chosen account (profile dir or API key). Values are secrets: never logged. */
  envFor?(role: string): Promise<Record<string, string>>;
  /** MCP servers the owner enabled for the role, secrets resolved. */
  mcpConfigFor?(role: string): Promise<{ mcpServers: Record<string, unknown> }>;
}

/** What an assignment brings besides provider and model: account env and MCP servers. */
export interface RuntimeExtras {
  env: Record<string, string>;
  mcpServers: Record<string, unknown>;
}
const NO_EXTRAS: RuntimeExtras = { env: {}, mcpServers: {} };

/** Each managed account gets its own native-session namespace, so a switch starts fresh (with a brief). */
export function runtimeNameFor(base: string, accountId: string | null | undefined): string {
  if (!accountId || accountId.startsWith("system-")) return base;
  return `${base}-${accountId.replace(/_/g, "-")}`.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40);
}

/** Only the variables an account may set reach each runtime. */
const pick = (env: Record<string, string>, keys: string[]) => Object.fromEntries(keys.filter((k) => env[k]).map((k) => [k, env[k]!]));

export const ADVISOR_PROVIDERS = ["claude-code", "codex", "openai-api", "openrouter", "omniroute"] as const;
export const ORCHESTRATOR_PROVIDERS = ["claude-code", "anthropic-api", "openrouter", "omniroute"] as const;

/**
 * OpenRouter is Claude Code itself pointed at OpenRouter's Anthropic-compatible endpoint:
 * only the base URL and the account's key are added. Without a key it refuses, so it never
 * quietly runs on the machine's own Claude sign-in instead.
 */
const OPENROUTER_ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"];
const openRouterEnv = (extras: RuntimeExtras): Record<string, string> | string =>
  extras.env.ANTHROPIC_AUTH_TOKEN && extras.env.ANTHROPIC_BASE_URL ? pick(extras.env, OPENROUTER_ENV) : "OpenRouter needs an OpenRouter key: add one under Accounts & Keys and choose it for this role";

/**
 * OmniRoute: Claude Code pointed at the OmniRoute gateway on this server (free models only).
 * Its key comes from the server's own OmniRoute account; the model settings send every alias
 * to the free route. Without them it refuses, never falling back to the machine's Claude sign-in.
 */
const OMNIROUTE_ENV = [...OPENROUTER_ENV, "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"];
const omniRouteEnv = (extras: RuntimeExtras): Record<string, string> | string =>
  extras.env.ANTHROPIC_AUTH_TOKEN && extras.env.ANTHROPIC_BASE_URL ? pick(extras.env, OMNIROUTE_ENV) : "OmniRoute is not ready on this server: run deploy/account/update.sh, then choose \"OmniRoute on this server\" for this role";

/** Builds the advisor adapter for a provider. Unknown providers are reported, never guessed. */
export function advisorFor(a: RoleAssignment, env: NodeJS.ProcessEnv = process.env, extras: RuntimeExtras = NO_EXTRAS): Advisor | string {
  const model = a.model ?? undefined;
  switch (a.providerId) {
    case "claude-code":
      return new ClaudeCliAdvisor({ workdir: env.CLAUDE_ADVISOR_WORKDIR ?? env.CLAUDE_ORCHESTRATOR_WORKDIR, claudePath: env.CLAUDE_ADVISOR_PATH ?? env.CLAUDE_PATH, model: model ?? env.CLAUDE_ADVISOR_MODEL, env: { ...claudeCliEnv(env), ...pick(extras.env, ["CLAUDE_CONFIG_DIR"]) } });
    case "codex": {
      const iso = codexIsolation(env);
      return new CodexAdvisor({ workdir: env.CODEX_ADVISOR_WORKDIR, codexPath: env.CODEX_ADVISOR_PATH ?? env.CODEX_PATH, model: model ?? env.CODEX_ADVISOR_MODEL, env: { ...allowlistedEnv(env), ...pick(extras.env, ["CODEX_HOME"]) }, ...("reason" in iso ? { blockedReason: iso.reason } : {}) });
    }
    case "openrouter": {
      const or = openRouterEnv(extras);
      if (typeof or === "string") return or;
      return new ClaudeCliAdvisor({ workdir: env.CLAUDE_ADVISOR_WORKDIR ?? env.CLAUDE_ORCHESTRATOR_WORKDIR, claudePath: env.CLAUDE_ADVISOR_PATH ?? env.CLAUDE_PATH, model, env: { ...claudeCliEnv(env), ...or } });
    }
    case "omniroute": {
      const om = omniRouteEnv(extras);
      if (typeof om === "string") return om;
      return new ClaudeCliAdvisor({ workdir: env.CLAUDE_ADVISOR_WORKDIR ?? env.CLAUDE_ORCHESTRATOR_WORKDIR, claudePath: env.CLAUDE_ADVISOR_PATH ?? env.CLAUDE_PATH, model, env: { ...claudeCliEnv(env), ...om } });
    }
    case "openai-api":
      return OpenAIAdvisor.fromEnv({ ...env, ...pick(extras.env, ["OPENAI_API_KEY"]), ...(model ? { OPENAI_ADVISOR_MODEL: model } : {}) });
    default:
      return `provider "${a.providerId}" cannot be the advisor (supported: ${ADVISOR_PROVIDERS.join(", ")})`;
  }
}

export function orchestratorFor(a: RoleAssignment, env: NodeJS.ProcessEnv = process.env, extras: RuntimeExtras = NO_EXTRAS): Orchestrator | string {
  const model = a.model ?? undefined;
  const e: NodeJS.ProcessEnv = { ...env, ...(model ? { CLAUDE_ORCHESTRATOR_MODEL: model } : {}) };
  switch (a.providerId) {
    case "claude-code":
      return new ClaudeCliOrchestrator({ workdir: e.CLAUDE_ORCHESTRATOR_WORKDIR, workdirOptional: true, claudePath: e.CLAUDE_PATH, model: e.CLAUDE_ORCHESTRATOR_MODEL, env: { ...claudeCliEnv(e), ...pick(extras.env, ["CLAUDE_CONFIG_DIR"]) }, mcpServers: extras.mcpServers });
    case "openrouter": {
      const or = openRouterEnv(extras);
      if (typeof or === "string") return or;
      return new ClaudeCliOrchestrator({ workdir: e.CLAUDE_ORCHESTRATOR_WORKDIR, workdirOptional: true, claudePath: e.CLAUDE_PATH, model, env: { ...claudeCliEnv(e), ...or }, mcpServers: extras.mcpServers });
    }
    case "omniroute": {
      const om = omniRouteEnv(extras);
      if (typeof om === "string") return om;
      return new ClaudeCliOrchestrator({ workdir: e.CLAUDE_ORCHESTRATOR_WORKDIR, workdirOptional: true, claudePath: e.CLAUDE_PATH, model, env: { ...claudeCliEnv(e), ...om }, mcpServers: extras.mcpServers });
    }
    case "anthropic-api":
      return ClaudeOrchestrator.fromEnv({ ...e, ...pick(extras.env, ["ANTHROPIC_API_KEY"]) }, { workdirOptional: true });
    default:
      return `provider "${a.providerId}" cannot be the orchestrator (supported: ${ORCHESTRATOR_PROVIDERS.join(", ")})`;
  }
}

const notConfigured = (runtime: string, reason: string): AdapterStatus => ({
  runtime,
  state: "not_configured",
  reason,
  capabilities: { sendMessage: "unsupported", streamEvents: "unsupported", resume: "unsupported", cancel: "unsupported" },
});

const MAX_CACHED = 16;

/**
 * Caches one adapter per (provider, model, account, extras); re-reads the assignment, the
 * account env and the MCP config on every resolve(), so a rotated key or a newly enabled
 * server applies on the next exchange. The cache key holds only a hash of the extras.
 */
class Switch<T> {
  private readonly cache = new Map<string, T | string>();
  /** Last resolved choice, for status display. */
  last: { assignment: RoleAssignment; adapter: T | string };

  constructor(
    private readonly role: string,
    private readonly lookup: RuntimeLookup | undefined,
    readonly fallback: RoleAssignment,
    private readonly build: (a: RoleAssignment, extras: RuntimeExtras) => T | string,
  ) {
    this.last = { assignment: fallback, adapter: this.get(fallback, NO_EXTRAS) };
  }

  private get(a: RoleAssignment, extras: RuntimeExtras): T | string {
    const digest = createHash("sha256").update(JSON.stringify([extras.env, extras.mcpServers])).digest("hex");
    const key = `${a.providerId}\u0000${a.model ?? ""}\u0000${a.accountId ?? ""}\u0000${digest}`;
    let v = this.cache.get(key);
    if (v === undefined) {
      v = this.build(a, extras);
      if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, v);
    }
    return v;
  }

  async resolve(): Promise<{ assignment: RoleAssignment; adapter: T | string }> {
    let a = this.fallback;
    try {
      a = (await this.lookup?.assignmentFor(this.role)) ?? this.fallback;
    } catch {
      /* registry unreadable: keep the configured default */
    }
    let extras = NO_EXTRAS;
    if (a !== this.fallback) {
      try {
        const [env, mcp] = await Promise.all([this.lookup?.envFor?.(this.role) ?? {}, this.lookup?.mcpConfigFor?.(this.role) ?? { mcpServers: {} }]);
        extras = { env, mcpServers: mcp.mcpServers };
      } catch (e) {
        // The chosen account cannot be used (deleted, locked store): say so instead of silently using another one.
        const why = `the account chosen for the ${this.role} cannot be used (${e instanceof Error ? e.message.slice(0, 200) : "unknown error"})`;
        this.last = { assignment: a, adapter: why };
        return this.last;
      }
    }
    this.last = { assignment: a, adapter: this.get(a, extras) };
    return this.last;
  }
}

class UnavailableAdvisor implements Advisor {
  readonly runtime = "advisor";
  constructor(private readonly reason: string) {}
  status() {
    return notConfigured(this.runtime, this.reason);
  }
  async respond(): Promise<AdvisorResult> {
    return { ok: false, text: "", error: this.reason, orchestratorCalls: 0 };
  }
}

class UnavailableOrchestrator implements Orchestrator {
  readonly runtime = "orchestrator";
  constructor(private readonly reason: string) {}
  status() {
    return notConfigured(this.runtime, this.reason);
  }
  async run(): Promise<OrchestratorResult> {
    return { ok: false, text: "", nativeSessionId: null, error: this.reason, toolUses: [] };
  }
}

/** "provider/model" as a printable token (models may be any string). */
export const assignmentLabel = (a: RoleAssignment) => `${a.providerId}/${a.model ?? "default"}${a.accountId ? `@${a.accountId}` : ""}`.replace(/[^\x21-\x7e]/g, "_").slice(0, 200);

/** Same adapter under an account-specific runtime name (separate native sessions per account). */
function withRuntimeName<T extends Advisor | Orchestrator>(v: T | string, accountId: string | null | undefined): T | string {
  if (typeof v === "string") return v;
  const name = runtimeNameFor(v.runtime, accountId);
  if (name === v.runtime) return v;
  return new Proxy(v, {
    get(target, prop, receiver) {
      if (prop === "runtime") return name;
      if (prop === "status") return () => ({ ...target.status(), runtime: name });
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const asAdvisor = (v: Advisor | string): Advisor => (typeof v === "string" ? new UnavailableAdvisor(v) : v);
const asOrchestrator = (v: Orchestrator | string): Orchestrator => (typeof v === "string" ? new UnavailableOrchestrator(v) : v);

export class SwitchingAdvisor implements Advisor {
  private readonly sw: Switch<Advisor>;

  constructor(lookup: RuntimeLookup | undefined, fallback: RoleAssignment, build: (a: RoleAssignment, extras: RuntimeExtras) => Advisor | string = (a, x) => withRuntimeName(advisorFor(a, process.env, x), a.accountId)) {
    this.sw = new Switch("advisor", lookup, fallback, build);
  }

  get runtime(): string {
    return asAdvisor(this.sw.last.adapter).runtime;
  }

  /** The choice the last exchange used (or the configured default). */
  get assignment(): RoleAssignment {
    return this.sw.last.assignment;
  }

  /** The server's configured default, used when nothing is chosen in Agent Studio. */
  get defaultAssignment(): RoleAssignment {
    return this.sw.fallback;
  }

  async resolve(): Promise<Advisor> {
    return (await this.choose()).adapter;
  }

  async choose(): Promise<{ adapter: Advisor; label: string }> {
    const c = await this.sw.resolve();
    return { adapter: asAdvisor(c.adapter), label: assignmentLabel(c.assignment) };
  }

  status(): AdapterStatus {
    return asAdvisor(this.sw.last.adapter).status();
  }

  async respond(req: AdvisorRequest): Promise<AdvisorResult> {
    return (await this.resolve()).respond(req);
  }
}

export class SwitchingOrchestrator implements Orchestrator {
  private readonly sw: Switch<Orchestrator>;

  constructor(lookup: RuntimeLookup | undefined, fallback: RoleAssignment, build: (a: RoleAssignment, extras: RuntimeExtras) => Orchestrator | string = (a, x) => withRuntimeName(orchestratorFor(a, process.env, x), a.accountId)) {
    this.sw = new Switch("orchestrator", lookup, fallback, build);
  }

  get runtime(): string {
    return asOrchestrator(this.sw.last.adapter).runtime;
  }

  get assignment(): RoleAssignment {
    return this.sw.last.assignment;
  }

  get defaultAssignment(): RoleAssignment {
    return this.sw.fallback;
  }

  async resolve(): Promise<Orchestrator> {
    return (await this.choose()).adapter;
  }

  async choose(): Promise<{ adapter: Orchestrator; label: string }> {
    const c = await this.sw.resolve();
    return { adapter: asOrchestrator(c.adapter), label: assignmentLabel(c.assignment) };
  }

  status(): AdapterStatus {
    return asOrchestrator(this.sw.last.adapter).status();
  }

  async run(req: OrchestratorRequest, onEvent?: (e: OrchestratorEvent) => void): Promise<OrchestratorResult> {
    return (await this.resolve()).run(req, onEvent);
  }
}
