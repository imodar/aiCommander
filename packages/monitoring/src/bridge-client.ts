import http from "node:http";
import { z } from "zod";
import {
  BridgeCapabilities,
  ContainerDetail,
  ContainerId,
  ContainerLogs,
  ContainerSummary,
  DockerEngineInfo,
  HostMetrics,
} from "@aicommander/contracts";

/**
 * Backend-side client for the host bridge. Holds the bridge token, never the
 * Docker socket. Every response is schema-validated; anything unexpected is an
 * error, not data.
 */

export type BridgeErrorCode = "unavailable" | "unauthorized" | "not_found" | "disabled" | "unsupported" | "invalid_input" | "internal";

export class BridgeError extends Error {
  constructor(
    readonly code: BridgeErrorCode,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export type BridgeEndpoint = { socketPath: string } | { host: string; port: number };

export type BridgeClientOptions = {
  endpoint: BridgeEndpoint;
  token: string;
  timeoutMs?: number;
};

export const BridgeHello = BridgeCapabilities.extend({
  hostname: z.string().max(253).nullable(),
  kernel: z.string().max(200).nullable(),
  os: z.string().max(200).nullable(),
  bridgeVersion: z.string().max(32),
});
export type BridgeHello = z.infer<typeof BridgeHello>;

const Envelope = z.union([
  z.strictObject({ ok: z.literal(true), data: z.unknown() }),
  z.strictObject({ ok: z.literal(false), error: z.strictObject({ code: z.string().max(64), message: z.string().max(2000) }) }),
]);

const KNOWN: readonly BridgeErrorCode[] = ["unauthorized", "not_found", "disabled", "unsupported", "invalid_input", "unavailable"];
const MAX_BYTES = 16 * 1024 * 1024;

export class BridgeClient {
  private readonly timeoutMs: number;
  constructor(private readonly opts: BridgeClientOptions) {
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  private request(p: string, timeoutMs: number): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const ep = this.opts.endpoint;
      const base = "socketPath" in ep ? { socketPath: ep.socketPath } : { host: ep.host, port: ep.port };
      const req = http.request(
        { ...base, path: p, method: "GET", headers: { authorization: `Bearer ${this.opts.token}`, host: "bridge" }, timeout: timeoutMs },
        (res) => {
          const chunks: Buffer[] = [];
          let n = 0;
          res.on("data", (c: Buffer) => {
            n += c.length;
            if (n > MAX_BYTES) req.destroy(new BridgeError("internal", "bridge response too large", false));
            else chunks.push(c);
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new BridgeError("unavailable", "bridge request timed out", true)));
      req.on("error", (e) =>
        reject(e instanceof BridgeError ? e : new BridgeError("unavailable", `bridge unreachable (${(e as NodeJS.ErrnoException).code ?? "error"})`, true)),
      );
      req.end();
    });
  }

  private async call<T extends z.ZodType>(p: string, schema: T, timeoutMs = this.timeoutMs): Promise<z.infer<T>> {
    const { status, body } = await this.request(p, timeoutMs);
    let parsed: z.infer<typeof Envelope>;
    try {
      parsed = Envelope.parse(JSON.parse(body));
    } catch {
      throw new BridgeError("internal", `bridge returned an invalid response (HTTP ${status})`, false);
    }
    if (!parsed.ok) {
      const code = KNOWN.includes(parsed.error.code as BridgeErrorCode) ? (parsed.error.code as BridgeErrorCode) : "internal";
      throw new BridgeError(code, parsed.error.message, code === "unavailable" || status === 429);
    }
    const data = schema.safeParse(parsed.data);
    if (!data.success) throw new BridgeError("internal", "bridge data failed schema validation", false);
    return data.data;
  }

  hello() {
    return this.call("/v1/capabilities", BridgeHello);
  }
  hostMetrics() {
    return this.call("/v1/host/metrics", HostMetrics);
  }
  dockerInfo() {
    return this.call("/v1/docker/info", DockerEngineInfo);
  }
  containers() {
    return this.call("/v1/docker/containers", z.array(ContainerSummary).max(1000));
  }
  container(id: string) {
    return this.call(`/v1/docker/containers/${ContainerId.parse(id)}`, ContainerDetail, 20_000);
  }
  logs(id: string, tail: number) {
    const n = Math.max(1, Math.min(1000, Math.trunc(tail)));
    return this.call(`/v1/docker/containers/${ContainerId.parse(id)}/logs?tail=${n}`, ContainerLogs, 20_000);
  }
}
