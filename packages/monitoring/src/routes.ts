import { ContainerId, ServerId } from "@aicommander/contracts";
import { BridgeError } from "./bridge-client";
import type { InfraMonitor } from "./monitor";

/**
 * Framework-agnostic read-only routes under `/api/infra`. The backend mounts
 * this behind its owner authentication; this module does no auth itself and
 * must never be exposed without it.
 *
 *   GET /api/infra/servers                                        Observed<ServerSummary[]>
 *   GET /api/infra/servers/:serverId/metrics                      Observed<HostMetrics>
 *   GET /api/infra/servers/:serverId/docker                       Observed<DockerEngineInfo>
 *   GET /api/infra/containers?serverId=                           Observed<ContainerSummary[]>
 *   GET /api/infra/stacks?serverId=                               Observed<ComposeStack[]>
 *   GET /api/infra/servers/:serverId/containers/:containerId      Observed<ContainerDetail>
 *   GET /api/infra/servers/:serverId/containers/:containerId/logs?tail=  Observed<ContainerLogs>
 *
 * `serverId` may be omitted on /containers and /stacks when exactly one
 * server is configured.
 */

export type InfraResponse = { status: number; body: unknown };

const err = (status: number, code: string, message: string): InfraResponse => ({
  status,
  body: { error: { code, message, retryable: false } },
});

export async function handleInfraRequest(monitor: InfraMonitor, method: string, url: URL): Promise<InfraResponse | null> {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "api" || parts[1] !== "infra") return null;
  if (method !== "GET") return err(405, "method_not_allowed", "infrastructure monitoring is read-only");
  const rest = parts.slice(2);

  const server = (raw: string | null | undefined): string | InfraResponse => {
    if (raw == null) {
      const all = monitor.listServers().data ?? [];
      if (all.length === 1) return all[0]!.id;
      return err(400, "invalid_input", "serverId is required");
    }
    const id = ServerId.safeParse(raw);
    if (!id.success) return err(400, "invalid_input", "invalid serverId");
    if (!monitor.has(id.data)) return err(404, "not_found", "unknown server");
    return id.data;
  };
  const ok = (body: unknown): InfraResponse => ({ status: 200, body });

  try {
    if (rest.length === 1 && rest[0] === "servers") return ok(monitor.listServers());
    if (rest.length === 1 && (rest[0] === "containers" || rest[0] === "stacks")) {
      const s = server(url.searchParams.get("serverId"));
      if (typeof s !== "string") return s;
      return ok(rest[0] === "containers" ? monitor.containers(s) : monitor.stacks(s));
    }
    if (rest[0] === "servers" && rest.length >= 3) {
      const s = server(rest[1]);
      if (typeof s !== "string") return s;
      if (rest.length === 3 && rest[2] === "metrics") return ok(monitor.hostMetrics(s));
      if (rest.length === 3 && rest[2] === "docker") return ok(monitor.dockerInfo(s));
      if (rest[2] === "containers" && (rest.length === 4 || rest.length === 5)) {
        const c = ContainerId.safeParse(rest[3]);
        if (!c.success) return err(400, "invalid_input", "containerId must be the full 64-hex id");
        if (rest.length === 4) return ok(await monitor.containerDetail(s, c.data));
        if (rest[4] === "logs") {
          const t = url.searchParams.get("tail") ?? "200";
          if (!/^\d{1,4}$/.test(t) || Number(t) < 1 || Number(t) > 1000) return err(400, "invalid_input", "tail must be 1..1000");
          return ok(await monitor.containerLogs(s, c.data, Number(t)));
        }
      }
    }
    return err(404, "not_found", "no such route");
  } catch (e) {
    if (e instanceof BridgeError && e.code === "not_found") return err(404, "not_found", "not found");
    return err(500, "internal", "monitoring error");
  }
}
