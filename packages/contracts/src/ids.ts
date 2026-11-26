import { z } from "zod";

/**
 * Opaque, prefixed identifiers: `<prefix>_<ULID>`.
 *
 * - The prefix makes a misplaced id obvious in logs and rejects cross-entity
 *   mix-ups at validation time.
 * - The ULID body is time-ordered, 26 Crockford base32 characters, upper case
 *   only, so ids are also safe as single file-path segments on case-insensitive
 *   filesystems.
 */
export const ID_PREFIX = {
  project: "prj",
  session: "ses",
  message: "msg",
  event: "evt",
  correlation: "cor",
  operation: "op",
} as const;

export type IdKind = keyof typeof ID_PREFIX;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_BODY = "[0-9A-HJKMNP-TV-Z]{26}";

function idPattern(prefix: string): RegExp {
  return new RegExp(`^${prefix}_${ULID_BODY}$`);
}

export const ProjectId = z.string().regex(idPattern(ID_PREFIX.project), "invalid project id").brand<"ProjectId">();
export type ProjectId = z.infer<typeof ProjectId>;

export const SessionId = z.string().regex(idPattern(ID_PREFIX.session), "invalid session id").brand<"SessionId">();
/** Durable platform session id. Never the same thing as a runtime's native session id. */
export type SessionId = z.infer<typeof SessionId>;

export const MessageId = z.string().regex(idPattern(ID_PREFIX.message), "invalid message id").brand<"MessageId">();
export type MessageId = z.infer<typeof MessageId>;

export const EventId = z.string().regex(idPattern(ID_PREFIX.event), "invalid event id").brand<"EventId">();
export type EventId = z.infer<typeof EventId>;

export const CorrelationId = z.string().regex(idPattern(ID_PREFIX.correlation), "invalid correlation id").brand<"CorrelationId">();
export type CorrelationId = z.infer<typeof CorrelationId>;

export const OperationId = z.string().regex(idPattern(ID_PREFIX.operation), "invalid operation id").brand<"OperationId">();
export type OperationId = z.infer<typeof OperationId>;

interface IdTypes {
  project: ProjectId;
  session: SessionId;
  message: MessageId;
  event: EventId;
  correlation: CorrelationId;
  operation: OperationId;
}

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** ULID: 48-bit millisecond time + 80 bits of randomness. */
export function ulid(nowMs: number = Date.now()): string {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > 0xffff_ffff_ffff) {
    throw new RangeError("ulid time out of range");
  }
  let time = "";
  let t = nowMs;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  // 80 random bits -> 16 base32 chars. Use 5 bits from each of 16 bytes
  // (modulo bias is zero because 256 is a multiple of 32).
  const rnd = randomBytes(16);
  let body = "";
  for (const b of rnd) body += CROCKFORD[b % 32];
  return time + body;
}

export function newId<K extends IdKind>(kind: K, nowMs?: number): IdTypes[K] {
  return `${ID_PREFIX[kind]}_${ulid(nowMs)}` as IdTypes[K];
}
