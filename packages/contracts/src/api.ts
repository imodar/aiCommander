import { z } from "zod";
import { ActorRef } from "./actor";
import { Sha256, Timestamp } from "./common";
import { AppendMessageInput } from "./message";
import { SessionStatus } from "./session";

/*
 * HTTP request/response DTOs for apps/server. Browser-safe.
 * Error bodies are always `{ error: ApiError }` (see observed.ts).
 */

export const LoginRequest = z.strictObject({
  username: z.string().min(1).max(120),
  password: z.string().min(1).max(1024),
});
export type LoginRequest = z.infer<typeof LoginRequest>;

export const MeResponse = z.strictObject({
  actor: ActorRef,
  /** Send as `X-CSRF-Token` on every non-GET request made with the session cookie. */
  csrfToken: z.string().min(32).max(128),
  expiresAt: Timestamp,
});
export type MeResponse = z.infer<typeof MeResponse>;

/** Body of POST /api/projects/:pid/sessions/:sid/messages. The server sets `sender` from the authenticated identity. */
export const AppendMessageRequest = AppendMessageInput.omit({ sender: true });
export type AppendMessageRequest = z.input<typeof AppendMessageRequest>;

// ---- project brain (read-only imported Markdown) -------------------------

export const BrainDocKind = z.enum(["root-instructions", "agent", "rule", "skill", "command", "other"]);
export type BrainDocKind = z.infer<typeof BrainDocKind>;

export const BrainDocId = z.string().regex(/^d[0-9a-f]{24}$/, "invalid brain document id");

export const BrainDocMeta = z.strictObject({
  id: BrainDocId,
  /** Path relative to the source root, forward slashes. Untrusted display text. */
  path: z.string().min(1).max(1024),
  kind: BrainDocKind,
  /** SHA-256 of the original bytes at the source. */
  sourceSha256: Sha256,
  /** SHA-256 of what we stored (differs from sourceSha256 only when secrets were redacted). */
  storedSha256: Sha256,
  bytes: z.int().min(0),
  redactions: z.int().min(0),
  /** We do not evaluate which instructions apply to which runtime yet. */
  applicability: z.enum(["verified", "unknown"]),
});
export type BrainDocMeta = z.infer<typeof BrainDocMeta>;

export const BrainSkip = z.strictObject({
  path: z.string().max(1024),
  reason: z.enum(["symlink", "too_large", "not_utf8", "not_regular_file", "limit_reached", "unreadable"]),
});

export const BrainIndex = z.strictObject({
  schemaVersion: z.literal(1),
  source: z.strictObject({
    kind: z.enum(["git", "workspace"]),
    uri: z.string().max(2048),
    /** Commit at import time, read from .git without running git. null when not a git checkout or unreadable. */
    commit: z.string().regex(/^[0-9a-f]{40,64}$/).nullable(),
    branch: z.string().max(256).nullable(),
  }),
  importedAt: Timestamp,
  importedBy: ActorRef,
  documents: z.array(BrainDocMeta).max(2000),
  skipped: z.array(BrainSkip).max(2000),
});
export type BrainIndex = z.infer<typeof BrainIndex>;

export const BrainDocument = z.strictObject({
  meta: BrainDocMeta,
  /** Raw, untrusted Markdown. Render only through a sanitizer; never execute. */
  markdown: z.string(),
});
export type BrainDocument = z.infer<typeof BrainDocument>;

export const ImportBrainRequest = z.strictObject({
  /** Index into the project's sourceRefs. Defaults to the first one. */
  sourceIndex: z.int().min(0).max(15).default(0),
});
export type ImportBrainRequest = z.input<typeof ImportBrainRequest>;

/** Body of POST /api/projects/:pid/sessions/:sid/status (owner only). */
export const SessionStatusRequest = z.strictObject({
  to: SessionStatus,
  reason: z.string().min(1).max(500).optional(),
});
export type SessionStatusRequest = z.infer<typeof SessionStatusRequest>;
