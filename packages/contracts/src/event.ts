import { z } from "zod";
import { ActorRef } from "./actor";
import { DisplayText, SchemaVersion, Sha256, Timestamp } from "./common";
import { CorrelationId, EventId, MessageId, OperationId, ProjectId, SessionId } from "./ids";
import { DeliveryState, Message } from "./message";
import { Project, ProjectStatus } from "./project";
import { RuntimeBinding, Session, SessionStatus } from "./session";

/**
 * Event streams. Each stream is one append-only log with its own monotonic
 * `seq` starting at 1. A stream is the unit of ordering and of commit: one
 * operation appends to exactly one stream.
 *
 *   project/<projectId>            project lifecycle (+ operation intent/result)
 *   session/<sessionId>/events     session lifecycle, runtime bindings
 *   session/<sessionId>/messages   message appends and delivery changes
 */
const ULID = "[0-9A-HJKMNP-TV-Z]{26}";
export const StreamName = z
  .string()
  .regex(new RegExp(`^(?:project/prj_${ULID}|session/ses_${ULID}/(?:events|messages))$`), "invalid stream name")
  .brand<"StreamName">();
export type StreamName = z.infer<typeof StreamName>;

export const streams = {
  project: (id: ProjectId) => `project/${id}` as StreamName,
  sessionEvents: (id: SessionId) => `session/${id}/events` as StreamName,
  sessionMessages: (id: SessionId) => `session/${id}/messages` as StreamName,
};

// ---- payloads -------------------------------------------------------------

export const ProjectCreatedPayload = Project.pick({ id: true, name: true, slug: true, description: true, sourceRefs: true });
export const ProjectUpdatedPayload = z
  .strictObject({
    name: Project.shape.name.optional(),
    description: Project.shape.description,
    status: ProjectStatus.optional(),
  })
  .refine((p) => Object.keys(p).length > 0, "empty update");

export const SessionOpenedPayload = Session.pick({ id: true, title: true, createdBy: true, participants: true });
/**
 * LEGACY (written by main @ 0baea57). Still valid on read so existing stores
 * at schema v1 keep opening; the store never writes it any more and folds it
 * as `session.status_changed { to: "closed" }`.
 */
export const SessionClosedPayload = z.strictObject({ sessionId: SessionId, reason: DisplayText(500).optional() });

export const SessionStatusChangedPayload = z.strictObject({
  sessionId: SessionId,
  to: SessionStatus,
  reason: DisplayText(500).optional(),
});
export const SessionRuntimeBoundPayload = z.strictObject({ sessionId: SessionId, binding: RuntimeBinding });

export const MessageAppendedPayload = z.strictObject({ message: Message });
export const MessageDeliveryChangedPayload = z.strictObject({
  messageId: MessageId,
  to: DeliveryState,
  detail: DisplayText(1000).optional(),
});

/**
 * Multi-step operations record intent before the side effect and result after
 * it. An intent without a result after a crash means "effect unknown":
 * reconcile against the external system, never blindly replay.
 */
export const OperationIntentPayload = z.strictObject({
  operationId: OperationId,
  action: z.string().regex(/^[a-z][a-z0-9_.]{0,79}$/),
  payloadHash: Sha256,
  /**
   * Always written by the store (beginOperation requires it): a second intent
   * with the same key is never written. Optional on read only, because the
   * first contract version (main @ 0baea57) declared it optional.
   */
  idempotencyKey: z.string().regex(/^[\x21-\x7e]{1,200}$/).optional(),
  sessionId: SessionId.optional(),
});
export const OperationResultPayload = z.strictObject({
  operationId: OperationId,
  outcome: z.enum(["succeeded", "failed", "unknown"]),
  detail: DisplayText(2000).optional(),
});

// ---- envelope -------------------------------------------------------------

const envelopeBase = {
  schemaVersion: SchemaVersion,
  id: EventId,
  stream: StreamName,
  seq: z.int().min(1),
  projectId: ProjectId,
  /** When the thing happened according to the actor. */
  occurredAt: Timestamp,
  /** When the store made it durable. */
  recordedAt: Timestamp,
  actor: ActorRef,
  correlationId: CorrelationId.optional(),
  causationId: EventId.optional(),
};

function variant<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.strictObject({ ...envelopeBase, type: z.literal(type), payload });
}

export const EventEnvelope = z.discriminatedUnion("type", [
  variant("project.created", ProjectCreatedPayload),
  variant("project.updated", ProjectUpdatedPayload),
  variant("session.opened", SessionOpenedPayload),
  variant("session.status_changed", SessionStatusChangedPayload),
  variant("session.closed", SessionClosedPayload), // legacy, read-only
  variant("session.runtime_bound", SessionRuntimeBoundPayload),
  variant("message.appended", MessageAppendedPayload),
  variant("message.delivery_changed", MessageDeliveryChangedPayload),
  variant("operation.intent", OperationIntentPayload),
  variant("operation.result", OperationResultPayload),
]);
export type EventEnvelope = z.infer<typeof EventEnvelope>;
export type EventType = EventEnvelope["type"];
export type EventOf<T extends EventType> = Extract<EventEnvelope, { type: T }>;

/** Which event types may appear in which stream kind. Enforced by the store. */
export const STREAM_EVENT_TYPES = {
  project: ["project.created", "project.updated", "operation.intent", "operation.result"],
  sessionEvents: ["session.opened", "session.status_changed", "session.closed", "session.runtime_bound"],
  sessionMessages: ["message.appended", "message.delivery_changed"],
} as const satisfies Record<keyof typeof streams, readonly EventType[]>;

export function streamKind(stream: StreamName): keyof typeof streams {
  if (stream.startsWith("project/")) return "project";
  return stream.endsWith("/messages") ? "sessionMessages" : "sessionEvents";
}
