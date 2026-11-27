import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  nowTimestamp,
  type ProviderId,
  type RoleClass,
  roleClassOf,
  type RuntimeAssignment,
  RuntimeAssignment as RuntimeAssignmentSchema,
  type RuntimeHealth,
  type RuntimeProvider,
  type RuntimeRegistry,
  RuntimeRole,
  type SetAssignmentRequest,
} from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { z } from "zod";
import { HttpError } from "../http/errors";
import { readSecretFile } from "../secrets";
import type { AccountsService } from "../accounts/service";

/** Which managed account kind can back each runtime (Accounts page). */
const ACCOUNT_KIND = { "claude-code": "claude-cli", codex: "codex-cli", glm: "zai-api-key", "anthropic-api": "anthropic-api-key", "openai-api": "openai-api-key", "zai-api": "zai-api-key" } as const;

/*
 * Which runtimes this host can use. CLIs (Claude Code, Codex) run on the
 * owner's own logins and are detected on PATH; nothing reads their
 * credentials. API providers and GLM need a key, held in a 0600 file named in
 * the optional runtimes config file (AICOMMANDER_RUNTIMES_FILE); the key is
 * read only to make a health request and is never returned or logged.
 * Assignments (role -> provider/model) live in the data root and are read on
 * every call, so a switch takes effect on the next request without restart.
 */

export interface ProviderDef {
  id: ProviderId;
  kind: "cli" | "api";
  label: string;
  vendor: RuntimeProvider["vendor"];
  roles: RoleClass[];
  command?: string;
  models: Array<{ id: string; label: string }>;
  /** API health check: GET <baseUrl><path> with the key. */
  api?: { baseUrl: string; path: string; headers: (key: string) => Record<string, string> };
}

const DEFAULT = { id: "default", label: "Runtime default" };

export const PROVIDERS: ProviderDef[] = [
  {
    id: "claude-code",
    kind: "cli",
    label: "Claude Code CLI",
    vendor: "anthropic",
    roles: ["advisor", "orchestrator", "worker"],
    command: "claude",
    models: [DEFAULT, { id: "opus", label: "Opus (latest)" }, { id: "sonnet", label: "Sonnet (latest)" }, { id: "haiku", label: "Haiku (latest)" }],
  },
  {
    id: "codex",
    kind: "cli",
    label: "Codex CLI",
    vendor: "openai",
    roles: ["advisor", "worker"],
    command: "codex",
    models: [DEFAULT],
  },
  {
    id: "glm",
    kind: "cli",
    label: "GLM through Claude Code (Z.ai)",
    vendor: "zhipu",
    roles: ["worker"],
    command: "claude",
    models: [DEFAULT, { id: "glm-4.6", label: "GLM-4.6" }],
  },
  {
    id: "anthropic-api",
    kind: "api",
    label: "Anthropic API",
    vendor: "anthropic",
    roles: ["orchestrator", "worker"],
    models: [DEFAULT],
    api: { baseUrl: "https://api.anthropic.com", path: "/v1/models?limit=100", headers: (k) => ({ "x-api-key": k, "anthropic-version": "2023-06-01" }) },
  },
  {
    id: "openai-api",
    kind: "api",
    label: "OpenAI API",
    vendor: "openai",
    roles: ["advisor"],
    models: [DEFAULT],
    api: { baseUrl: "https://api.openai.com", path: "/v1/models", headers: (k) => ({ authorization: `Bearer ${k}` }) },
  },
  {
    id: "zai-api",
    kind: "api",
    label: "Z.ai API (GLM)",
    vendor: "zhipu",
    roles: ["worker"],
    models: [DEFAULT, { id: "glm-4.6", label: "GLM-4.6" }],
    api: { baseUrl: "https://api.z.ai", path: "/api/paas/v4/models", headers: (k) => ({ authorization: `Bearer ${k}` }) },
  },
];

const ModelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/);
export const RuntimesFile = z.strictObject({
  providers: z
    .record(
      z.string(),
      z.strictObject({
        disabled: z.boolean().optional(),
        /** CLI providers: absolute path or a bare command name looked up on PATH. */
        command: z.string().max(200).optional(),
        /** API providers and GLM: absolute path to a 0600 file holding the key. */
        keyFile: z.string().refine(path.isAbsolute, "must be absolute").optional(),
        /** API providers: override for tests or a gateway; https only unless loopback. */
        baseUrl: z.url().optional(),
        models: z.array(ModelId).max(63).optional(),
      }),
    )
    .default({}),
  /** Absolute commands the owner allows as stdio MCP servers (the UI can only pick from these). */
  mcpCommands: z.array(z.string().refine(path.isAbsolute, "must be absolute")).max(32).default([]),
});
export type RuntimesFile = z.input<typeof RuntimesFile> & { providers: z.infer<typeof RuntimesFile>["providers"]; mcpCommands?: string[] };

/** The runtimes file holds paths only, but it decides which binaries run: it must not be writable by others. */
export async function loadRuntimesFile(file: string): Promise<RuntimesFile> {
  const st = await stat(file);
  if (!st.isFile()) throw new Error(`AICOMMANDER_RUNTIMES_FILE is not a regular file: ${file}`);
  if ((st.mode & 0o022) !== 0) throw new Error(`AICOMMANDER_RUNTIMES_FILE must not be group/world writable: ${file}`);
  const parsed = RuntimesFile.safeParse(JSON.parse(await readFile(file, "utf8")));
  if (!parsed.success) throw new Error(`AICOMMANDER_RUNTIMES_FILE is invalid: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  for (const id of Object.keys(parsed.data.providers)) if (!PROVIDERS.some((p) => p.id === id)) throw new Error(`AICOMMANDER_RUNTIMES_FILE names an unknown provider: ${id}`);
  return parsed.data;
}

const Assignments = z.record(RuntimeRole, RuntimeAssignmentSchema);
const ASSIGNMENTS_PATH = ["settings", "runtimes.json"];

export async function which(cmd: string): Promise<string | null> {
  if (cmd.includes("/")) return (await access(cmd, constants.X_OK).then(() => true, () => false)) ? cmd : null;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    // npm puts node_modules/.bin first on PATH; a CLI bundled by a dependency is not the owner's install.
    if (!dir || dir.split(path.sep).includes("node_modules")) continue;
    const p = path.join(dir, cmd);
    if (await access(p, constants.X_OK).then(() => true, () => false)) return p;
  }
  return null;
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    // No shell; a minimal environment so nothing secret is passed along.
    const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LANG: "C.UTF-8" };
    execFile(cmd, args, { timeout: timeoutMs, env, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout}${stderr}`.trim().split("\n")[0]?.slice(0, 200) ?? "" });
    });
  });
}

/**
 * The binary a CLI runtime runs, resolved the same way the relay does: the
 * runtimes file first, then CLAUDE_PATH / CODEX_PATH, then PATH (skipping
 * node_modules/.bin), so the health check and the real runtime agree.
 */
export function cliCommand(id: "claude-code" | "codex" | "glm", file: RuntimesFile): Promise<string | null> {
  const env = id === "codex" ? process.env.CODEX_PATH : process.env.CLAUDE_PATH;
  return which(file.providers[id]?.command ?? env ?? (id === "codex" ? "codex" : "claude"));
}

export function safeBaseUrl(u: string): string {
  const url = new URL(u);
  const loopback = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(url.hostname);
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) throw new Error(`runtime baseUrl must be https: ${u}`);
  return url.origin;
}

/** GET the provider's models list with a key. Never throws; the key is not logged. */
export async function probeApi(
  def: ProviderDef,
  key: string,
  baseUrl: string | undefined,
  opts: { fetch?: typeof fetch; timeoutMs?: number },
): Promise<RuntimeHealth & { liveModels?: Array<{ id: string; label: string }> }> {
  try {
    const base = safeBaseUrl(baseUrl ?? def.api!.baseUrl);
    const res = await (opts.fetch ?? fetch)(`${base}${def.api!.path}`, {
      headers: { ...def.api!.headers(key), accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) return { state: "failing", detail: `models endpoint answered HTTP ${res.status}` };
    const body = (await res.json().catch(() => null)) as { data?: Array<{ id?: unknown; display_name?: unknown }> } | null;
    const live = (body?.data ?? [])
      .filter((m) => typeof m.id === "string" && ModelId.safeParse(m.id).success)
      .slice(0, 63)
      .map((m) => ({ id: m.id as string, label: typeof m.display_name === "string" ? m.display_name.slice(0, 120) : (m.id as string) }));
    return { state: "ok", detail: `${live.length} models listed`, ...(live.length ? { liveModels: [DEFAULT, ...live] } : {}) };
  } catch (e) {
    return { state: "failing", detail: `request failed: ${(e as Error).name}` };
  }
}

export class RuntimeRegistryService {
  private readonly health = new Map<ProviderId, RuntimeHealth & { version?: string; liveModels?: Array<{ id: string; label: string }> }>();

  constructor(
    private readonly store: CommanderStore,
    private readonly file: RuntimesFile,
    private readonly opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
  ) {}

  private accounts: AccountsService | null = null;

  /** Late-bound to avoid a construction cycle: accounts can back runtimes (keys, CLI profiles). */
  useAccounts(a: AccountsService): void {
    this.accounts = a;
  }

  private async accountsFor(id: ProviderId) {
    if (!this.accounts) return [];
    const kind = ACCOUNT_KIND[id];
    // CLI runtimes list every profile; key runtimes only accounts that hold a key.
    return (await this.accounts.ofKind(kind)).filter((a) => a.hasSecret || a.kind === "claude-cli" || a.kind === "codex-cli");
  }

  private conf(id: ProviderId) {
    return this.file.providers[id] ?? {};
  }

  private async resolve(def: ProviderDef): Promise<{ configured: boolean; command?: string }> {
    const c = this.conf(def.id);
    if (c.disabled) return { configured: false };
    if (def.kind === "cli") {
      const bin = await cliCommand(def.id as "claude-code" | "codex" | "glm", this.file);
      // GLM runs Claude Code against Z.ai, so it also needs its key file.
      if (def.id === "glm" && !c.keyFile && (await this.accountsFor("glm")).length === 0) return { configured: false, ...(bin ? { command: bin } : {}) };
      return bin ? { configured: true, command: bin } : { configured: false };
    }
    return { configured: Boolean(c.keyFile) || (await this.accountsFor(def.id)).length > 0 };
  }

  async list(): Promise<RuntimeRegistry> {
    const providers: RuntimeProvider[] = [];
    for (const def of PROVIDERS) {
      const r = await this.resolve(def);
      let h = this.health.get(def.id);
      if (!h && r.configured && def.kind === "cli") {
        await this.check(def.id); // cheap: --version
        h = this.health.get(def.id);
      }
      const conf = this.conf(def.id);
      const models = conf.models ? [DEFAULT, ...conf.models.map((m) => ({ id: m, label: m }))] : (h?.liveModels ?? def.models);
      providers.push({
        id: def.id,
        kind: def.kind,
        label: def.label,
        vendor: def.vendor,
        auth: def.kind === "cli" && def.id !== "glm" ? "native-login" : "api-key-ref",
        configured: r.configured,
        ...(r.command ? { command: r.command } : {}),
        ...(h?.version ? { version: h.version } : {}),
        roles: def.roles,
        health: h ? { state: h.state, ...(h.checkedAt ? { checkedAt: h.checkedAt } : {}), ...(h.detail ? { detail: h.detail } : {}) } : { state: "unknown", detail: r.configured ? "not checked yet" : "not configured on this server" },
        models: models.slice(0, 64),
        accounts: (await this.accountsFor(def.id)).slice(0, 64).map((a) => ({ id: a.id, label: a.label, state: a.status.state })),
      });
    }
    return { providers, assignments: await this.assignments() };
  }

  /** Health check. CLI: `<command> --version`. API: list models with the referenced key. */
  async check(id: ProviderId): Promise<RuntimeHealth> {
    const def = PROVIDERS.find((p) => p.id === id);
    if (!def) throw new HttpError(404, "not_found", "unknown provider");
    const r = await this.resolve(def);
    const at = nowTimestamp();
    const set = (h: RuntimeHealth & { version?: string; liveModels?: Array<{ id: string; label: string }> }) => {
      this.health.set(id, h);
      return { state: h.state, ...(h.checkedAt ? { checkedAt: h.checkedAt } : {}), ...(h.detail ? { detail: h.detail } : {}) };
    };
    if (!r.configured) return set({ state: "unknown", checkedAt: at, detail: def.kind === "cli" && !r.command ? `${def.command} not found on PATH` : "no key file configured (AICOMMANDER_RUNTIMES_FILE)" });
    const conf = this.conf(id);
    if (def.kind === "cli") {
      const v = await run(r.command!, ["--version"], this.opts.timeoutMs ?? 10_000);
      if (!v.ok) return set({ state: "failing", checkedAt: at, detail: `${path.basename(r.command!)} --version failed` });
      if (id === "glm" && conf.keyFile) {
        try {
          await readSecretFile(conf.keyFile, "GLM key");
        } catch (e) {
          return set({ state: "failing", checkedAt: at, detail: (e as Error).message, version: v.out });
        }
      }
      return set({ state: "ok", checkedAt: at, version: v.out, detail: "the CLI starts (version check only). Sign-in and credits are not tested here; see Accounts & Keys" });
    }
    let key: string;
    try {
      const acc = conf.keyFile ? null : (await this.accountsFor(id))[0];
      key = acc ? await this.accounts!.secretOf(acc.id) : await readSecretFile(conf.keyFile!, `${def.label} key`);
    } catch (e) {
      return set({ state: "failing", checkedAt: at, detail: (e as Error).message });
    }
    const probe = await probeApi(def, key, conf.baseUrl, this.opts);
    return set({ ...probe, checkedAt: at });
  }

  async assignments(): Promise<Record<string, RuntimeAssignment>> {
    return (await this.store.files.readJson(ASSIGNMENTS_PATH, Assignments)) ?? {};
  }

  /** Read on every call (no cache): a switch applies to the next request. */
  async assignmentFor(role: string): Promise<RuntimeAssignment | null> {
    return (await this.assignments())[role] ?? null;
  }

  async assign(role: string, input: SetAssignmentRequest): Promise<RuntimeAssignment> {
    if (!RuntimeRole.safeParse(role).success) throw new HttpError(400, "invalid_input", "invalid role");
    const def = PROVIDERS.find((p) => p.id === input.providerId)!;
    const cls = roleClassOf(role);
    if (!def.roles.includes(cls)) throw new HttpError(409, "conflict", `${def.label} cannot fill the ${cls} role`);
    if (!(await this.resolve(def)).configured) throw new HttpError(409, "conflict", `${def.label} is not configured on this server`);
    if (input.accountId && !(await this.accountsFor(def.id)).some((a) => a.id === input.accountId)) throw new HttpError(409, "conflict", `that account cannot run ${def.label}`);
    const model = input.model === "default" ? null : input.model;
    return this.store.files.mutex.run("settings:runtimes", async () => {
      const all = await this.assignments();
      const a: RuntimeAssignment = { providerId: input.providerId, model, ...(input.accountId ? { accountId: input.accountId } : {}), updatedAt: nowTimestamp() };
      all[role] = a;
      await this.store.files.writeJson(ASSIGNMENTS_PATH, Assignments, all);
      return a;
    });
  }

  /**
   * Env additions for running a role's runtime as its assigned account (relay, workers):
   * CLAUDE_CONFIG_DIR / CODEX_HOME for a CLI profile, or the key for an API account. {} = machine default.
   */
  async envFor(role: string): Promise<Record<string, string>> {
    const a = await this.assignmentFor(role);
    if (!a?.accountId || !this.accounts) return {};
    return this.accounts.envFor(a.providerId, a.accountId);
  }

  async unassign(role: string): Promise<void> {
    await this.store.files.mutex.run("settings:runtimes", async () => {
      const all = await this.assignments();
      if (!(role in all)) return;
      delete all[role];
      await this.store.files.writeJson(ASSIGNMENTS_PATH, Assignments, all);
    });
  }
}
