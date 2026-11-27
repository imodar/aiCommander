import { createHash, randomBytes } from "node:crypto";
import {
  type ActorRef,
  ActorRef as ActorRefSchema,
  Approval,
  type Approval as ApprovalT,
  type ApprovalId,
  type ConsumeApprovalRequest,
  type CreateApprovalRequest,
  type DecideApprovalRequest,
  MAX_APPROVAL_ARGS_BYTES,
  nowTimestamp,
  OperationId,
  type ProjectId,
  Timestamp,
} from "@aicommander/contracts";
import { type CommanderStore, isStoreError } from "@aicommander/filestore";
import { z } from "zod";
import { HttpError } from "../http/errors";

/*
 * Approval log per project: projects/<pid>/approvals/approvals.jsonl, append
 * only, written by this server alone (the store's single-writer lock). The
 * current state of each approval is the fold of its records, plus expiry
 * computed at read time. The log itself is the audit trail: request,
 * decision, consumption, invalidation, each with actor and time.
 */

const Rec = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("requested"), approval: Approval }),
  z.strictObject({ type: z.literal("decided"), id: z.string(), decision: z.enum(["approve", "reject"]), by: ActorRefSchema, at: Timestamp, note: z.string().optional() }),
  z.strictObject({ type: z.literal("consumed"), id: z.string(), by: ActorRefSchema, at: Timestamp, operationId: OperationId }),
  z.strictObject({ type: z.literal("invalidated"), id: z.string(), at: Timestamp, reason: z.string() }),
  z.strictObject({ type: z.literal("resulted"), id: z.string(), at: Timestamp, outcome: z.enum(["succeeded", "failed", "unknown"]), detail: z.string().max(2000).optional() }),
]);
type Rec = z.infer<typeof Rec>;

/** Canonical JSON: object keys sorted at every level, so equal content always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new HttpError(400, "invalid_input", "arguments must be plain JSON");
    if (v === undefined || typeof v === "function" || typeof v === "bigint" || typeof v === "symbol") throw new HttpError(400, "invalid_input", "arguments must be plain JSON");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function argsHash(args: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(args)).digest("hex");
}

export interface ApprovalAudit {
  (event: string, fields: Record<string, unknown>): void;
}

export class ApprovalService {
  constructor(
    private readonly store: CommanderStore,
    private readonly audit: ApprovalAudit,
    private readonly now: () => number = Date.now,
  ) {}

  private log(projectId: ProjectId, create: boolean) {
    return this.store.files.openLog(["projects", projectId, "approvals", "approvals.jsonl"], Rec, { create });
  }

  private lock<T>(projectId: ProjectId, fn: () => Promise<T>): Promise<T> {
    return this.store.files.mutex.run(`approvals:${projectId}`, fn);
  }

  private fold(records: readonly Rec[]): Map<string, ApprovalT> {
    const m = new Map<string, ApprovalT>();
    for (const r of records) {
      if (r.type === "requested") {
        m.set(r.approval.id, { ...r.approval });
        continue;
      }
      const a = m.get(r.id);
      if (!a) continue;
      if (r.type === "decided") {
        a.state = r.decision === "approve" ? "approved" : "rejected";
        a.decidedBy = r.by;
        a.decidedAt = r.at;
        if (r.note) a.decisionNote = r.note;
      } else if (r.type === "consumed") {
        a.state = "consumed";
        a.consumedBy = r.by;
        a.consumedAt = r.at;
        a.operationId = r.operationId;
      } else if (r.type === "resulted") {
        a.outcome = r.outcome;
        if (r.detail) a.outcomeDetail = r.detail;
      } else if (r.type === "invalidated") {
        a.state = "invalidated";
        a.invalidatedReason = r.reason;
      }
    }
    const now = this.now();
    for (const a of m.values()) {
      if ((a.state === "pending" || a.state === "approved") && Date.parse(a.expiresAt) <= now) a.state = "expired";
    }
    return m;
  }

  private async all(projectId: ProjectId): Promise<Map<string, ApprovalT>> {
    const log = await this.log(projectId, false);
    return this.fold(log ? log.all().map((r) => r.data) : []);
  }

  async list(projectId: ProjectId): Promise<ApprovalT[]> {
    return [...(await this.all(projectId)).values()].sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1));
  }

  async get(projectId: ProjectId, id: ApprovalId): Promise<ApprovalT> {
    const a = (await this.all(projectId)).get(id);
    if (!a) throw new HttpError(404, "not_found", "approval not found");
    return a;
  }

  /**
   * Invalidates every pending or approved request that matches, e.g. GitHub writes after the
   * project's repository or account changed: an approval given for one identity is never used as another.
   */
  async invalidateOpen(projectId: ProjectId, match: (a: ApprovalT) => boolean, reason: string): Promise<number> {
    return this.lock(projectId, async () => {
      const open = [...(await this.all(projectId)).values()].filter((a) => (a.state === "pending" || a.state === "approved") && match(a));
      if (!open.length) return 0;
      const log = (await this.log(projectId, true))!;
      for (const a of open) {
        await log.append(() => ({ type: "invalidated", id: a.id, at: nowTimestamp(), reason }));
        this.audit("approval.invalidated", { projectId, approvalId: a.id, reason });
      }
      return open.length;
    });
  }

  async pendingCount(projectId: ProjectId): Promise<number> {
    let n = 0;
    for (const a of (await this.all(projectId)).values()) if (a.state === "pending") n++;
    return n;
  }

  async create(projectId: ProjectId, input: CreateApprovalRequest, actor: ActorRef): Promise<ApprovalT> {
    if (Buffer.byteLength(canonicalJson(input.args)) > MAX_APPROVAL_ARGS_BYTES) throw new HttpError(413, "invalid_input", "arguments too large");
    const project = await this.store.getProject(projectId);
    if (!project) throw new HttpError(404, "not_found", "project not found");
    if (project.status === "archived") throw new HttpError(409, "conflict", "archived: no new approval requests");
    const now = this.now();
    const approval: ApprovalT = Approval.parse({
      id: `apr_${randomBytes(12).toString("hex")}`,
      projectId,
      action: input.action,
      target: input.target,
      args: JSON.parse(canonicalJson(input.args)),
      argsHash: argsHash(input.args),
      ...(input.revision ? { revision: input.revision } : {}),
      ...(input.environment ? { environment: input.environment } : {}),
      risk: input.risk,
      reason: input.reason,
      requestedBy: actor,
      requestedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + input.expiresInMinutes * 60_000).toISOString(),
      state: "pending",
    });
    await this.lock(projectId, async () => {
      const log = (await this.log(projectId, true))!;
      await log.append(() => ({ type: "requested", approval }));
    });
    this.audit("approval.requested", { projectId, approvalId: approval.id, action: approval.action, target: approval.target, risk: approval.risk, by: actor.id });
    return approval;
  }

  /** Owner decision. Binds to the exact argument hash the owner saw. */
  async decide(projectId: ProjectId, id: ApprovalId, input: DecideApprovalRequest, actor: ActorRef): Promise<ApprovalT> {
    if (actor.kind !== "owner") throw new HttpError(403, "forbidden", "only the owner decides approvals");
    return this.lock(projectId, async () => {
      const cur = (await this.all(projectId)).get(id);
      if (!cur) throw new HttpError(404, "not_found", "approval not found");
      if (cur.state !== "pending") throw new HttpError(409, "conflict", `approval is ${cur.state}`);
      if (cur.argsHash !== input.argsHash) throw new HttpError(409, "conflict", "the request changed since it was shown; reload before deciding");
      const log = (await this.log(projectId, true))!;
      await log.append(() => ({ type: "decided", id, decision: input.decision, by: actor, at: nowTimestamp(), ...(input.note ? { note: input.note } : {}) }));
      this.audit("approval.decided", { projectId, approvalId: id, decision: input.decision, by: actor.id });
      return (await this.all(projectId)).get(id)!;
    });
  }

  /**
   * One-time use by the executor. Everything must match the approved record;
   * a changed revision invalidates it. Consumption records an operation
   * intent (dispatch rules apply: refused while paused or archived) keyed by
   * the approval id, so a retry can never produce a second intent.
   */
  async consume(projectId: ProjectId, id: ApprovalId, input: ConsumeApprovalRequest, actor: ActorRef): Promise<{ approval: ApprovalT; operationId: string }> {
    return this.lock(projectId, async () => {
      const cur = (await this.all(projectId)).get(id);
      const deny = (status: number, code: "conflict" | "forbidden", message: string): never => {
        this.audit("approval.consume_denied", { projectId, approvalId: id, by: actor.id, reason: message });
        throw new HttpError(status, code, message);
      };
      if (!cur) throw new HttpError(404, "not_found", "approval not found");
      if (cur.state === "consumed") deny(409, "conflict", "approval already used");
      if (cur.state !== "approved") deny(409, "conflict", `approval is ${cur.state}`);
      if (cur.requestedBy.kind !== "owner" && cur.requestedBy.id !== actor.id && actor.kind !== "owner") deny(403, "forbidden", "only the requester or the owner may use this approval");
      if (input.action !== cur.action || input.target !== cur.target || input.argsHash !== cur.argsHash) deny(409, "conflict", "action, target or arguments differ from what was approved");
      const log = (await this.log(projectId, true))!;
      if (cur.revision !== undefined && input.revision !== cur.revision) {
        await log.append(() => ({ type: "invalidated", id, at: nowTimestamp(), reason: `revision changed from ${cur.revision} to ${input.revision ?? "none"}` }));
        deny(409, "conflict", "target revision changed since approval; the approval is now invalid");
      }
      let op;
      try {
        op = await this.store.beginOperation(projectId, { action: cur.action, payloadHash: cur.argsHash, idempotencyKey: `approval:${id}` }, actor);
      } catch (e) {
        if (isStoreError(e, "CONFLICT")) deny(409, "conflict", e.message);
        throw e;
      }
      const operationId = op!.operation.intent.payload.operationId;
      await log.append(() => ({ type: "consumed", id, by: actor, at: nowTimestamp(), operationId }));
      this.audit("approval.consumed", { projectId, approvalId: id, by: actor.id, operationId, existingIntent: op!.existing });
      // An existing intent means a previous attempt may already have acted: the caller must reconcile, not repeat.
      if (op!.existing) deny(409, "conflict", "an operation was already started with this approval; reconcile it instead of repeating");
      return { approval: (await this.all(projectId)).get(id)!, operationId };
    });
  }

  /** The executor reports what happened. "unknown" is an honest outcome. */
  async result(projectId: ProjectId, id: ApprovalId, outcome: "succeeded" | "failed" | "unknown", actor: ActorRef, detail?: string): Promise<ApprovalT> {
    return this.lock(projectId, async () => {
      const cur = (await this.all(projectId)).get(id);
      if (!cur) throw new HttpError(404, "not_found", "approval not found");
      if (cur.state !== "consumed" || !cur.operationId) throw new HttpError(409, "conflict", "approval has no started operation");
      if (cur.consumedBy?.id !== actor.id && actor.kind !== "owner") throw new HttpError(403, "forbidden", "only the executor or the owner may report the result");
      try {
        await this.store.completeOperation(projectId, cur.operationId as never, outcome, actor, detail);
      } catch (e) {
        if (isStoreError(e, "CONFLICT")) throw new HttpError(409, "conflict", e.message);
        throw e;
      }
      const log = (await this.log(projectId, true))!;
      await log.append(() => ({ type: "resulted", id, at: nowTimestamp(), outcome, ...(detail ? { detail: detail.slice(0, 2000) } : {}) }));
      this.audit("approval.result", { projectId, approvalId: id, by: actor.id, outcome });
      return (await this.all(projectId)).get(id)!;
    });
  }
}
