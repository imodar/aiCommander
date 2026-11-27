import {
  AuditQuery,
  BackupId,
  type Observed,
  nowTimestamp,
  type PrincipalInfo,
  ProjectId,
  type ProjectId as ProjectIdT,
  type RecoveryStatus,
  RestoreRequest,
  WritePauseRequest,
} from "@aicommander/contracts";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app";
import { canAccessProject } from "../auth/principals";
import { HttpError } from "../http/errors";
import { EndpointInputError, type EndpointService, type InfraView } from "./endpoints";
import { readProjectEvents } from "./events";
import { hostActivity, projectAnalytics, projectLive } from "./insights";
import type { RecoveryService } from "./recovery";
import { computeAlerts, queryAudit, readinessAlerts } from "./security";

/*
 * Operations API: Security & Audit, Backup & Recovery, Endpoints,
 * Analytics and Live Ops. Platform-wide views are owner-only (admin scope);
 * project views follow the usual project access rules. Details: docs/OPERATIONS.md.
 *
 *   GET    /api/audit                                   owner   Observed<AuditPage>
 *   GET    /api/security/alerts                         owner   Observed<SecurityAlert[]>
 *   GET    /api/security/principals                     owner   Observed<PrincipalInfo[]>
 *   GET    /api/recovery                                owner   Observed<RecoveryStatus>
 *   POST   /api/recovery/write-pause                    owner   WritePauseState
 *   POST   /api/recovery/verify                         owner   VerificationResult
 *   GET    /api/recovery/checkpoints                    owner   Observed<CheckpointInfo[]>
 *   POST   /api/recovery/backups                        owner   BackupSummary
 *   POST   /api/recovery/backups/:id/dry-run            owner   RestoreDryRun
 *   POST   /api/recovery/backups/:id/restore            owner   {dryRun, pending}
 *   DELETE /api/recovery/backups/:id                    owner   204
 *   DELETE /api/recovery/restore                        owner   204
 *   GET    /api/live                                    owner   Observed<HostActivity>
 *   GET    /api/projects/:pid/live                      read    Observed<ProjectLive>
 *   GET    /api/projects/:pid/analytics?days=           read    Observed<ProjectAnalytics>
 *   GET    /api/projects/:pid/endpoints                 read    Observed<EndpointView[]>
 *   POST   /api/projects/:pid/endpoints                 owner   EndpointView
 *   POST   /api/projects/:pid/endpoints/:eid/probe      owner   EndpointView
 *   DELETE /api/projects/:pid/endpoints/:eid            owner   204
 *   GET    /api/projects/:pid/dependencies              read    Observed<DependencyGraph>
 */

export interface OpsDeps {
  recovery: RecoveryService;
  endpoints: EndpointService;
  infra: InfraView | null;
}

function observed<T>(data: T, source: string, freshness: Observed<T>["freshness"] = "live", confidence: Observed<T>["confidence"] = "verified"): Observed<T> {
  return { data, source, observedAt: nowTimestamp(), freshness, confidence, capability: "supported", errors: [] };
}

const DAY = 86_400_000;

/** Same filesystem device? The backup root may not exist yet: its nearest existing parent decides. */
async function sameDisk(dataRoot: string, backupRoot: string): Promise<boolean | null> {
  const dev = async (p: string): Promise<number | null> => {
    for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
      const st = await stat(cur).catch(() => null);
      if (st) return st.dev;
      if (path.dirname(cur) === cur) return null;
    }
  };
  const [a, b] = await Promise.all([dev(dataRoot), dev(backupRoot)]);
  return a === null || b === null ? null : a === b;
}

export function registerOps(app: FastifyInstance, ctx: AppContext, deps: OpsDeps): void {
  const { store, security } = ctx;
  const { recovery, endpoints } = deps;

  const projectParam = (req: FastifyRequest): ProjectIdT => {
    const pid = ProjectId.safeParse((req.params as { pid?: string }).pid);
    if (!pid.success) throw new HttpError(400, "invalid_input", "invalid project id");
    if (!req.principal || !canAccessProject(req.principal, pid.data)) throw new HttpError(404, "not_found", "project not found");
    return pid.data;
  };
  const requireProject = async (pid: ProjectIdT) => {
    const p = await store.getProject(pid);
    if (!p) throw new HttpError(404, "not_found", "project not found");
    return p;
  };
  const backupParam = (req: FastifyRequest) => {
    const id = BackupId.safeParse((req.params as { id?: string }).id);
    if (!id.success) throw new HttpError(400, "invalid_input", "invalid backup id");
    return id.data;
  };
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof EndpointInputError) throw new HttpError(400, "invalid_input", e.message);
      const code = (e as { code?: string }).code;
      if (code === "CONFLICT") throw new HttpError(409, "conflict", (e as Error).message);
      if (code === "INVALID_ID") throw new HttpError(400, "invalid_input", (e as Error).message);
      throw e;
    }
  };

  // ---- security & audit -------------------------------------------------------

  app.get("/api/audit", async (req) => {
    ctx.requireScope(req, "admin");
    const q = AuditQuery.parse(req.query ?? {});
    return observed(await queryAudit(security, store, q), "filestore");
  });

  app.get("/api/security/alerts", async (req) => {
    ctx.requireScope(req, "admin");
    const now = ctx.now();
    const projects = [];
    for (const p of await store.listProjects()) {
      const unresolved = await store.unresolvedOperations(p.id);
      const { events } = await readProjectEvents(store, p.id);
      const recentFailures = events
        .filter((e) => now - Date.parse(e.recordedAt) <= DAY)
        .filter((e) => (e.type === "operation.result" && e.payload.outcome === "failed") || (e.type === "message.delivery_changed" && e.payload.to === "failed"))
        .map((e) => ({ type: e.type, at: e.recordedAt, summary: e.type === "operation.result" ? `operation failed${e.payload.detail ? `: ${e.payload.detail}` : ""}` : "message delivery failed" }));
      projects.push({ id: p.id, name: p.name, unresolved: unresolved.map((u) => ({ action: u.intent.payload.action, outcome: u.outcome, startedAt: u.intent.occurredAt })), recentFailures });
    }
    const health = await recovery.storageHealth();
    const backups = await recovery.list();
    const pending = await recovery.pending();
    const v = recovery.verification;
    const alerts = computeAlerts({
      now,
      security: await security.all(),
      writePause: ctx.writePause.view(),
      startup: { logsTruncated: health.startupRecovery.logsTruncated, incompleteCreates: health.startupRecovery.incompleteCreates },
      quarantinedFiles: health.quarantinedFiles,
      lastVerification: v ? { at: v.at, ok: v.ok, problems: v.problems.length } : null,
      lastBackupAt: backups[0]?.createdAt ?? null,
      backupIntervalHours: recovery.opts.intervalHours,
      pendingRestore: pending ? { backupId: pending.backupId, stagedAt: pending.stagedAt } : null,
      projects,
      endpointsDown: endpoints.down(),
      mcpPublic: ctx.config.mcp ? ctx.config.mcp.publicBaseUrl.origin : null,
    });
    const ready = readinessAlerts({
      host: ctx.config.host,
      secureCookies: ctx.config.secureCookies,
      trustProxy: ctx.config.trustProxy,
      secretsDirConfigured: Boolean(ctx.config.secretsDir),
      backupsOnDataDisk: await sameDisk(ctx.config.dataRoot, recovery.opts.backupRoot),
      backupRoot: recovery.opts.backupRoot,
      orchestratorWrites: ctx.config.orchestratorWrites ?? false,
      codexHostReads: process.env.CODEX_ADVISOR_ISOLATION === "accept-host-reads",
      codexDedicatedUser: process.env.CODEX_ADVISOR_ISOLATION === "dedicated-user",
    });
    return observed([...alerts, ...ready], "filestore");
  });

  app.get("/api/security/principals", async (req) => {
    ctx.requireScope(req, "admin");
    const owner = { kind: "owner" as const, id: "owner", displayName: ctx.config.owner.displayName };
    const out: PrincipalInfo[] = [
      { actor: owner, via: "cookie", scopes: ["read", "write", "admin"], projects: "*", lastSeenAt: ctx.lastSeen.get("owner:owner") ?? null, note: `Signs in as "${ctx.config.owner.username}" with a password (scrypt hash in the environment).` },
    ];
    for (const p of ctx.principals.list()) {
      out.push({
        actor: p.actor,
        via: "bearer",
        scopes: [...p.scopes],
        projects: p.projects === "*" ? "*" : [...p.projects],
        lastSeenAt: ctx.lastSeen.get(`${p.actor.kind}:${p.actor.id}`) ?? null,
        note: "Bearer token; only its SHA-256 digest is stored.",
      });
    }
    if (ctx.config.mcp) {
      out.push({ actor: { kind: "external", id: "mcp-clients", displayName: "MCP clients (OAuth)" }, via: "oauth", scopes: ["read"], projects: "*", lastSeenAt: null, note: "External clients such as ChatGPT connect through OAuth and can only read. See Connections." });
    }
    return observed(out, "server", "live", "verified");
  });

  // ---- recovery -------------------------------------------------------------------

  app.get("/api/recovery", async (req) => {
    ctx.requireScope(req, "admin");
    const status: RecoveryStatus = {
      writePause: ctx.writePause.view(),
      storage: await recovery.storageHealth(),
      lastVerification: recovery.verification,
      backups: await recovery.list(),
      policy: recovery.policy(),
      pendingRestore: await recovery.pending(),
      lastRestoreApplied: await recovery.lastApplied(),
    };
    return observed(status, "filestore");
  });

  app.post("/api/recovery/write-pause", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const body = WritePauseRequest.parse(req.body);
    const state = await ctx.writePause.set(body.paused, p.actor, body.reason);
    await security.record({ type: "control.write_pause", outcome: "succeeded", actor: p.actor, ip: req.ip, detail: `${body.paused ? "paused" : "resumed"}${body.reason ? `: ${body.reason}` : ""}` });
    req.log.warn({ paused: body.paused }, "emergency write pause changed");
    return state;
  });

  app.post("/api/recovery/verify", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const r = await recovery.verify();
    await security.record({ type: "storage.verified", outcome: r.ok ? "succeeded" : "failed", actor: p.actor, detail: `${r.filesChecked} file(s), ${r.recordsChecked} record(s), ${r.problems.length} problem(s)` });
    return r;
  });

  app.get("/api/recovery/checkpoints", async (req) => {
    ctx.requireScope(req, "admin");
    return observed(await recovery.checkpoints(), "filestore");
  });

  app.post("/api/recovery/backups", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    try {
      const b = await recovery.create(p.actor, "manual");
      await security.record({ type: "backup.created", outcome: "succeeded", actor: p.actor, detail: `${b.id}: ${b.files} file(s)` });
      return reply.status(201).send(b);
    } catch (e) {
      await security.record({ type: "backup.created", outcome: "failed", actor: p.actor, detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
      throw new HttpError(500, "unavailable", `backup failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500), true);
    }
  });

  app.post("/api/recovery/backups/:id/dry-run", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const id = backupParam(req);
    const r = await wrap(() => recovery.dryRun(id));
    await security.record({ type: "backup.verified", outcome: r.ok ? "succeeded" : "failed", actor: p.actor, detail: `${id}${r.ok ? "" : `: ${r.problems.slice(0, 2).join("; ")}`}`.slice(0, 500) });
    return r;
  });

  app.post("/api/recovery/backups/:id/restore", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const id = backupParam(req);
    const { confirm } = RestoreRequest.parse(req.body);
    if (confirm !== id) throw new HttpError(400, "invalid_input", "type the backup id to confirm the restore");
    const r = await wrap(() => recovery.stage(id, p.actor));
    await security.record({ type: "restore.staged", outcome: r.pending ? "succeeded" : "refused", actor: p.actor, detail: r.pending ? `${id} will be applied at the next restart` : `${id} failed its dry-run` });
    return r;
  });

  app.delete("/api/recovery/backups/:id", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    const id = backupParam(req);
    const ok = await wrap(() => recovery.remove(id));
    if (!ok) throw new HttpError(404, "not_found", "backup not found");
    await security.record({ type: "backup.deleted", outcome: "succeeded", actor: p.actor, detail: id });
    return reply.status(204).send();
  });

  app.delete("/api/recovery/restore", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    if (!(await recovery.cancel())) throw new HttpError(404, "not_found", "no restore is staged");
    await security.record({ type: "restore.cancelled", outcome: "succeeded", actor: p.actor });
    return reply.status(204).send();
  });

  // ---- live ---------------------------------------------------------------------------

  app.get("/api/live", async (req) => {
    ctx.requireScope(req, "admin");
    return observed(await hostActivity(store, { dataRoot: ctx.config.dataRoot, writePaused: ctx.writePause.paused, infra: deps.infra }), "host:os");
  });

  app.get("/api/projects/:pid/live", async (req) => {
    ctx.requireScope(req, "read");
    const project = await requireProject(projectParam(req));
    return observed(await projectLive(store, project), "filestore");
  });

  // ---- analytics ------------------------------------------------------------------------

  app.get("/api/projects/:pid/analytics", async (req) => {
    ctx.requireScope(req, "read");
    const pid = projectParam(req);
    await requireProject(pid);
    const { days } = z.strictObject({ days: z.coerce.number().int().min(1).max(90).default(14) }).parse(req.query ?? {});
    return observed(await projectAnalytics(store, pid, days, Date.now()), "filestore", "live", "verified");
  });

  // ---- endpoints ------------------------------------------------------------------------

  app.get("/api/projects/:pid/endpoints", async (req) => {
    ctx.requireScope(req, "read");
    const pid = projectParam(req);
    await requireProject(pid);
    return observed(endpoints.list(pid), "probe:http", "fresh", "verified");
  });

  app.post("/api/projects/:pid/endpoints", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    const pid = projectParam(req);
    await requireProject(pid);
    const v = await wrap(() => endpoints.add(pid, req.body, p.actor));
    await security.record({ type: "endpoint.added", outcome: "succeeded", actor: p.actor, projectId: pid, detail: `${v.name} (${v.url})` });
    return reply.status(201).send(v);
  });

  app.post("/api/projects/:pid/endpoints/:eid/probe", async (req) => {
    ctx.requireScope(req, "admin");
    const pid = projectParam(req);
    const v = await endpoints.probeById(pid, String((req.params as { eid?: string }).eid ?? ""));
    if (!v) throw new HttpError(404, "not_found", "endpoint not found");
    return v;
  });

  app.delete("/api/projects/:pid/endpoints/:eid", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    const pid = projectParam(req);
    const e = await endpoints.remove(pid, String((req.params as { eid?: string }).eid ?? ""));
    if (!e) throw new HttpError(404, "not_found", "endpoint not found");
    await security.record({ type: "endpoint.removed", outcome: "succeeded", actor: p.actor, projectId: pid, detail: e.name });
    return reply.status(204).send();
  });

  app.get("/api/projects/:pid/dependencies", async (req) => {
    ctx.requireScope(req, "read");
    const pid = projectParam(req);
    await requireProject(pid);
    return observed(endpoints.graph(pid, deps.infra), deps.infra ? "probe:http+adapter:hostbridge" : "probe:http", "fresh", "verified");
  });
}
