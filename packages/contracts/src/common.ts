import { z } from "zod";

/** Every persisted record and DTO carries an explicit schema version. */
export const SCHEMA_VERSION = 1 as const;
export const SchemaVersion = z.literal(SCHEMA_VERSION);

/** RFC 3339 / ISO 8601 UTC timestamp with a trailing `Z`, e.g. `2026-11-26T10:00:00.000Z`. */
export const Timestamp = z.iso.datetime({ offset: false, precision: 3 });
export type Timestamp = z.infer<typeof Timestamp>;

export function nowTimestamp(d: Date = new Date()): Timestamp {
  return d.toISOString();
}

/** Short, printable identifier for things we do not own (external ids, runtime names). */
export const ExternalToken = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x21-\x7e]+$/, "must be printable ASCII without spaces");

export const DisplayText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    // Reject control characters other than tab/newline; rendering layers still sanitize.
    .regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/, "contains control characters");

/** Hex-encoded SHA-256. */
export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, "invalid sha256");

/**
 * Reference to an object owned by an external authority (GitHub issue/PR,
 * Docker container, endpoint...). We store a pointer, never a copy of its truth.
 * GUESS: field set; refine once adapters exist.
 */
export const ExternalRef = z.strictObject({
  system: z.string().regex(/^[a-z][a-z0-9_.-]{0,39}$/), // e.g. "github", "docker", "endpoint"
  id: ExternalToken,
  url: z.url({ protocol: /^https$/ }).max(2048).optional(),
});
export type ExternalRef = z.infer<typeof ExternalRef>;
