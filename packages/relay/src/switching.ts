import type { AdapterStatus, Advisor, AdvisorRequest, AdvisorResult, Orchestrator, OrchestratorEvent, OrchestratorRequest, OrchestratorResult } from "./adapters";
import { ClaudeCliAdvisor } from "./claude-cli-advisor";
import { ClaudeCliOrchestrator } from "./claude-cli-orchestrator";
import { ClaudeOrchestrator } from "./claude-orchestrator";
import { CodexAdvisor } from "./codex-advisor";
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
}

/** Where the current choice comes from: Agent Studio's runtime registry. */
export interface RuntimeLookup {
  assignmentFor(role: string): Promise<RoleAssignment | null>;
}

export const ADVISOR_PROVIDERS = ["claude-code", "codex", "openai-api"] as const;
export const ORCHESTRATOR_PROVIDERS = ["claude-code", "anthropic-api"] as const;

/** Builds the advisor adapter for a provider. Unknown providers are reported, never guessed. */
export function advisorFor(a: RoleAssignment, env: NodeJS.ProcessEnv = process.env): Advisor | string {
  const model = a.model ?? undefined;
  switch (a.providerId) {
    case "claude-code":
      return ClaudeCliAdvisor.fromEnv({ ...env, ...(model ? { CLAUDE_ADVISOR_MODEL: model } : {}) });
    case "codex":
      return CodexAdvisor.fromEnv({ ...env, ...(model ? { CODEX_ADVISOR_MODEL: model } : {}) });
    case "openai-api":
      return OpenAIAdvisor.fromEnv({ ...env, ...(model ? { OPENAI_ADVISOR_MODEL: model } : {}) });
    default:
      return `provider "${a.providerId}" cannot be the advisor (supported: ${ADVISOR_PROVIDERS.join(", ")})`;
  }
}

export function orchestratorFor(a: RoleAssignment, env: NodeJS.ProcessEnv = process.env): Orchestrator | string {
  const model = a.model ?? undefined;
  const e = { ...env, ...(model ? { CLAUDE_ORCHESTRATOR_MODEL: model } : {}) };
  switch (a.providerId) {
    case "claude-code":
      return ClaudeCliOrchestrator.fromEnv(e);
    case "anthropic-api":
      return ClaudeOrchestrator.fromEnv(e);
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

/** Caches one adapter per (provider, model); re-reads the assignment on every resolve(). */
class Switch<T> {
  private readonly cache = new Map<string, T | string>();
  /** Last resolved choice, for status display. */
  last: { assignment: RoleAssignment; adapter: T | string };

  constructor(
    private readonly role: string,
    private readonly lookup: RuntimeLookup | undefined,
    private readonly fallback: RoleAssignment,
    private readonly build: (a: RoleAssignment) => T | string,
  ) {
    this.last = { assignment: fallback, adapter: this.get(fallback) };
  }

  private get(a: RoleAssignment): T | string {
    const key = `${a.providerId}\u0000${a.model ?? ""}`;
    let v = this.cache.get(key);
    if (v === undefined) {
      v = this.build(a);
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
    this.last = { assignment: a, adapter: this.get(a) };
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
export const assignmentLabel = (a: RoleAssignment) => `${a.providerId}/${a.model ?? "default"}`.replace(/[^\x21-\x7e]/g, "_").slice(0, 200);

const asAdvisor = (v: Advisor | string): Advisor => (typeof v === "string" ? new UnavailableAdvisor(v) : v);
const asOrchestrator = (v: Orchestrator | string): Orchestrator => (typeof v === "string" ? new UnavailableOrchestrator(v) : v);

export class SwitchingAdvisor implements Advisor {
  private readonly sw: Switch<Advisor>;

  constructor(lookup: RuntimeLookup | undefined, fallback: RoleAssignment, build: (a: RoleAssignment) => Advisor | string = (a) => advisorFor(a)) {
    this.sw = new Switch("advisor", lookup, fallback, build);
  }

  get runtime(): string {
    return asAdvisor(this.sw.last.adapter).runtime;
  }

  /** The choice the last exchange used (or the configured default). */
  get assignment(): RoleAssignment {
    return this.sw.last.assignment;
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

  constructor(lookup: RuntimeLookup | undefined, fallback: RoleAssignment, build: (a: RoleAssignment) => Orchestrator | string = (a) => orchestratorFor(a)) {
    this.sw = new Switch("orchestrator", lookup, fallback, build);
  }

  get runtime(): string {
    return asOrchestrator(this.sw.last.adapter).runtime;
  }

  get assignment(): RoleAssignment {
    return this.sw.last.assignment;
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
