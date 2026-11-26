import { z } from "zod";
import { ActorRef } from "./actor";
import { DisplayText, ExternalRef, SchemaVersion, Sha256, Timestamp } from "./common";
import { CorrelationId, MessageId, ProjectId, SessionId } from "./ids";

/** Upper bound for inline text. Larger content goes to an attachment ref. */
export const MAX_INLINE_TEXT_BYTES = 64 * 1024;

/** GUESS: kinds. "chat" = conversational turn, "instruction" = directed task text, "status" = progress report, "system" = platform notice. */
export const MessageKind = z.enum(["chat", "instruction", "status", "system"]);
export type MessageKind = z.infer<typeof MessageKind>;

/**
 * Delivery lifecycle. `persisted` is the state at acknowledgement: the record
 * is durable on disk. Everything after that is observed from adapters; when
 * the outcome cannot be verified it is `unknown`, never assumed `delivered`.
 */
export const DeliveryState = z.enum(["persisted", "dispatched", "delivered", "failed", "unknown"]);
export type DeliveryState = z.infer<typeof DeliveryState>;

const InlineText = z
  .string()
  .min(1)
  .refine((s) => new TextEncoder().encode(s).byteLength <= MAX_INLINE_TEXT_BYTES, "text exceeds inline limit");

export const AttachmentRef = z.strictObject({
  /** Store-relative attachment name inside the session's attachments/ folder. */
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  mediaType: z.string().regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/),
  bytes: z.int().min(0),
  sha256: Sha256,
});
export type AttachmentRef = z.infer<typeof AttachmentRef>;

export const MessageContent = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: InlineText }),
  z.strictObject({ type: z.literal("attachment"), attachment: AttachmentRef, caption: DisplayText(1000).optional() }),
]);
export type MessageContent = z.infer<typeof MessageContent>;

/** The message envelope from ARCHITECTURE.md ("Message envelope"). */
export const Message = z.strictObject({
  schemaVersion: SchemaVersion,
  id: MessageId,
  projectId: ProjectId,
  platformSessionId: SessionId,
  sender: ActorRef,
  recipients: z.array(ActorRef).max(32),
  kind: MessageKind,
  content: MessageContent,
  timestamp: Timestamp,
  correlationId: CorrelationId.optional(),
  taskRefs: z.array(ExternalRef).max(32),
  resourceRefs: z.array(ExternalRef).max(32),
  deliveryState: DeliveryState,
});
export type Message = z.infer<typeof Message>;

/**
 * Input for appending a message. The client may supply `id` so a retry after
 * a lost acknowledgement is idempotent: same id + same content returns the
 * stored message instead of writing a duplicate.
 */
export const AppendMessageInput = z.strictObject({
  id: MessageId.optional(),
  sender: ActorRef,
  recipients: z.array(ActorRef).max(32).default([]),
  kind: MessageKind,
  content: MessageContent,
  correlationId: CorrelationId.optional(),
  taskRefs: z.array(ExternalRef).max(32).default([]),
  resourceRefs: z.array(ExternalRef).max(32).default([]),
});
export type AppendMessageInput = z.input<typeof AppendMessageInput>;
