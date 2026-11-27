import { CommanderStore, isStoreError } from "@aicommander/filestore";
import { InfraMonitor, loadInfraConfig } from "@aicommander/monitoring";
import { type RoleAssignment, type RuntimeLookup, SwitchingAdvisor, SwitchingOrchestrator } from "@aicommander/relay";
import { buildApp } from "./app";
import { loadRuntimesFile } from "./runtimes/registry";
import { SecretVault } from "./accounts/vault";
import { registerStatic } from "./http/static";
import { registerInfra } from "./integrations/infra";
import { ManagedServers, registerMonitoringAdmin } from "./monitoring/servers";
import { mountMcp, readSigningKey } from "./integrations/mcp";
import { ServicePrincipals } from "./auth/principals";
import { loadConfig } from "./config";
import { EndpointService } from "./ops/endpoints";
import { applyPendingRestore, defaultBackupRoot, RecoveryService } from "./ops/recovery";
import { registerOps } from "./ops/routes";

async function main(): Promise<void> {
  const config = loadConfig();
  const backup = config.backup ?? { root: defaultBackupRoot(config.dataRoot), keep: 14, intervalHours: 24 };
  // A restore staged from Backup & Recovery is applied here, before the store opens, under the writer lock.
  const applied = await applyPendingRestore(config.dataRoot, backup.root, { allowUntrustedFilesystem: false });
  if (applied) console.error(`restored backup ${applied.backupId}; previous data kept at ${applied.previousDataKeptAt}`);
  // Opening the store takes the exclusive writer lock and runs recovery; it refuses unsafe filesystems.
  // AICOMMANDER_BREAK_LOCK_TOKEN breaks exactly the lock that carries that token (docs/STORAGE.md):
  // the operator sets it for one start after making sure the old writer is gone.
  const breakLockToken = process.env.AICOMMANDER_BREAK_LOCK_TOKEN || undefined;
  const store = await CommanderStore.open(config.dataRoot, breakLockToken ? { breakLockToken } : {});
  try {
    await start(config, store, backup, applied);
  } catch (e) {
    // A failed start must not leave the writer lock held: the next start would see it as foreign.
    await store.close().catch(() => {});
    throw e;
  }
}

async function start(
  config: ReturnType<typeof loadConfig>,
  store: CommanderStore,
  backup: { root: string; keep: number; intervalHours: number },
  applied: Awaited<ReturnType<typeof applyPendingRestore>>,
): Promise<void> {
  const r = store.report;
  const principals = config.servicePrincipalsFile ? await ServicePrincipals.load(config.servicePrincipalsFile) : ServicePrincipals.empty();
  const runtimesFile = config.runtimesFile ? await loadRuntimesFile(config.runtimesFile) : undefined;
  // Agent Studio choices come from the runtime registry (ctx.runtimes) once it exists; until then the env defaults apply.
  const registry: { current?: RuntimeLookup | undefined; mcp?: { configFor(role: string): Promise<{ mcpServers: Record<string, unknown> }> } | undefined } = {};
  const runtimeLookup: RuntimeLookup = {
    assignmentFor: async (role) => (await registry.current?.assignmentFor(role)) ?? null,
    // The chosen account's profile dir or key; secrets stay in memory and are never logged.
    envFor: async (role) => (await registry.current?.envFor?.(role)) ?? {},
    // The advisor is deliberately tool-less (Claude) or isolated from MCP (Codex): only the orchestrator gets servers.
    mcpConfigFor: async (role) => (role === "advisor" ? { mcpServers: {} } : ((await registry.mcp?.configFor(role)) ?? { mcpServers: {} })),
  };
  const advisorRuntimes = runtimesFromEnv(process.env, runtimeLookup);
  const vault = config.secretsDir ? await SecretVault.open(config.secretsDir, config.dataRoot) : null;
  const orchestratorDefaults = { workdir: process.env.CLAUDE_ORCHESTRATOR_WORKDIR || undefined, claudePath: process.env.CLAUDE_PATH || undefined };
  const { app, ctx } = await buildApp({ config, store, principals, advisorRuntimes, runtimeLookup, vault, orchestratorDefaults, ...(runtimesFile ? { runtimesFile } : {}) });
  registry.current = (ctx as { runtimes?: RuntimeLookup }).runtimes;
  registry.mcp = ctx.mcpServers;
  if (advisorRuntimes) {
    app.log.info({ advisor: advisorRuntimes.advisor.status(), orchestrator: advisorRuntimes.orchestrator.status() }, "advisor relay enabled; the orchestrator is a Claude Code session Commander starts, unless a project names an existing session to continue");
  }
  if (applied) await ctx.security.record({ type: "restore.applied", outcome: "succeeded", detail: `${applied.backupId}; previous data at ${applied.previousDataKeptAt}` });

  // Servers come from the config file (read-only) and from the Servers page (owner-managed, tokens in the vault).
  const configServers = config.infraConfigFile ? await loadInfraConfig(config.infraConfigFile) : [];
  const monitor = new InfraMonitor({ servers: configServers });
  const managedServers = await ManagedServers.load(store, vault, monitor, configServers, { log: (m) => app.log.warn(m) });
  ctx.infra = monitor;
  registerInfra(app, ctx, monitor);
  registerMonitoringAdmin(app, ctx, managedServers);
  const recovery = new RecoveryService(store, { dataRoot: config.dataRoot, backupRoot: backup.root, keep: backup.keep, intervalHours: backup.intervalHours, allowUntrustedFilesystem: false });
  const endpoints = await EndpointService.load(store);
  registerOps(app, ctx, { recovery, endpoints, infra: monitor });
  if (config.mcp) {
    await mountMcp(ctx, store, {
      publicBaseUrl: config.mcp.publicBaseUrl,
      signingKey: await readSigningKey(config.mcp.signingKeyFile),
      trustProxyHops: typeof config.trustProxy === "number" ? config.trustProxy : 0,
      log: app.log,
    });
  }
  if (config.webDist) await registerStatic(app, config.webDist);
  monitor.start();
  endpoints.start((config.endpointProbeSeconds ?? 60) * 1000);
  const system = { kind: "service" as const, id: "scheduler", displayName: "Backup schedule" };
  recovery.startSchedule(system, (res) => {
    if (res.ok) {
      app.log.info({ backup: res.backup.id }, "scheduled backup created");
      void ctx.security.record({ type: "backup.created", outcome: "succeeded", actor: system, detail: `${res.backup.id}: ${res.backup.files} file(s)` }).catch(() => {});
    } else {
      app.log.error({ err: res.error }, "scheduled backup failed");
      void ctx.security.record({ type: "backup.created", outcome: "failed", actor: system, detail: String(res.error instanceof Error ? res.error.message : res.error).slice(0, 300) }).catch(() => {});
    }
  });
  app.log.info({ web: Boolean(config.webDist), monitoredServers: managedServers.list().length, mcp: Boolean(config.mcp), secretStore: Boolean(vault) }, "integrations");
  app.log.info(
    {
      filesystem: r.filesystem,
      logsTruncated: r.logsTruncated.length,
      projectionsRebuilt: r.projectionsRebuilt.length,
      incompleteCreates: r.incompleteCreates.length,
      tempFilesRemoved: r.tempFilesRemoved.length,
    },
    "store opened",
  );

  if (config.trustProxy === false && config.secureCookies) {
    app.log.warn("AICOMMANDER_TRUST_PROXY is false: behind a reverse proxy every client shares one address for sign-in limits; set it to the proxy hop count");
  }

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, "shutting down");
    // Event streams end in preClose; the timer is only a last resort.
    const t = setTimeout(() => process.exit(1), 10_000);
    t.unref();
    monitor.stop();
    endpoints.stop();
    recovery.stopSchedule();
    let code = 0;
    try {
      await app.close();
    } catch (e) {
      app.log.error({ err: e }, "server close failed");
      code = 1;
    } finally {
      // Release the writer lock even if the HTTP side failed to close cleanly.
      await store.close();
    }
    process.exit(code);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));

  await app.listen({ host: config.host, port: config.port });
}

main().catch((e: unknown) => {
  if (isStoreError(e, "LOCKED")) {
    // No retry loop: a live, foreign or unknown lock needs the operator (see docs/STORAGE.md, breakLockToken).
    const d = (e as { details?: { state?: unknown; holder?: { pid?: unknown; hostname?: unknown; startedAt?: unknown; token?: unknown } | null } }).details;
    const state = typeof d?.state === "string" ? ` (lock state: ${d.state})` : "";
    const h = d?.holder;
    const holder = h ? ` Holder: pid ${String(h.pid)} on ${String(h.hostname)}, started ${String(h.startedAt)}, lock token ${String(h.token)}.` : "";
    console.error(
      `data root is locked by another writer${state}.${holder} Stop that process. If it is certainly gone, start once with AICOMMANDER_BREAK_LOCK_TOKEN set to that lock token (docs/STORAGE.md).`,
    );
  } else {
    console.error(e instanceof Error ? e.message : e);
  }
  process.exit(1);
});

/**
 * Default runtimes, used until the owner picks others in Agent Studio:
 * AICOMMANDER_ADVISOR: claude (the owner's signed-in Claude Code CLI, no tools), codex (the owner's signed-in Codex CLI),
 * openai (API key), or unset/off (relay disabled).
 * AICOMMANDER_ORCHESTRATOR: cli (default, the owner's signed-in Claude Code CLI) or sdk (API key).
 * Adapter settings come from their own variables (docs/RELAY.md).
 */
function runtimesFromEnv(env: NodeJS.ProcessEnv, lookup: RuntimeLookup): { advisor: SwitchingAdvisor; orchestrator: SwitchingOrchestrator } | undefined {
  const a = env.AICOMMANDER_ADVISOR ?? "off";
  if (a === "off" || a === "") return undefined;
  const advisorDefault: Record<string, RoleAssignment> = { claude: { providerId: "claude-code", model: null }, codex: { providerId: "codex", model: null }, openai: { providerId: "openai-api", model: null } };
  if (!advisorDefault[a]) throw new Error(`AICOMMANDER_ADVISOR must be claude, codex, openai or off, not ${a}`);
  const o = env.AICOMMANDER_ORCHESTRATOR ?? "cli";
  if (o !== "cli" && o !== "sdk") throw new Error(`AICOMMANDER_ORCHESTRATOR must be cli or sdk, not ${o}`);
  return {
    advisor: new SwitchingAdvisor(lookup, advisorDefault[a]!),
    orchestrator: new SwitchingOrchestrator(lookup, { providerId: o === "cli" ? "claude-code" : "anthropic-api", model: null }),
  };
}
