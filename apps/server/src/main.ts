import { CommanderStore, isStoreError } from "@aicommander/filestore";
import { buildApp } from "./app";
import { ServicePrincipals } from "./auth/principals";
import { loadConfig } from "./config";

async function main(): Promise<void> {
  const config = loadConfig();
  // Opening the store takes the exclusive writer lock and runs recovery; it refuses unsafe filesystems.
  const store = await CommanderStore.open(config.dataRoot);
  const r = store.report;
  const principals = config.servicePrincipalsFile ? await ServicePrincipals.load(config.servicePrincipalsFile) : ServicePrincipals.empty();
  const { app } = await buildApp({ config, store, principals });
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
