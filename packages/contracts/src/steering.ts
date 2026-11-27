import { z } from "zod";
import { DisplayText, Timestamp } from "./common";

/**
 * Project steering: the operational files of a project (memory, notes, plans,
 * decisions) that live INSIDE Commander. They are never written into the
 * project's code repository or onto its server; the imported "brain" stays a
 * read-only snapshot of the repo's own instruction files.
 */

export const SteeringDocId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "invalid steering document id");
export type SteeringDocId = z.infer<typeof SteeringDocId>;

export const SteeringKind = z.enum(["memory", "note", "plan", "decision", "runbook"]);
export type SteeringKind = z.infer<typeof SteeringKind>;

/** Size limit of one steering document. */
export const MAX_STEERING_BYTES = 128 * 1024;

export const SteeringDocMeta = z.strictObject({
  id: SteeringDocId,
  title: DisplayText(120),
  kind: SteeringKind,
  /** Given to the advisor and orchestrator as project context. */
  shareWithAgents: z.boolean(),
  /** Built-in documents (project memory, agent notes) cannot be deleted. */
  builtIn: z.boolean(),
  bytes: z.int().min(0),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** Who last wrote it: the owner, or an agent through the relay. */
  updatedBy: z.string().max(120),
});
export type SteeringDocMeta = z.infer<typeof SteeringDocMeta>;

export const SteeringDoc = z.strictObject({ meta: SteeringDocMeta, markdown: z.string() });
export type SteeringDoc = z.infer<typeof SteeringDoc>;

export const SteeringIndex = z.strictObject({
  version: z.literal(1),
  documents: z.array(SteeringDocMeta).max(200),
});
export type SteeringIndex = z.infer<typeof SteeringIndex>;

export const SteeringView = z.strictObject({
  documents: z.array(SteeringDocMeta),
  /** What the agents receive right now: the exact text, its size and a short fingerprint. */
  agentContext: z.strictObject({ chars: z.int().min(0), documents: z.int().min(0), fingerprint: z.string().nullable(), truncated: z.boolean(), text: z.string() }),
});
export type SteeringView = z.infer<typeof SteeringView>;

export const CreateSteeringDocRequest = z.strictObject({
  title: DisplayText(120),
  kind: SteeringKind.exclude(["memory"]).default("note"),
  markdown: z.string().max(MAX_STEERING_BYTES).default(""),
  shareWithAgents: z.boolean().default(false),
});
export const UpdateSteeringDocRequest = z.strictObject({
  title: DisplayText(120).optional(),
  kind: SteeringKind.exclude(["memory"]).optional(),
  markdown: z.string().max(MAX_STEERING_BYTES).optional(),
  shareWithAgents: z.boolean().optional(),
  /** Optimistic concurrency: the `updatedAt` the editor loaded. A mismatch is refused. */
  ifUpdatedAt: Timestamp.optional(),
});
