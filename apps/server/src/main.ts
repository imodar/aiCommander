import { CommanderStore, isStoreError } from "@aicommander/filestore";
import { InfraMonitor, loadInfraConfig } from "@aicommander/monitoring";
import { buildApp } from "./app";
import { registerStatic } from "./http/static";
import { registerInfra } from "./integrations/infra";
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
  const store = await CommanderStore.open(config.dataRoot);
  const r = store.report;
  const principals = config.servicePrincipalsFile ? await ServicePrincipals.load(config.servicePrincipalsFile) : ServicePrincipals.empty();
  const { app, ctx } = await buildApp({ config, store, principals });
  if (applied) await ctx.security.record({ type: "restore.applied", outcome: "succeeded", detail: `${applied.backupId}; previous data at ${applied.previousDataKeptAt}` });

  const monitor = config.infraConfigFile ? new InfraMonitor({ servers: await loadInfraConfig(config.infraConfigFile) }) : null;
  registerInfra(app, ctx, monitor);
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
  monitor?.start();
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
  app.log.info({ web: Boolean(config.webDist), monitoring: Boolean(monitor), mcp: Boolean(config.mcp) }, "integrations");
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
    monitor?.stop();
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
    const state = (e as { details?: { state?: unknown } }).details?.state;
    console.error(`data root is locked by another writer${typeof state === "string" ? ` (lock state: ${state})` : ""}; stop that process or follow docs/STORAGE.md to break the lock`);
  } else {
    console.error(e instanceof Error ? e.message : e);
  }
  process.exit(1);
});
