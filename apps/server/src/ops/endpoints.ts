import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { TLSSocket } from "node:tls";
import {
  type ActorRef,
  ActorRef as ActorRefSchema,
  CreateEndpointRequest,
  type DependencyGraph,
  type DependencyNode,
  DependencyRef,
  EndpointKind,
  type EndpointView,
  type Observed,
  nowTimestamp,
  type ProbeResult,
  ProjectId,
} from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { z } from "zod";

/*
 * Endpoint registry and health poller.
 *
 * The owner registers each URL by hand (discovery never claims anything).
 * Probes are plain GETs with no cookies or credentials, no redirects
 * followed, a hard timeout, and the body discarded unread. Results live in
 * memory: after a restart an endpoint is Unknown until its first probe.
 */

const FILE = ["system", "endpoints.json"];
const HISTORY = 120;
const TIMEOUT_MS = 8000;
const SLOW_MS = 3000;
const TLS_WARN_DAYS = 14;

const StoredEndpoint = z.strictObject({
  id: z.string().regex(/^end_[0-9a-f]{24}$/),
  projectId: ProjectId,
  name: z.string().min(1).max(120),
  url: z.string().max(2048),
  kind: EndpointKind,
  environment: z.string().max(60).nullable(),
  expectStatus: z.tuple([z.int(), z.int()]),
  dependsOn: z.array(DependencyRef).max(32),
  probe: z.boolean(),
  createdAt: z.string(),
  createdBy: ActorRefSchema,
});
type StoredEndpoint = z.infer<typeof StoredEndpoint>;
const RegistryFile = z.strictObject({ schemaVersion: z.literal(1), endpoints: z.array(StoredEndpoint).max(2000) });

export class EndpointInputError extends Error {}

/** http(s) only, no credentials in the URL. Returns the normalized URL. */
export function validateEndpointUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new EndpointInputError("not a valid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new EndpointInputError("only http and https URLs can be probed");
  if (u.username || u.password) throw new EndpointInputError("URLs with credentials are not accepted; use a URL that needs no secret");
  if (!u.hostname) throw new EndpointInputError("URL has no host");
  u.hash = "";
  return u.toString();
}

/** Display form: query values and fragments are masked. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    for (const k of [...u.searchParams.keys()]) u.searchParams.set(k, "***");
    u.hash = "";
    return u.toString().replace(/%2A%2A%2A/g, "***");
  } catch {
    return "(invalid URL)";
  }
}

function classify(e: NodeJS.ErrnoException): string {
  const c = e.code ?? "";
  if (c === "ENOTFOUND" || c === "EAI_AGAIN") return "dns";
  if (c === "ECONNREFUSED") return "refused";
  if (c === "ETIMEDOUT" || c === "TIMEOUT") return "timeout";
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(c) || /certificate/i.test(e.message)) return "tls";
  return "connect";
}

export function probeUrl(url: string, expect: [number, number], now: () => number = Date.now): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const started = performance.now();
    const at = nowTimestamp(new Date(now()));
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    let settled = false;
    const done = (r: Omit<ProbeResult, "at">) => {
      if (settled) return;
      settled = true;
      resolve({ at, ...r });
    };
    const req = lib.request(
      u,
      { method: "GET", headers: { "user-agent": "aiCommander-probe/0.1", accept: "*/*" }, timeout: TIMEOUT_MS, agent: false },
      (res) => {
        const latencyMs = Math.round(performance.now() - started);
        let tls: ProbeResult["tls"] = null;
        if (u.protocol === "https:") {
          const cert = (res.socket as TLSSocket).getPeerCertificate?.();
          if (cert && cert.valid_to) {
            const validTo = new Date(cert.valid_to);
            const daysLeft = Number.isNaN(validTo.getTime()) ? null : Math.floor((validTo.getTime() - now()) / 86_400_000);
            const issuer = cert.issuer ? (Array.isArray(cert.issuer.O) ? cert.issuer.O[0] : cert.issuer.O ?? cert.issuer.CN ?? null) : null;
            tls = { validTo: Number.isNaN(validTo.getTime()) ? null : validTo.toISOString(), daysLeft, issuer: typeof issuer === "string" ? issuer.slice(0, 120) : null };
          }
        }
        res.destroy();
        const code = res.statusCode ?? 0;
        const ok = code >= expect[0] && code <= expect[1];
        const slow = latencyMs > SLOW_MS;
        const tlsSoon = tls?.daysLeft !== null && tls?.daysLeft !== undefined && tls.daysLeft < TLS_WARN_DAYS;
        done({
          status: !ok ? "down" : slow || tlsSoon ? "degraded" : "up",
          httpStatus: code,
          latencyMs,
          failure: ok ? null : "http",
          detail: !ok ? `HTTP ${code}, expected ${expect[0]}-${expect[1]}` : slow ? `slow response (${latencyMs} ms)` : tlsSoon ? `certificate expires in ${tls!.daysLeft} days` : null,
          tls,
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(Object.assign(new Error("timed out"), { code: "TIMEOUT" }));
    });
    req.on("error", (e: NodeJS.ErrnoException) => {
      done({ status: "down", httpStatus: null, latencyMs: null, failure: classify(e), detail: (e.code && !e.message.includes(e.code) ? `${e.code}: ` : "") + e.message.slice(0, 200), tls: null });
    });
    req.end();
  });
}

/** Minimal view of the infrastructure monitor this module needs. */
export interface InfraView {
  listServers(): Observed<Array<{ id: string; displayName: string; reachable: boolean; lastSeenAt: string | null }>>;
  containers(serverId: string): Observed<Array<{ name: string; state: string; health: string; statusText: string }>>;
}

export class EndpointService {
  private endpoints: StoredEndpoint[] = [];
  private readonly results = new Map<string, ProbeResult[]>();
  private readonly downSince = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  private constructor(
    private readonly store: CommanderStore,
    private readonly now: () => number,
    private readonly probe: typeof probeUrl,
  ) {}

  static async load(store: CommanderStore, opts: { now?: () => number; probe?: typeof probeUrl } = {}): Promise<EndpointService> {
    const s = new EndpointService(store, opts.now ?? Date.now, opts.probe ?? probeUrl);
    const f = await store.files.readJson(FILE, RegistryFile);
    if (f) s.endpoints = f.endpoints;
    return s;
  }

  private async save(next: StoredEndpoint[]): Promise<void> {
    await this.store.files.mutex.run("endpoints", () => this.store.files.writeJson(FILE, RegistryFile, { schemaVersion: 1, endpoints: next }));
    this.endpoints = next;
  }

  private view(e: StoredEndpoint): EndpointView {
    const hist = this.results.get(e.id) ?? [];
    const up = hist.filter((h) => h.status !== "down").length;
    return {
      id: e.id,
      projectId: e.projectId,
      name: e.name,
      url: redactUrl(e.url),
      kind: e.kind,
      environment: e.environment,
      expectStatus: e.expectStatus,
      dependsOn: e.dependsOn,
      probe: e.probe,
      createdAt: e.createdAt,
      createdBy: e.createdBy,
      last: hist[hist.length - 1] ?? null,
      uptime: hist.length ? { probes: hist.length, up, ratio: up / hist.length } : null,
      history: hist.slice(-60).map((h) => ({ at: h.at, status: h.status, latencyMs: h.latencyMs })),
    };
  }

  list(projectId: string): EndpointView[] {
    return this.endpoints.filter((e) => e.projectId === projectId).map((e) => this.view(e));
  }

  all(): EndpointView[] {
    return this.endpoints.map((e) => this.view(e));
  }

  get(projectId: string, id: string): StoredEndpoint | null {
    return this.endpoints.find((e) => e.id === id && e.projectId === projectId) ?? null;
  }

  async add(projectId: ProjectId, body: unknown, actor: ActorRef): Promise<EndpointView> {
    const input = CreateEndpointRequest.parse(body);
    const url = validateEndpointUrl(input.url);
    const expectStatus = input.expectStatus ?? [200, 399];
    if (expectStatus[0] > expectStatus[1]) throw new EndpointInputError("expected status range is reversed");
    if (this.endpoints.filter((e) => e.projectId === projectId).length >= 200) throw new EndpointInputError("a project can have at most 200 endpoints");
    for (const d of input.dependsOn) {
      if (d.kind === "endpoint" && !this.get(projectId, d.ref)) throw new EndpointInputError(`depends on unknown endpoint ${d.ref}`);
    }
    const e: StoredEndpoint = {
      id: `end_${randomBytes(12).toString("hex")}`,
      projectId,
      name: input.name,
      url,
      kind: input.kind,
      environment: input.environment ?? null,
      expectStatus,
      dependsOn: input.dependsOn,
      probe: input.probe,
      createdAt: nowTimestamp(new Date(this.now())),
      createdBy: actor,
    };
    await this.save([...this.endpoints, e]);
    if (e.probe) void this.probeOne(e);
    return this.view(e);
  }

  async remove(projectId: string, id: string): Promise<StoredEndpoint | null> {
    const e = this.get(projectId, id);
    if (!e) return null;
    // Drop dependency edges that pointed at it so the graph never references a missing node.
    const next = this.endpoints
      .filter((x) => x.id !== id)
      .map((x) => (x.dependsOn.some((d) => d.kind === "endpoint" && d.ref === id) ? { ...x, dependsOn: x.dependsOn.filter((d) => !(d.kind === "endpoint" && d.ref === id)) } : x));
    await this.save(next);
    this.results.delete(id);
    this.downSince.delete(id);
    return e;
  }

  async probeOne(e: StoredEndpoint): Promise<ProbeResult> {
    const r = await this.probe(e.url, e.expectStatus, this.now);
    if (!this.endpoints.some((x) => x.id === e.id)) return r; // removed meanwhile
    const hist = this.results.get(e.id) ?? [];
    hist.push(r);
    if (hist.length > HISTORY) hist.splice(0, hist.length - HISTORY);
    this.results.set(e.id, hist);
    if (r.status === "down") {
      if (!this.downSince.has(e.id)) this.downSince.set(e.id, r.at);
    } else this.downSince.delete(e.id);
    return r;
  }

  async probeById(projectId: string, id: string): Promise<EndpointView | null> {
    const e = this.get(projectId, id);
    if (!e) return null;
    await this.probeOne(e);
    return this.view(e);
  }

  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const queue = this.endpoints.filter((e) => e.probe);
      const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
        for (let e = queue.shift(); e; e = queue.shift()) await this.probeOne(e).catch(() => {});
      });
      await Promise.all(workers);
    } finally {
      this.polling = false;
    }
  }

  start(intervalMs: number): void {
    if (this.timer || intervalMs <= 0) return;
    void this.pollOnce();
    this.timer = setInterval(() => void this.pollOnce(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  down(): Array<{ projectId: string; name: string; since: string; failure: string | null }> {
    const out: Array<{ projectId: string; name: string; since: string; failure: string | null }> = [];
    for (const e of this.endpoints) {
      const since = this.downSince.get(e.id);
      if (!since) continue;
      const last = this.results.get(e.id)?.at(-1);
      out.push({ projectId: e.projectId, name: e.name, since, failure: last?.detail ?? last?.failure ?? null });
    }
    return out;
  }

  /** Endpoints, their declared dependencies and the observed state of each, plus impact of every failing node. */
  graph(projectId: string, infra: InfraView | null): DependencyGraph {
    const eps = this.endpoints.filter((e) => e.projectId === projectId);
    const nodes = new Map<string, DependencyNode>();
    const edges: DependencyGraph["edges"] = [];
    const servers = infra?.listServers().data ?? null;
    const containerCache = new Map<string, Array<{ name: string; state: string; health: string; statusText: string }> | null>();
    const containersOf = (sid: string) => {
      if (!containerCache.has(sid)) containerCache.set(sid, infra?.containers(sid).data ?? null);
      return containerCache.get(sid)!;
    };
    for (const e of eps) {
      const last = this.results.get(e.id)?.at(-1);
      nodes.set(`endpoint:${e.id}`, { id: `endpoint:${e.id}`, kind: "endpoint", label: e.name, status: last ? last.status : "unknown", detail: last ? (last.detail ?? (last.httpStatus ? `HTTP ${last.httpStatus}, ${last.latencyMs} ms` : null)) : e.probe ? "not probed yet" : "probing disabled" });
    }
    const resolve = (d: z.infer<typeof DependencyRef>): DependencyNode => {
      const id = `${d.kind}:${d.ref}`;
      const existing = nodes.get(id);
      if (existing) return existing;
      let n: DependencyNode;
      if (d.kind === "endpoint") {
        n = { id, kind: "endpoint", label: d.ref, status: "unknown", detail: "endpoint not registered" };
      } else if (d.kind === "server") {
        const s = servers?.find((x) => x.id === d.ref);
        n = !infra
          ? { id, kind: "server", label: d.ref, status: "unknown", detail: "infrastructure monitoring is not enabled" }
          : !s
            ? { id, kind: "server", label: d.ref, status: "unknown", detail: "server not known to the host bridge" }
            : { id, kind: "server", label: s.displayName, status: s.reachable ? "up" : "down", detail: s.reachable ? null : "bridge unreachable" };
      } else if (d.kind === "container") {
        const [sid, ...rest] = d.ref.split("/");
        const name = rest.join("/");
        const list = sid && name ? containersOf(sid) : null;
        const c = list?.find((x) => x.name === name || x.name === `/${name}`);
        n = !infra
          ? { id, kind: "container", label: d.ref, status: "unknown", detail: "infrastructure monitoring is not enabled" }
          : !list
            ? { id, kind: "container", label: d.ref, status: "unknown", detail: "container list not available for that server" }
            : !c
              ? { id, kind: "container", label: d.ref, status: "down", detail: "no container with that name" }
              : {
                  id,
                  kind: "container",
                  label: d.ref,
                  status: c.state !== "running" ? "down" : c.health === "unhealthy" ? "degraded" : c.health === "starting" ? "degraded" : "up",
                  detail: c.statusText,
                };
      } else {
        n = { id, kind: "external", label: d.ref, status: "unknown", detail: "external dependency, not observed" };
      }
      nodes.set(id, n);
      return n;
    };
    for (const e of eps) for (const d of e.dependsOn) edges.push({ from: `endpoint:${e.id}`, to: resolve(d).id });

    // Impact: every endpoint that reaches a failing node through dependency edges.
    const dependents = new Map<string, string[]>();
    for (const ed of edges) dependents.set(ed.to, [...(dependents.get(ed.to) ?? []), ed.from]);
    const impact: DependencyGraph["impact"] = [];
    for (const n of nodes.values()) {
      if (n.status === "up" || n.status === "unknown") continue;
      const seen = new Set<string>();
      const stack = [...(dependents.get(n.id) ?? [])];
      while (stack.length) {
        const x = stack.pop()!;
        if (seen.has(x)) continue;
        seen.add(x);
        stack.push(...(dependents.get(x) ?? []));
      }
      impact.push({ node: n.id, affects: [...seen].filter((x) => x.startsWith("endpoint:")) });
    }
    return { nodes: [...nodes.values()], edges, impact };
  }
}
