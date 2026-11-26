import { z } from "zod";
import { ActorRef } from "./actor";
import { DisplayText, ExternalToken, SchemaVersion, Timestamp } from "./common";
import { ProjectId, SessionId } from "./ids";

/**
 * open     normal operation
 * paused   messages, results, checkpoints and audit allowed; no new execution dispatch
 * archived no new conversation or dispatch; late results of earlier operations and audit allowed
 * closed   terminal; treated like archived
 * See policy.ts for the exact rules.
 */
export const SessionStatus = z.enum(["open", "paused", "archived", "closed"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

/**
 * Link between a durable platform session and a runtime's own session.
 * The native id is whatever the runtime reports; it is an opaque token to us
 * and is never used as a file path.
 * GUESS: runtime names are free tokens ("claude-code", "codex", "glm",
 * "openai") until the adapter registry exists.
 */
export const RuntimeBinding = z.strictObject({
  runtime: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  nativeSessionId: ExternalToken,
  boundAt: Timestamp,
  /** Observed state of the binding; "unknown" until an adapter verifies it. */
  state: z.enum(["active", "detached", "unknown"]),
});
export type RuntimeBinding = z.infer<typeof RuntimeBinding>;

export const Session = z.strictObject({
  schemaVersion: SchemaVersion,
  /** Durable platform session id. */
  id: SessionId,
  projectId: ProjectId,
  title: DisplayText(200),
  status: SessionStatus,
  createdBy: ActorRef,
  participants: z.array(ActorRef).max(32),
  runtimeBindings: z.array(RuntimeBinding).max(16),
  messageCount: z.int().min(0),
  lastMessageAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Session = z.infer<typeof Session>;

export const OpenSessionInput = z.strictObject({
  title: Session.shape.title,
  participants: z.array(ActorRef).max(32).default([]),
});
export type OpenSessionInput = z.input<typeof OpenSessionInput>;
