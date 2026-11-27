import { isIP } from "node:net";
import { nowTimestamp, ServerId } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { BridgeClient, type BridgeEndpoint, type InfraMonitor, type MonitoredServer, parseBridgeAddress } from "@aicommander/monitoring";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app";
import type { SecretVault } from "../accounts/vault";
import { HttpError } from "../http/errors";

/*
 * Monitored servers managed from the UI (settings/monitored-servers.json),
 * next to the ones from AICOMMANDER_INFRA_CONFIG, which stay read-only here.
 *
 * What makes adding one safe:
 * - Each server runs its own read-only host bridge (packages/hostbridge);
 *   Commander only ever sends GETs to it. Nothing here can start, stop or
 *   change anything on a server.
 * - The bridge token is verified against the bridge before anything is saved,
 *   then kept only in the encrypted vault (id `monitor-<serverId>`), never
 *   returned and never logged.
 * - Addresses: a unix socket path, or a literal loopback / private / VPN
 *   (CGNAT, e.g. Tailscale) IP and port. Hostnames are refused, so a DNS
 *   answer can never redirect the token; public IPs are refused because the
 *   bridge speaks plain HTTP. Reach a remote server over WireGuard, Tailscale
 *   or an SSH tunnel.
 * - Owner only, and every change is in the security log.
 */

const FILE = ["settings", "monitored-servers.json"];
const Stored = z.strictObject({ id: ServerId, displayName: z.string().min(1).max(100), bridge: z.string().max(300), createdAt: z.string() });
const StoredFile = z.strictObject({ schemaVersion: z.literal(1), servers: z.array(Stored).max(64) });
type Stored = z.infer<typeof Stored>;

export const AddServerRequest = z.strictObject({
  id: ServerId,
  displayName: z.string().trim().min(1).max(100),
  bridge: z.string().trim().max(300),
  token: z.string().trim().min(32).max(512),
});

export interface ManagedServerView {
  id: string;
  displayName: string;
  bridge: string;
  /** "config": from AICOMMANDER_INFRA_CONFIG (read-only here); "ui": added on this page. */
  managedBy: "config" | "ui";
}

const vaultId = (id: string) => `monitor-${id}`;

function ipv4Private(ip: string): boolean {
  const [a = 0, b = 0] = ip.split(".").map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Validates a bridge address for a server added from the UI. Returns the parsed endpoint. */
export function safeBridgeAddress(raw: string): BridgeEndpoint {
  if (raw.startsWith("unix:")) {
    const p = raw.slice(5);
    if (!p.startsWith("/") || p.includes("\0") || p.split("/").includes("..") || p.length > 200) throw new HttpError(400, "invalid_input", "socket path must be absolute, without ..");
    if (/(^|\/)docker\.sock$/.test(p)) throw new HttpError(400, "invalid_input", "point this at the host bridge's socket, never at Docker's own socket");
    return { socketPath: p };
  }
  const m = /^tcp:(\[[0-9a-fA-F:]+\]|[0-9.]+):(\d{1,5})$/.exec(raw);
  if (!m) throw new HttpError(400, "invalid_input", "address must be unix:/path/to/bridge.sock or tcp:<ip>:<port> (an IP address, not a hostname)");
  const host = m[1]!.replace(/^\[|\]$/g, "");
  const port = Number(m[2]);
  if (port < 1 || port > 65535) throw new HttpError(400, "invalid_input", "invalid port");
  const v = isIP(host);
  const ok = v === 4 ? ipv4Private(host) : v === 6 ? host === "::1" || /^f[cd][0-9a-f]{2}:/i.test(host) : false;
  if (!ok) throw new HttpError(400, "invalid_input", "only loopback, private or VPN addresses (10.x, 172.16-31.x, 192.168.x, 100.64-127.x, fc00::/7): the bridge speaks plain HTTP, so reach remote servers over WireGuard, Tailscale or an SSH tunnel");
  return { host, port };
}

const describe = (e: BridgeEndpoint) => ("socketPath" in e ? `unix:${e.socketPath}` : `tcp:${e.host.includes(":") ? `[${e.host}]` : e.host}:${e.port}`);

export class ManagedServers {
  private stored: Stored[] = [];

  private constructor(
    private readonly store: CommanderStore,
    private readonly vault: SecretVault | null,
    private readonly monitor: InfraMonitor,
    private readonly fromConfig: MonitoredServer[],
    private readonly verify: (s: MonitoredServer) => Promise<void>,
  ) {}

  /** Loads the UI-managed servers into the monitor. A server whose token is missing is skipped and reported. */
  static async load(
    store: CommanderStore,
    vault: SecretVault | null,
    monitor: InfraMonitor,
    fromConfig: MonitoredServer[],
    opts: { verify?: (s: MonitoredServer) => Promise<void>; log?: (msg: string) => void } = {},
  ): Promise<ManagedServers> {
    const verify = opts.verify ?? (async (s: MonitoredServer) => void (await new BridgeClient({ endpoint: s.endpoint, token: s.token, timeoutMs: 8000 }).hello()));
    const m = new ManagedServers(store, vault, monitor, fromConfig, verify);
    m.stored = (await store.files.readJson(FILE, StoredFile))?.servers ?? [];
    for (const s of m.stored) {
      const token = vault ? await vault.get(vaultId(s.id)).catch(() => null) : null;
      if (!token || monitor.has(s.id)) {
        opts.log?.(`monitored server ${s.id} not loaded: ${token ? "id already used by the config file" : "no token in the secret store"}`);
        continue;
      }
      monitor.addServer({ id: s.id, displayName: s.displayName, endpoint: parseBridgeAddress(s.bridge), token }, { poll: false });
    }
    return m;
  }

  get canManage(): boolean {
    return this.vault !== null;
  }

  list(): ManagedServerView[] {
    return [
      ...this.fromConfig.map((s) => ({ id: s.id, displayName: s.displayName, bridge: describe(s.endpoint), managedBy: "config" as const })),
      ...this.stored.map((s) => ({ id: s.id, displayName: s.displayName, bridge: s.bridge, managedBy: "ui" as const })),
    ];
  }

  private async save(next: Stored[]): Promise<void> {
    await this.store.files.mutex.run("settings:monitored-servers", () => this.store.files.writeJson(FILE, StoredFile, { schemaVersion: 1, servers: next }));
    this.stored = next;
  }

  async add(input: z.infer<typeof AddServerRequest>): Promise<ManagedServerView> {
    if (!this.vault) throw new HttpError(409, "conflict", "adding servers needs the secret store (AICOMMANDER_SECRETS_DIR) for the bridge token");
    if (this.monitor.has(input.id) || this.list().some((s) => s.id === input.id)) throw new HttpError(409, "conflict", "a server with this id already exists");
    if (this.stored.length >= 64) throw new HttpError(409, "conflict", "at most 64 servers");
    const endpoint = safeBridgeAddress(input.bridge);
    const server: MonitoredServer = { id: input.id, displayName: input.displayName, endpoint, token: input.token };
    try {
      await this.verify(server);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new HttpError(400, "invalid_input", `the bridge did not accept this address and token: ${msg.slice(0, 200)}`);
    }
    await this.vault.put(vaultId(input.id), input.token);
    const s: Stored = { id: input.id, displayName: input.displayName, bridge: describe(endpoint), createdAt: nowTimestamp() };
    await this.save([...this.stored, s]);
    this.monitor.addServer(server);
    return { id: s.id, displayName: s.displayName, bridge: s.bridge, managedBy: "ui" };
  }

  async remove(id: string): Promise<void> {
    if (this.fromConfig.some((s) => s.id === id)) throw new HttpError(409, "conflict", "this server comes from the server's config file (AICOMMANDER_INFRA_CONFIG); remove it there");
    if (!this.stored.some((s) => s.id === id)) throw new HttpError(404, "not_found", "no such server");
    await this.save(this.stored.filter((s) => s.id !== id));
    this.monitor.removeServer(id);
    await this.vault?.delete(vaultId(id));
  }
}

/** Owner-only management routes. The read routes stay under /api/infra/*. */
export function registerMonitoringAdmin(app: FastifyInstance, ctx: AppContext, managed: ManagedServers): void {
  app.get("/api/monitoring/servers", async (req) => {
    ctx.requireScope(req, "admin");
    return { data: { canManage: managed.canManage, servers: managed.list() } };
  });

  app.post("/api/monitoring/servers", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    const body = AddServerRequest.safeParse(req.body);
    if (!body.success) throw new HttpError(400, "invalid_input", "id (lowercase letters, digits, -), displayName, bridge address and a token of at least 32 characters are required");
    const v = await managed.add(body.data);
    await ctx.security.record({ type: "monitoring.server_added", outcome: "succeeded", actor: p.actor, detail: `${v.id} at ${v.bridge}` });
    return reply.status(201).send({ data: v });
  });

  app.delete("/api/monitoring/servers/:id", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const id = ServerId.safeParse((req.params as { id?: string }).id);
    if (!id.success) throw new HttpError(400, "invalid_input", "invalid server id");
    await managed.remove(id.data);
    await ctx.security.record({ type: "monitoring.server_removed", outcome: "succeeded", actor: p.actor, detail: id.data });
    return { data: { canManage: managed.canManage, servers: managed.list() } };
  });
}
