import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  type Account,
  Account as AccountSchema,
  type AccountId,
  type AccountKind,
  type AccountStatus,
  type AccountsView,
  type AddOmniRouteKeyRequest,
  type CreateAccountRequest,
  isSecretKind,
  type LoginFlow,
  OmniRouteConnection,
  type OmniRouteProvidersView,
  nowTimestamp,
  type ProviderId,
  type UpdateAccountRequest,
} from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { z } from "zod";
import { HttpError } from "../http/errors";
import { cliCommand, OMNIROUTE_DEFAULT_MODEL, omniRouteKeyFile, omniRouteUrl, openRouterBaseUrl, probeApi, PROVIDERS, type RuntimesFile } from "../runtimes/registry";
import { readSecretFile } from "../secrets";
import type { SecretVault } from "./vault";

/*
 * Accounts (contracts/accounts.ts). Secret kinds are verified against the
 * service before they are stored, then kept only in the encrypted vault.
 * CLI kinds never hand a credential to Commander: sign-in runs the CLI's own
 * official login (`claude auth login`, `codex login --device-auth`) inside
 * the account's private profile directory, and Commander shows the user only
 * the official sign-in URL and device code it prints. Status is the CLI's own
 * answer (`claude auth status`, `codex login status`).
 */

const STORE_PATH = ["settings", "accounts.json"];
const Stored = z.array(AccountSchema);
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const PROXY_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"] as const;
const SIGN_IN_HOSTS = new Set(["claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com", "auth.openai.com", "chatgpt.com"]);

/** Which provider each account kind serves. */
export const ACCOUNT_KIND_FOR: Record<ProviderId, AccountKind> = {
  "claude-code": "claude-cli",
  codex: "codex-cli",
  glm: "zai-api-key",
  "anthropic-api": "anthropic-api-key",
  "openai-api": "openai-api-key",
  "zai-api": "zai-api-key",
  openrouter: "openrouter-api-key",
  omniroute: "omniroute-key",
};
const API_PROVIDER_FOR: Partial<Record<AccountKind, ProviderId>> = { "anthropic-api-key": "anthropic-api", "openai-api-key": "openai-api", "zai-api-key": "zai-api", "openrouter-api-key": "openrouter", "omniroute-key": "omniroute" };

type SystemId = "system-claude" | "system-codex" | "system-omniroute";
const SYSTEM: Record<SystemId, { kind: AccountKind; label: string }> = {
  "system-claude": { kind: "claude-cli", label: "This machine's Claude sign-in" },
  "system-codex": { kind: "codex-cli", label: "This machine's Codex / ChatGPT sign-in" },
  "system-omniroute": { kind: "omniroute-key", label: "OmniRoute on this server (free models)" },
};

/** Claude Code model settings for OmniRoute: every alias (and background calls) goes to the free route. */
const OMNIROUTE_MODEL_ENV = ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"] as const;

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, "");

/** Only official sign-in URLs and a device code ever leave the CLI's output. */
export function parseLoginOutput(text: string): { url?: string; userCode?: string; acceptsCode: boolean } {
  const clean = stripAnsi(text);
  let url: string | undefined;
  for (const m of clean.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    try {
      const u = new URL(m[0].replace(/[).,;\]]+$/, ""));
      if (SIGN_IN_HOSTS.has(u.hostname) && u.username === "" && u.password === "") {
        url = u.toString().slice(0, 2000);
        break;
      }
    } catch {
      /* not a URL */
    }
  }
  const code = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/.exec(clean)?.[1];
  return { ...(url ? { url } : {}), ...(code ? { userCode: code } : {}), acceptsCode: /paste (the )?code/i.test(clean) };
}

/** The CLI's own reason when a sign-in fails, without URLs or codes (shown to the owner). */
export function loginFailureReason(text: string): string | undefined {
  const lines = stripAnsi(text).split(/\r?\n|> /).map((l) => l.trim()).filter(Boolean);
  const hit = [...lines].reverse().find((l) => /couldn'?t log in|error|failed|denied|expired|invalid|not accepted/i.test(l));
  if (!hit) return undefined;
  const clean = hit.replace(/https?:\/\/\S+/g, "").replace(/\b[A-Za-z0-9_-]{24,}\b/g, "…").replace(/^(error|couldn'?t log in)\s*:\s*/i, "").trim();
  return clean ? clean.slice(0, 240) : undefined;
}

interface Running {
  proc: ChildProcess;
  flow: LoginFlow;
  out: string;
  timer: NodeJS.Timeout;
}

export class AccountsService {
  private readonly logins = new Map<string, Running>();

  constructor(
    private readonly store: CommanderStore,
    private readonly vault: SecretVault | null,
    private readonly runtimesFile: RuntimesFile,
    private readonly opts: { fetch?: typeof fetch; githubApiUrl: string; timeoutMs?: number; onChange?: (what: "accounts" | "github") => void },
  ) {}

  get storeConfigured(): boolean {
    return this.vault !== null;
  }

  private requireVault(): SecretVault {
    if (!this.vault) throw new HttpError(409, "conflict", "the secret store is not configured on this server (AICOMMANDER_SECRETS_DIR)");
    return this.vault;
  }

  private async stored(): Promise<Account[]> {
    return (await this.store.files.readJson(STORE_PATH, Stored)) ?? [];
  }

  private async write(fn: (all: Account[]) => Account[] | Promise<Account[]>): Promise<void> {
    await this.store.files.mutex.run("settings:accounts", async () => {
      const next = await fn(await this.stored());
      await this.store.files.writeJson(STORE_PATH, Stored, next);
    });
  }

  private systemAccount(id: SystemId, saved: Account | undefined): Account {
    const s = SYSTEM[id];
    const fresh: Account = { id, kind: s.kind, label: s.label, profile: "system", hasSecret: id === "system-omniroute", status: { state: "unknown", detail: "not checked yet" }, createdAt: nowTimestamp(new Date(0)), updatedAt: nowTimestamp(new Date(0)) };
    return saved ? { ...saved, kind: s.kind, label: s.label, hasSecret: fresh.hasSecret } : fresh;
  }

  /** The OmniRoute key file, when deploy/account installed OmniRoute here. */
  private omniKeyFile(): string | null {
    const f = omniRouteKeyFile();
    return f && existsSync(f) ? f : null;
  }

  async list(): Promise<AccountsView> {
    const all = await this.stored();
    const byId = new Map(all.map((a) => [a.id, a]));
    const omni = this.omniKeyFile() ? [this.systemAccount("system-omniroute", byId.get("system-omniroute"))] : [];
    const accounts = [this.systemAccount("system-claude", byId.get("system-claude")), this.systemAccount("system-codex", byId.get("system-codex")), ...omni, ...all.filter((a) => !(a.id in SYSTEM))];
    return { storeConfigured: this.storeConfigured, accounts };
  }

  async get(id: AccountId): Promise<Account> {
    const a = (await this.list()).accounts.find((x) => x.id === id);
    if (!a) throw new HttpError(404, "not_found", "account not found");
    return a;
  }

  async ofKind(kind: AccountKind): Promise<Account[]> {
    return (await this.list()).accounts.filter((a) => a.kind === kind);
  }

  /** Verifies a secret with the service it belongs to. Throws 400 when the service refuses it. */
  private async verifySecret(kind: AccountKind, secret: string): Promise<AccountStatus> {
    const at = nowTimestamp();
    if (kind === "github-token") {
      let res: Response;
      try {
        res = await (this.opts.fetch ?? fetch)(`${this.opts.githubApiUrl.replace(/\/$/, "")}/user`, {
          headers: { authorization: `Bearer ${secret}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aicommander" },
          redirect: "error",
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
        });
      } catch (e) {
        return { state: "failing", checkedAt: at, detail: `GitHub could not be reached (${(e as Error).name})` };
      }
      if (res.status === 401) throw new HttpError(400, "invalid_input", "GitHub rejected this token (401)");
      if (!res.ok) return { state: "failing", checkedAt: at, detail: `GitHub answered HTTP ${res.status}` };
      const body = (await res.json().catch(() => null)) as { login?: unknown } | null;
      const scopes = res.headers.get("x-oauth-scopes");
      const login = typeof body?.login === "string" ? body.login.slice(0, 100) : undefined;
      return { state: "ok", checkedAt: at, ...(login ? { identity: login } : {}), detail: scopes ? `classic token, scopes: ${scopes.slice(0, 300) || "none"}` : "fine-grained token (scopes are set on GitHub)" };
    }
    const providerId = API_PROVIDER_FOR[kind];
    const def = PROVIDERS.find((p) => p.id === providerId)!;
    const r = await probeApi(def, secret, def.id === "omniroute" ? omniRouteUrl(this.runtimesFile) : this.runtimesFile.providers[def.id]?.baseUrl, this.opts);
    if (r.state === "failing" && /HTTP 40[13]/.test(r.detail ?? "")) throw new HttpError(400, "invalid_input", `${def.label} rejected this key (${r.detail})`);
    return { state: r.state, checkedAt: at, ...(r.detail ? { detail: r.detail } : {}) };
  }

  async create(input: CreateAccountRequest): Promise<Account> {
    const vault = this.requireVault();
    const id = `acc_${randomBytes(8).toString("hex")}` as AccountId;
    const at = nowTimestamp();
    let status: AccountStatus = { state: "unknown", detail: "not signed in yet" };
    if ("secret" in input) {
      status = await this.verifySecret(input.kind, input.secret);
      await vault.put(id, input.secret);
    } else {
      await vault.profileDir(id);
      status = { state: "signed-out", detail: "sign in to use this account" };
    }
    let created!: Account;
    let activated = false;
    await this.write((all) => {
      const active = input.kind === "github-token" && !all.some((a) => a.kind === "github-token" && a.active);
      activated = active;
      created = { id, kind: input.kind, label: input.label, ...("secret" in input ? {} : { profile: "isolated" as const }), hasSecret: "secret" in input, ...(input.kind === "github-token" ? { active } : {}), status, createdAt: at, updatedAt: at };
      return [...all, created];
    });
    this.opts.onChange?.("accounts");
    if (activated) this.opts.onChange?.("github");
    return created;
  }

  async update(id: AccountId, input: UpdateAccountRequest): Promise<Account> {
    const cur = await this.get(id);
    if (id in SYSTEM && (input.secret || input.label)) throw new HttpError(409, "conflict", "this machine's own sign-in cannot be edited here");
    if (input.secret && !isSecretKind(cur.kind)) throw new HttpError(400, "invalid_input", "this account has no secret; sign in instead");
    if (input.active && cur.kind !== "github-token") throw new HttpError(400, "invalid_input", "only a GitHub token can be made active");
    let status = cur.status;
    if (input.secret) {
      status = await this.verifySecret(cur.kind, input.secret);
      await this.requireVault().put(id, input.secret);
    }
    let updated!: Account;
    await this.write((all) =>
      all.map((a) => {
        if (a.id === id) {
          updated = { ...a, ...(input.label ? { label: input.label } : {}), ...(input.secret ? { hasSecret: true } : {}), ...(input.active ? { active: true } : {}), status, updatedAt: nowTimestamp() };
          return updated;
        }
        return input.active && a.kind === "github-token" ? { ...a, active: false } : a;
      }),
    );
    this.opts.onChange?.("accounts");
    if (cur.kind === "github-token" && (input.active || input.secret)) this.opts.onChange?.("github");
    return updated;
  }

  async remove(id: AccountId): Promise<void> {
    if (id in SYSTEM) throw new HttpError(409, "conflict", "this machine's own sign-in cannot be removed here");
    const cur = await this.get(id);
    this.cancelLogin(id);
    const vault = this.requireVault();
    await this.write((all) => {
      const rest = all.filter((a) => a.id !== id);
      // Removing the active GitHub token promotes the next one, so GitHub views keep working when possible.
      if (cur.kind === "github-token" && cur.active) {
        const next = rest.find((a) => a.kind === "github-token");
        if (next) next.active = true;
      }
      return rest;
    });
    await vault.delete(id);
    await vault.removeProfile(id);
    this.opts.onChange?.("accounts");
    if (cur.kind === "github-token") this.opts.onChange?.("github");
  }

  /** Server code only: the stored secret of an account. Never routed to a client. */
  async secretOf(id: AccountId): Promise<string> {
    if (id === "system-omniroute") {
      const f = this.omniKeyFile();
      if (!f) throw new HttpError(409, "conflict", "OmniRoute is not installed on this server");
      return readSecretFile(f, "OmniRoute key").catch((e: Error) => {
        throw new HttpError(409, "conflict", e.message);
      });
    }
    const v = await this.requireVault().get(id);
    if (!v) throw new HttpError(409, "conflict", "no secret stored for this account");
    return v;
  }

  /** A stored GitHub token account by id (project GitHub bindings), or null. */
  async githubAccount(id: string): Promise<Account | null> {
    if (!this.vault) return null;
    return (await this.stored()).find((x) => x.kind === "github-token" && x.id === id) ?? null;
  }

  async activeGitHub(): Promise<{ id: AccountId; updatedAt: string } | null> {
    if (!this.vault) return null;
    const a = (await this.stored()).find((x) => x.kind === "github-token" && x.active);
    return a ? { id: a.id, updatedAt: a.updatedAt } : null;
  }

  private command(kind: "claude-cli" | "codex-cli"): Promise<string | null> {
    return cliCommand(kind === "claude-cli" ? "claude-code" : "codex", this.runtimesFile);
  }

  /** Environment for running a CLI as this account: its private profile, nothing inherited that could carry a credential. */
  private async cliEnv(a: Account): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LANG: "C.UTF-8", NO_COLOR: "1", BROWSER: "/bin/false" };
    // A server that reaches the internet through a proxy needs these for the sign-in too.
    for (const k of PROXY_ENV) if (process.env[k]) env[k] = process.env[k];
    if (a.profile === "isolated") {
      const dir = await this.requireVault().profileDir(a.id);
      if (a.kind === "claude-cli") env.CLAUDE_CONFIG_DIR = dir;
      else env.CODEX_HOME = dir;
    }
    return env;
  }

  /**
   * Env additions a runtime needs to run as this account (for the relay and workers):
   * a profile directory for CLI accounts, or the key for API accounts.
   */
  async envFor(providerId: ProviderId, accountId: AccountId): Promise<Record<string, string>> {
    const a = await this.get(accountId);
    if (a.kind !== ACCOUNT_KIND_FOR[providerId]) throw new HttpError(409, "conflict", "this account does not belong to that runtime");
    if (a.kind === "claude-cli" || a.kind === "codex-cli") {
      const env = await this.cliEnv(a);
      return Object.fromEntries(Object.entries(env).filter(([k, v]) => (k === "CLAUDE_CONFIG_DIR" || k === "CODEX_HOME") && v)) as Record<string, string>;
    }
    const key = await this.secretOf(a.id);
    if (a.kind === "omniroute-key") {
      // Claude Code against OmniRoute's Anthropic-compatible endpoint; every model alias maps to the free route.
      return { ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_BASE_URL: omniRouteUrl(this.runtimesFile), ...Object.fromEntries(OMNIROUTE_MODEL_ENV.map((k) => [k, OMNIROUTE_DEFAULT_MODEL])) };
    }
    if (providerId === "glm") return { ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" };
    // Claude Code against OpenRouter's Anthropic-compatible endpoint (its documented setup).
    if (a.kind === "openrouter-api-key") return { ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_BASE_URL: openRouterBaseUrl(this.runtimesFile) };
    if (a.kind === "anthropic-api-key") return { ANTHROPIC_API_KEY: key };
    if (a.kind === "openai-api-key") return { OPENAI_API_KEY: key };
    return { ZAI_API_KEY: key };
  }

  private setStatus(id: AccountId, status: AccountStatus): Promise<void> {
    return this.write(async (all) => {
      if (id in SYSTEM && !all.some((a) => a.id === id)) all.push(this.systemAccount(id as SystemId, undefined));
      return all.map((a) => (a.id === id ? { ...a, status } : a));
    });
  }

  /** Re-checks an account: the CLI's own status for sign-ins, the service for keys. */
  async check(id: AccountId): Promise<Account> {
    const a = await this.get(id);
    const at = nowTimestamp();
    let status: AccountStatus;
    if (a.kind === "claude-cli" || a.kind === "codex-cli") {
      const cmd = await this.command(a.kind);
      if (!cmd) status = { state: "unknown", checkedAt: at, detail: `${a.kind === "claude-cli" ? "claude" : "codex"} is not installed on this server` };
      else {
        const env = await this.cliEnv(a);
        const args = a.kind === "claude-cli" ? ["auth", "status", "--json"] : ["login", "status"];
        const r = await new Promise<{ code: number; out: string }>((resolve) =>
          execFile(cmd, args, { env, timeout: this.opts.timeoutMs ?? 15_000, maxBuffer: 64 * 1024 }, (err, stdout, stderr) =>
            resolve({ code: err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0, out: `${stdout}\n${stderr}` }),
          ),
        );
        if (a.kind === "claude-cli") {
          type AuthStatus = { loggedIn?: unknown; authMethod?: unknown };
          let j: AuthStatus | null;
          try {
            j = JSON.parse(r.out.slice(r.out.indexOf("{"), r.out.lastIndexOf("}") + 1)) as AuthStatus;
          } catch {
            j = null;
          }
          if (j && typeof j.loggedIn === "boolean") {
            status = j.loggedIn
              ? { state: "ok", checkedAt: at, identity: `signed in (${typeof j.authMethod === "string" ? j.authMethod.slice(0, 40) : "unknown method"})`, detail: "answer from claude auth status" }
              : { state: "signed-out", checkedAt: at, detail: "not signed in" };
          } else status = { state: "failing", checkedAt: at, detail: "claude auth status gave no readable answer" };
        } else {
          const first = stripAnsi(r.out).split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 120);
          status = r.code === 0 ? { state: "ok", checkedAt: at, ...(first ? { identity: first } : {}), detail: "answer from codex login status" } : { state: "signed-out", checkedAt: at, detail: "not signed in" };
        }
      }
    } else {
      try {
        status = await this.verifySecret(a.kind, await this.secretOf(a.id));
      } catch (e) {
        status = { state: "failing", checkedAt: at, detail: e instanceof HttpError ? e.message : "check failed" };
      }
    }
    await this.setStatus(id, status);
    this.opts.onChange?.("accounts");
    return { ...a, status };
  }

  // ---- OmniRoute free provider keys -----------------------------------------
  // Commander signs in to OmniRoute's management API on loopback with the dashboard password
  // from etc/omniroute.env (same server user, mode 600), so the owner adds free keys here
  // instead of opening OmniRoute's dashboard. Keys go to OmniRoute once; none come back.

  private omniEnvFile(): string | null {
    const f = process.env.OMNIROUTE_ENV_FILE;
    return f && path.isAbsolute(f) && existsSync(f) ? f : null;
  }

  private async omniAdmin(): Promise<(p: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; body: unknown }>> {
    const envFile = this.omniEnvFile();
    if (!envFile) throw new HttpError(409, "conflict", "OmniRoute is not installed on this server (deploy/account/update.sh installs it)");
    const text = await readSecretFile(envFile, "OmniRoute settings", 64 * 1024).catch((e: Error) => {
      throw new HttpError(409, "conflict", e.message);
    });
    const password = /^\s*INITIAL_PASSWORD=['"]?([^'"\n]+)['"]?\s*$/m.exec(text)?.[1];
    if (!password) throw new HttpError(409, "conflict", "no INITIAL_PASSWORD in OmniRoute's settings file");
    const base = omniRouteUrl(this.runtimesFile);
    const f = this.opts.fetch ?? fetch;
    let cookie = "";
    const call = async (p: string, init: { method?: string; body?: unknown } = {}) => {
      let res: Response;
      try {
        res = await f(`${base}${p}`, {
          method: init.method ?? "GET",
          headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
          redirect: "error",
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
        });
      } catch (e) {
        throw new HttpError(502, "unavailable", `OmniRoute does not answer on ${base} (${(e as Error).name})`);
      }
      const set = res.headers.get("set-cookie") ?? "";
      const auth = /(?:^|,\s*)(auth_token=[^;,]+)/.exec(set)?.[1];
      if (auth) cookie = auth;
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const login = await call("/api/auth/login", { method: "POST", body: { password } });
    if (login.status !== 200 || !cookie) throw new HttpError(409, "conflict", `could not sign in to OmniRoute (HTTP ${login.status}); if its dashboard password changed, put it in INITIAL_PASSWORD in ${envFile}`);
    return call;
  }

  private static omniConnection(c: unknown): OmniRouteConnection | null {
    const r = c as { id?: unknown; provider?: unknown; name?: unknown; isActive?: unknown; testStatus?: unknown; lastError?: unknown };
    const parsed = OmniRouteConnection.safeParse({
      id: r?.id,
      provider: typeof r?.provider === "string" ? r.provider.slice(0, 80) : "",
      name: typeof r?.name === "string" ? r.name.slice(0, 120) : "",
      active: r?.isActive === true,
      test: typeof r?.testStatus === "string" ? r.testStatus.slice(0, 40) : "unknown",
      ...(typeof r?.lastError === "string" && r.lastError ? { detail: r.lastError.replace(/\b[A-Za-z0-9_-]{24,}\b/g, "…").slice(0, 300) } : {}),
    });
    return parsed.success ? parsed.data : null;
  }

  async omniProviders(): Promise<OmniRouteProvidersView> {
    if (!this.omniEnvFile()) return { installed: false, connections: [] };
    const call = await this.omniAdmin();
    const r = await call("/api/providers");
    if (r.status !== 200) throw new HttpError(502, "unavailable", `OmniRoute answered HTTP ${r.status}`);
    const list = ((r.body as { connections?: unknown[] } | null)?.connections ?? []).slice(0, 200);
    return { installed: true, connections: list.map((c) => AccountsService.omniConnection(c)).filter((c): c is OmniRouteConnection => c !== null) };
  }

  /** Adds a free provider key to OmniRoute and tests it there. */
  async omniAddKey(input: AddOmniRouteKeyRequest): Promise<OmniRouteConnection> {
    const call = await this.omniAdmin();
    const c = await call("/api/providers", { method: "POST", body: { provider: input.provider, apiKey: input.apiKey, name: `${input.provider} (free, from Commander)` } });
    const created = AccountsService.omniConnection((c.body as { connection?: unknown } | null)?.connection);
    if (c.status >= 300 || !created) {
      const msg = (c.body as { error?: unknown } | null)?.error;
      throw new HttpError(400, "invalid_input", `OmniRoute refused the key (HTTP ${c.status}${typeof msg === "string" ? `: ${msg.slice(0, 200)}` : ""})`);
    }
    await call(`/api/providers/${encodeURIComponent(created.id)}/test`, { method: "POST" });
    const after = (await this.omniProviders()).connections.find((x) => x.id === created.id) ?? created;
    // A key OmniRoute cannot use is not kept, so the list only shows keys that work.
    if (after.test === "error") {
      await call(`/api/providers/${encodeURIComponent(created.id)}`, { method: "DELETE" });
      throw new HttpError(400, "invalid_input", `${input.provider} did not accept this key${after.detail ? ` (${after.detail})` : ""}; nothing was saved`);
    }
    return after;
  }

  async omniRemove(id: string): Promise<void> {
    if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) throw new HttpError(404, "not_found", "connection not found");
    const call = await this.omniAdmin();
    const r = await call(`/api/providers/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (r.status === 404) throw new HttpError(404, "not_found", "connection not found");
    if (r.status >= 300) throw new HttpError(502, "unavailable", `OmniRoute answered HTTP ${r.status}`);
  }

  // ---- official CLI sign-in -------------------------------------------------

  loginState(id: AccountId): LoginFlow | null {
    return this.logins.get(id)?.flow ?? null;
  }

  async startLogin(id: AccountId): Promise<LoginFlow> {
    const a = await this.get(id);
    if (a.kind !== "claude-cli" && a.kind !== "codex-cli") throw new HttpError(400, "invalid_input", "only Claude and Codex accounts sign in here");
    const running = this.logins.get(id);
    if (running && (running.flow.state === "starting" || running.flow.state === "waiting")) return running.flow;
    const cmd = await this.command(a.kind);
    if (!cmd) throw new HttpError(409, "conflict", `${a.kind === "claude-cli" ? "claude" : "codex"} is not installed on this server`);
    const env = await this.cliEnv(a);
    const args = a.kind === "claude-cli" ? ["auth", "login", "--claudeai"] : ["login", "--device-auth"];
    const proc = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    const flow: LoginFlow = { accountId: id, state: "starting", acceptsCode: false, startedAt: nowTimestamp() };
    const r: Running = { proc, flow, out: "", timer: setTimeout(() => this.finish(id, "failed", "sign-in timed out after 15 minutes"), LOGIN_TIMEOUT_MS) };
    r.timer.unref();
    this.logins.set(id, r);
    const onData = (b: Buffer) => {
      if (r.out.length < 64 * 1024) r.out += b.toString("utf8");
      const p = parseLoginOutput(r.out);
      Object.assign(r.flow, { ...(p.url ? { url: p.url } : {}), ...(p.userCode ? { userCode: p.userCode } : {}), acceptsCode: p.acceptsCode || r.flow.acceptsCode });
      if (r.flow.state === "starting" && (p.url || p.userCode)) r.flow.state = "waiting";
      this.opts.onChange?.("accounts");
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("error", () => this.finish(id, "failed", "could not start the sign-in command"));
    proc.on("exit", (code) => {
      if (r.flow.state === "cancelled") return;
      if (code === 0) {
        this.finish(id, "succeeded", "signed in");
        void this.check(id).catch(() => {});
      } else this.finish(id, "failed", loginFailureReason(r.out) ?? `sign-in ended (exit ${code ?? "signal"})`);
    });
    return flow;
  }

  /** Passes the code shown after signing in to the waiting CLI, as if typed. Never stored or logged. */
  submitCode(id: AccountId, code: string): LoginFlow {
    const r = this.logins.get(id);
    if (!r || (r.flow.state !== "waiting" && r.flow.state !== "starting")) throw new HttpError(409, "conflict", "no sign-in is waiting for a code");
    if (!r.proc.stdin?.writable) throw new HttpError(409, "conflict", "the sign-in is not accepting input");
    r.proc.stdin.write(`${code}\n`);
    return r.flow;
  }

  cancelLogin(id: AccountId): LoginFlow | null {
    const r = this.logins.get(id);
    if (!r) return null;
    if (r.flow.state === "starting" || r.flow.state === "waiting") this.finish(id, "cancelled", "cancelled");
    return r.flow;
  }

  private finish(id: AccountId, state: LoginFlow["state"], detail: string): void {
    const r = this.logins.get(id);
    if (!r || (r.flow.state !== "starting" && r.flow.state !== "waiting")) return;
    clearTimeout(r.timer);
    r.flow.state = state;
    r.flow.detail = detail;
    if (r.proc.exitCode === null) r.proc.kill("SIGTERM");
    this.opts.onChange?.("accounts");
  }

  async logout(id: AccountId): Promise<Account> {
    const a = await this.get(id);
    if (a.kind !== "claude-cli" && a.kind !== "codex-cli") throw new HttpError(400, "invalid_input", "only Claude and Codex accounts sign out here");
    if (a.profile === "system") throw new HttpError(409, "conflict", "sign this machine out in its own terminal; Commander does not change it");
    const cmd = await this.command(a.kind);
    if (cmd) {
      const env = await this.cliEnv(a);
      await new Promise<void>((resolve) => execFile(cmd, a.kind === "claude-cli" ? ["auth", "logout"] : ["logout"], { env, timeout: 15_000 }, () => resolve()));
    }
    return this.check(id);
  }

  /** Stops running sign-ins (server shutdown). */
  close(): void {
    for (const id of this.logins.keys()) this.finish(id as AccountId, "cancelled", "server stopped");
  }
}
