export type StoreErrorCode =
  | "LOCKED" // another writer holds the store
  | "LOCK_LOST" // our lock file was replaced or removed while running
  | "UNSAFE_FILESYSTEM" // storage root is on a filesystem we cannot trust for atomic rename/fsync
  | "UNSAFE_PATH" // invalid segment, traversal, or symlink
  | "TOO_LARGE" // size limit exceeded
  | "CORRUPT_LOG" // complete record failed validation (not a torn tail)
  | "CORRUPT_SNAPSHOT" // snapshot unreadable or invalid
  | "VALIDATION" // input or record does not match its contract
  | "NOT_FOUND"
  | "CONFLICT" // e.g. same message id with different content, closed session
  | "POISONED" // a log could not be restored after a failed write; reopen required
  | "CLOSED";

export class StoreError extends Error {
  override readonly name = "StoreError";
  constructor(
    readonly code: StoreErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
  }
}

export function isStoreError(e: unknown, code?: StoreErrorCode): e is StoreError {
  return e instanceof StoreError && (code === undefined || e.code === code);
}
