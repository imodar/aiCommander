import { z } from "zod";
import { ActorRef } from "./actor";
import { DisplayText, Sha256, Timestamp } from "./common";
import { OperationId, ProjectId } from "./ids";

/**
 * Approvals (SECURITY.md): a record binds who asked, the exact action and
 * target, the normalized arguments (by hash), the project, the revision where
 * one applies, the risk and an expiry. Only the owner decides. An approved
 * record is consumed exactly once, by an executor presenting the same action,
 * target, argument hash and revision; consumption records an operation intent
 * (beginOperation) so the side effect is tracked and never replayed. Existing
 * GitHub approvals stay authoritative: a Commander approval never replaces them.
 */

export const ApprovalId = z.string().regex(/^apr_[0-9a-f]{24}$/);
export type ApprovalId = z.infer<typeof ApprovalId>;

export const ApprovalAction = z.string().regex(/^[a-z][a-z0-9_.]{0,79}$/);
/** e.g. "github:imodar/aiCommander#12", "session:ses_...", "host:main". */
export const ApprovalTarget = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/#@+-]{0,199}$/);
export const ApprovalRisk = z.enum(["low", "medium", "high", "critical"]);
export const ApprovalState = z.enum(["pending", "approved", "rejected", "expired", "consumed", "invalidated"]);
export type ApprovalState = z.infer<typeof ApprovalState>;
const Revision = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

export const MAX_APPROVAL_ARGS_BYTES = 16 * 1024;

export const CreateApprovalRequest = z.strictObject({
  action: ApprovalAction,
  target: ApprovalTarget,
  /** Arbitrary JSON; normalized (sorted keys) and hashed by the server. */
  args: z.record(z.string(), z.unknown()).default({}),
  /** Exact revision the approval is for (commit SHA, file hash...), when one applies. */
  revision: Revision.optional(),
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).optional(),
  risk: ApprovalRisk,
  reason: DisplayText(2000),
  /** 1 minute to 7 days; default 24 hours. */
  expiresInMinutes: z.int().min(1).max(7 * 24 * 60).default(24 * 60),
});
export type CreateApprovalRequest = z.infer<typeof CreateApprovalRequest>;

export const DecideApprovalRequest = z.strictObject({
  decision: z.enum(["approve", "reject"]),
  /** The argument hash the owner was shown: a decision binds to exactly that content. */
  argsHash: Sha256,
  note: DisplayText(1000).optional(),
});
export type DecideApprovalRequest = z.infer<typeof DecideApprovalRequest>;

export const ConsumeApprovalRequest = z.strictObject({
  action: ApprovalAction,
  target: ApprovalTarget,
  argsHash: Sha256,
  /** The revision as it is NOW; a different value invalidates the approval. */
  revision: Revision.optional(),
});
export type ConsumeApprovalRequest = z.infer<typeof ConsumeApprovalRequest>;

export const Approval = z.strictObject({
  id: ApprovalId,
  projectId: ProjectId,
  action: ApprovalAction,
  target: ApprovalTarget,
  args: z.record(z.string(), z.unknown()),
  argsHash: Sha256,
  revision: Revision.optional(),
  environment: z.string().optional(),
  risk: ApprovalRisk,
  reason: z.string(),
  requestedBy: ActorRef,
  requestedAt: Timestamp,
  expiresAt: Timestamp,
  state: ApprovalState,
  decidedBy: ActorRef.optional(),
  decidedAt: Timestamp.optional(),
  decisionNote: z.string().optional(),
  consumedBy: ActorRef.optional(),
  consumedAt: Timestamp.optional(),
  operationId: OperationId.optional(),
  /** What the executor reported after acting. "unknown" is honest: it may or may not have happened. */
  outcome: z.enum(["succeeded", "failed", "unknown"]).optional(),
  outcomeDetail: z.string().optional(),
  invalidatedReason: z.string().optional(),
});
export type Approval = z.infer<typeof Approval>;

export const ApprovalSummary = z.strictObject({ pending: z.int().min(0), byProject: z.record(z.string(), z.int().min(0)) });
export type ApprovalSummary = z.infer<typeof ApprovalSummary>;
