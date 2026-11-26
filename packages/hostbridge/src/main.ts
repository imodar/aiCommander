import { readFile, stat } from "node:fs/promises";
import { ServerId } from "@aicommander/contracts";
import { HostBridge, type BridgeConfig } from "./server";

/**
 * Entry point. Configuration comes from environment variables only; the token
 * is read from a file so it never appears in `ps`, `docker inspect` env or logs.
 *
 *   BRIDGE_SERVER_ID      operator slug for this host, e.g. "main" (required)
 *   BRIDGE_LISTEN         unix:/run/aicommander-bridge/bridge.sock (default) or tcp:127.0.0.1:7801
 *   BRIDGE_TOKEN_FILE     file holding the shared bearer token, mode 0600/0400 (required)
 *   BRIDGE_PROC_ROOT      host /proc, default /proc (use /host/proc in a container)
 *   BRIDGE_HOST_ROOT      prefix for host filesystem paths, default "" (use /host in a container)
 *   BRIDGE_FILESYSTEMS    comma-separated host mount points, default "/"
 *   BRIDGE_DOCKER_SOCKET  default /var/run/docker.sock; "off" disables Docker
 *   BRIDGE_LOGS           "on" enables sanitized container logs (default off)
 *   BRIDGE_SOCKET_GID     numeric group allowed to connect to the unix socket
 */
export async function loadConfig(env: NodeJS.ProcessEnv): Promise<BridgeConfig> {
  const serverId = ServerId.parse(env.BRIDGE_SERVER_ID);
  const tokenFile = env.BRIDGE_TOKEN_FILE;
  if (!tokenFile) throw new Error("BRIDGE_TOKEN_FILE is required");
  const st = await stat(tokenFile).catch((e: NodeJS.ErrnoException) => {
    throw new Error(`cannot stat token file ${tokenFile}: ${e.code ?? e.message}`);
  });
  if ((st.mode & 0o027) !== 0) throw new Error(`token file ${tokenFile} must not be world-readable or group-writable (chmod 600 or 640)`);
  // With cap_drop: ALL even root has no CAP_DAC_OVERRIDE, so the file must be
  // owned by the bridge's uid or group-readable by one of its groups.
  const token = (
    await readFile(tokenFile, "utf8").catch((e: NodeJS.ErrnoException) => {
      throw new Error(
        `cannot read token file ${tokenFile} (${e.code ?? e.message}); with dropped capabilities it must be owned by uid ${process.getuid?.()} or readable by one of its groups. Recommended: chown 0:<backend gid>, chmod 640`,
      );
    })
  ).trim();
  const filesystems = (env.BRIDGE_FILESYSTEMS ?? "/")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const f of filesystems) if (!f.startsWith("/") || f.includes("..")) throw new Error(`invalid filesystem path: ${f}`);
  const dockerSocket = env.BRIDGE_DOCKER_SOCKET === "off" ? null : (env.BRIDGE_DOCKER_SOCKET ?? "/var/run/docker.sock");
  return {
    serverId,
    listen: env.BRIDGE_LISTEN ?? "unix:/run/aicommander-bridge/bridge.sock",
    token,
    procRoot: env.BRIDGE_PROC_ROOT ?? "/proc",
    hostRoot: env.BRIDGE_HOST_ROOT ?? "",
    filesystems,
    dockerSocket,
    logsEnabled: env.BRIDGE_LOGS === "on",
    ...(env.BRIDGE_SOCKET_GID ? { socketGid: parseGid(env.BRIDGE_SOCKET_GID) } : {}),
  };
}

function parseGid(v: string): number {
  if (!/^\d{1,10}$/.test(v)) throw new Error("BRIDGE_SOCKET_GID must be a number");
  return Number(v);
}

async function main() {
  const cfg = await loadConfig(process.env);
  const bridge = new HostBridge(cfg);
  const where = await bridge.listen();
  const caps = await bridge.capabilities();
  // No secrets in this line.
  console.log(
    JSON.stringify({ msg: "aicommander host bridge listening", where, serverId: cfg.serverId, hostMetrics: caps.hostMetrics, docker: caps.docker, logs: caps.containerLogs }),
  );
  const stop = () => void bridge.close().then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e: unknown) => {
    console.error(JSON.stringify({ msg: "bridge failed to start", error: e instanceof Error ? e.message : String(e) }));
    process.exit(1);
  });
}
