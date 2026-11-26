import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, constants } from "node:fs/promises";
import {
  type CreateMcpServerRequest,
  CreateMcpServerRequest as CreateSchema,
  McpServer as McpServerSchema,
  type McpServer,
  type McpServerId,
  type McpServersView,
  type McpServerStatus,
  nowTimestamp,
  type UpdateMcpServerRequest,
} from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { z } from "zod";
import type { SecretVault } from "../accounts/vault";
import { HttpError } from "../http/errors";
import { safeBaseUrl } from "../runtimes/registry";

/*
 * MCP servers for Commander's own agents. Definitions live in the data root
 * (settings/mcp-servers.json, names only); header and env values live in the
 * encrypted vault under the server's id. HTTP servers must be https (http
 * only on loopback). A stdio server can only run a command the owner listed
 * in AICOMMANDER_RUNTIMES_FILE `mcpCommands`, so a browser session alone can
 * never choose a new binary to execute. The test does an MCP `initialize`
 * and `tools/list`, nothing else.
 */

const STORE_PATH = ["settings", "mcp-servers.json"];
const Stored = z.array(McpServerSchema);
const Secrets = z.strictObject({ headers: z.record(z.string(), z.string()).default({}), env: z.record(z.string(), z.string()).default({}) });
type Secrets = z.infer<typeof Secrets>;
const MAX_RESPONSE = 1024 * 1024;
const PROTOCOL = "2025-06-18";

const initialize = (id: number) => ({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "aicommander", version: "0.1" } } });

interface Probe {
  serverName?: string;
  serverVersion?: string;
  tools?: string[];
}

function readInit(msg: unknown): Probe {
  const r = (msg as { result?: { serverInfo?: { name?: unknown; version?: unknown } } } | null)?.result;
  if (!r) throw new Error((msg as { error?: { message?: unknown } } | null)?.error?.message ? `server error: ${String((msg as { error: { message: unknown } }).error.message).slice(0, 200)}` : "no initialize result");
  return {
    ...(typeof r.serverInfo?.name === "string" ? { serverName: r.serverInfo.name.slice(0, 200) } : {}),
    ...(typeof r.serverInfo?.version === "string" ? { serverVersion: r.serverInfo.version.slice(0, 100) } : {}),
  };
}

function readTools(msg: unknown): string[] {
  const tools = (msg as { result?: { tools?: Array<{ name?: unknown }> } } | null)?.result?.tools ?? [];
  return tools.filter((t) => typeof t.name === "string").slice(0, 200).map((t) => (t.name as string).slice(0, 128));
}

/** JSON-RPC message with the given id from a JSON or SSE body. */
function pickMessage(text: string, contentType: string, id: number): unknown {
  const candidates = contentType.includes("text/event-stream")
    ? text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim())
    : [text];
  for (const c of candidates) {
    try {
      const m = JSON.parse(c) as { id?: unknown } | Array<{ id?: unknown }>;
      const found = Array.isArray(m) ? m.find((x) => x.id === id) : m.id === id ? m : null;
      if (found) return found;
    } catch {
      /* skip */
    }
  }
  throw new Error("no JSON-RPC answer in the response");
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > MAX_RESPONSE) {
      await reader.cancel();
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export class McpServersService {
  constructor(
    private readonly store: CommanderStore,
    private readonly vault: SecretVault | null,
    private readonly allowedCommands: string[],
    private readonly opts: { fetch?: typeof fetch; timeoutMs?: number; onChange?: () => void } = {},
  ) {}

  private requireVault(): SecretVault {
    if (!this.vault) throw new HttpError(409, "conflict", "the secret store is not configured on this server (AICOMMANDER_SECRETS_DIR)");
    return this.vault;
  }

  private async stored(): Promise<McpServer[]> {
    return (await this.store.files.readJson(STORE_PATH, Stored)) ?? [];
  }

  private async write(fn: (all: McpServer[]) => McpServer[]): Promise<void> {
    await this.store.files.mutex.run("settings:mcp-servers", async () => {
      await this.store.files.writeJson(STORE_PATH, Stored, fn(await this.stored()));
    });
  }

  async list(): Promise<McpServersView> {
    return { storeConfigured: this.vault !== null, allowedCommands: this.allowedCommands, servers: await this.stored() };
  }

  async get(id: McpServerId): Promise<McpServer> {
    const s = (await this.stored()).find((x) => x.id === id);
    if (!s) throw new HttpError(404, "not_found", "MCP server not found");
    return s;
  }

  private checkUrl(u: string): string {
    try {
      safeBaseUrl(u);
    } catch {
      throw new HttpError(400, "invalid_input", "url must be https (http only for localhost)");
    }
    const url = new URL(u);
    if (url.username || url.password) throw new HttpError(400, "invalid_input", "put credentials in a header, not in the url");
    return url.toString();
  }

  private async checkCommand(cmd: string): Promise<void> {
    if (!this.allowedCommands.includes(cmd)) throw new HttpError(400, "invalid_input", "this command is not in the server's allowed MCP commands (AICOMMANDER_RUNTIMES_FILE mcpCommands)");
    if (!(await access(cmd, constants.X_OK).then(() => true, () => false))) throw new HttpError(409, "conflict", "the allowed command is not executable on this server");
  }

  async create(raw: CreateMcpServerRequest): Promise<McpServer> {
    const input = CreateSchema.parse(raw);
    const vault = this.requireVault();
    const id = `mcp_${randomBytes(8).toString("hex")}` as McpServerId;
    const at = nowTimestamp();
    let s: McpServer;
    let secrets: Secrets;
    if (input.transport === "http") {
      s = { id, name: input.name, transport: "http", url: this.checkUrl(input.url), headerNames: Object.keys(input.headers), envNames: [], enabled: input.enabled, roles: input.roles, status: { state: "unknown", detail: "not tested yet" }, createdAt: at, updatedAt: at };
      secrets = { headers: input.headers, env: {} };
    } else {
      await this.checkCommand(input.command);
      s = { id, name: input.name, transport: "stdio", command: input.command, args: input.args, headerNames: [], envNames: Object.keys(input.env), enabled: input.enabled, roles: input.roles, status: { state: "unknown", detail: "not tested yet" }, createdAt: at, updatedAt: at };
      secrets = { headers: {}, env: input.env };
    }
    await vault.put(id, JSON.stringify(secrets));
    await this.write((all) => {
      if (all.length >= 64) throw new HttpError(409, "conflict", "at most 64 MCP servers");
      if (all.some((x) => x.name === s.name)) throw new HttpError(409, "conflict", "an MCP server with this name exists");
      return [...all, s];
    });
    this.opts.onChange?.();
    return s;
  }

  async update(id: McpServerId, input: UpdateMcpServerRequest): Promise<McpServer> {
    const cur = await this.get(id);
    if (input.headers && cur.transport !== "http") throw new HttpError(400, "invalid_input", "headers apply to http servers");
    if (input.env && cur.transport !== "stdio") throw new HttpError(400, "invalid_input", "env applies to stdio servers");
    if (input.headers || input.env) {
      const old = await this.secrets(id);
      await this.requireVault().put(id, JSON.stringify({ headers: input.headers ?? old.headers, env: input.env ?? old.env }));
    }
    let next!: McpServer;
    await this.write((all) => {
      if (input.name && all.some((x) => x.name === input.name && x.id !== id)) throw new HttpError(409, "conflict", "an MCP server with this name exists");
      return all.map((x) => {
        if (x.id !== id) return x;
        next = {
          ...x,
          ...(input.name ? { name: input.name } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.roles ? { roles: input.roles } : {}),
          ...(input.headers ? { headerNames: Object.keys(input.headers) } : {}),
          ...(input.env ? { envNames: Object.keys(input.env) } : {}),
          updatedAt: nowTimestamp(),
        };
        return next;
      });
    });
    this.opts.onChange?.();
    return next;
  }

  async remove(id: McpServerId): Promise<void> {
    await this.get(id);
    await this.write((all) => all.filter((x) => x.id !== id));
    await this.vault?.delete(id);
    this.opts.onChange?.();
  }

  private async secrets(id: McpServerId): Promise<Secrets> {
    const raw = await this.requireVault().get(id);
    return Secrets.parse(raw ? JSON.parse(raw) : {});
  }

  async test(id: McpServerId): Promise<McpServer> {
    const s = await this.get(id);
    const at = nowTimestamp();
    let status: McpServerStatus;
    try {
      const sec = await this.secrets(id);
      const p = s.transport === "http" ? await this.probeHttp(s.url!, sec.headers) : await this.probeStdio(s.command!, s.args ?? [], sec.env);
      status = { state: "ok", checkedAt: at, detail: `initialize answered${p.tools ? `, ${p.tools.length} tools` : ""}`, ...p };
    } catch (e) {
      status = { state: "failing", checkedAt: at, detail: e instanceof HttpError ? e.message : (e as Error).message.slice(0, 300) };
    }
    let next!: McpServer;
    await this.write((all) => all.map((x) => (x.id === id ? (next = { ...x, status }) : x)));
    this.opts.onChange?.();
    return next;
  }

  private async probeHttp(url: string, headers: Record<string, string>): Promise<Probe> {
    this.checkUrl(url);
    const f = this.opts.fetch ?? fetch;
    let session: string | null = null;
    const call = async (body: unknown, id: number | null) => {
      const res = await f(url, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": PROTOCOL, ...(session ? { "mcp-session-id": session } : {}) },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      }).catch((e: Error) => {
        throw new Error(`request failed (${e.name})`);
      });
      if (res.status === 401 || res.status === 403) throw new Error(`the server refused the credentials (HTTP ${res.status})`);
      if (!res.ok && res.status !== 202) throw new Error(`HTTP ${res.status}`);
      session = res.headers.get("mcp-session-id") ?? session;
      const text = await readCapped(res);
      return id === null ? null : pickMessage(text, res.headers.get("content-type") ?? "", id);
    };
    const init = readInit(await call(initialize(1), 1));
    await call({ jsonrpc: "2.0", method: "notifications/initialized" }, null);
    let tools: string[] | undefined;
    try {
      tools = readTools(await call({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, 2));
    } catch {
      tools = undefined;
    }
    return { ...init, ...(tools ? { tools } : {}) };
  }

  private probeStdio(command: string, args: string[], env: Record<string, string>): Promise<Probe> {
    return this.checkCommand(command).then(
      () =>
        new Promise<Probe>((resolve, reject) => {
          const proc = spawn(command, args, { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LANG: "C.UTF-8", ...env }, stdio: ["pipe", "pipe", "ignore"] });
          let buf = "";
          let init: Probe | null = null;
          const done = (err: Error | null, p?: Probe) => {
            clearTimeout(timer);
            proc.kill("SIGTERM");
            if (err) reject(err);
            else resolve(p!);
          };
          const timer = setTimeout(() => (init ? done(null, init) : done(new Error("no answer within the time limit"))), this.opts.timeoutMs ?? 10_000);
          proc.on("error", () => done(new Error("could not start the command")));
          proc.on("exit", (code) => !init && done(new Error(`the command exited (${code ?? "signal"}) before answering`)));
          proc.stdout.on("data", (b: Buffer) => {
            buf += b.toString("utf8");
            if (buf.length > MAX_RESPONSE) return done(new Error("response too large"));
            let nl: number;
            while ((nl = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              let msg: { id?: unknown } | null = null;
              try {
                msg = JSON.parse(line) as { id?: unknown };
              } catch {
                continue;
              }
              try {
                if (msg.id === 1 && !init) {
                  init = readInit(msg);
                  proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
                  proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
                } else if (msg.id === 2 && init) done(null, { ...init, tools: readTools(msg) });
              } catch (e) {
                done(e as Error);
              }
            }
          });
          proc.stdin.on("error", () => {});
          proc.stdin.write(`${JSON.stringify(initialize(1))}\n`);
        }),
    );
  }

  /**
   * Server code only (relay, workers): the MCP config a role should run with,
   * in the `mcpServers` shape Claude Code and Codex read, secrets resolved.
   */
  async configFor(role: string): Promise<{ mcpServers: Record<string, unknown> }> {
    const out: Record<string, unknown> = {};
    for (const s of await this.stored()) {
      if (!s.enabled || !s.roles.includes(role)) continue;
      const sec = await this.secrets(s.id);
      out[s.name] = s.transport === "http" ? { type: "http", url: s.url, headers: sec.headers } : { command: s.command, args: s.args ?? [], env: sec.env };
    }
    return { mcpServers: out };
  }
}
