import type { ApiError, Observed } from "@aicommander/contracts";
import { nowTimestamp } from "@aicommander/contracts";
import { isStoreError, type StoreErrorCode } from "@aicommander/filestore";
import { z } from "zod";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiError["code"],
    message: string,
    readonly retryable = false,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

const STORE_MAP: Record<StoreErrorCode, [number, ApiError["code"], boolean]> = {
  NOT_FOUND: [404, "not_found", false],
  VALIDATION: [400, "invalid_input", false],
  CONFLICT: [409, "conflict", false],
  TOO_LARGE: [413, "invalid_input", false],
  UNSAFE_PATH: [400, "invalid_input", false],
  LOCKED: [503, "unavailable", true],
  LOCK_LOST: [503, "unavailable", false],
  POISONED: [503, "unavailable", false],
  CLOSED: [503, "unavailable", true],
  UNSAFE_FILESYSTEM: [503, "unavailable", false],
  CORRUPT_LOG: [500, "storage_corrupt", false],
  CORRUPT_SNAPSHOT: [500, "storage_corrupt", false],
};

/** Converts anything thrown into a status + public error body. Internal details never reach the client. */
export function toApiError(e: unknown): { status: number; body: { error: ApiError }; headers: Record<string, string>; log: boolean } {
  if (e instanceof HttpError) {
    return { status: e.status, body: { error: { code: e.code, message: e.message, retryable: e.retryable } }, headers: e.headers, log: e.status >= 500 };
  }
  if (e instanceof z.ZodError) {
    const first = e.issues[0];
    const where = first?.path.length ? `${first.path.join(".")}: ` : "";
    return { status: 400, body: { error: { code: "invalid_input", message: `${where}${first?.message ?? "invalid input"}`.slice(0, 500), retryable: false } }, headers: {}, log: false };
  }
  if (isStoreError(e)) {
    const [status, code, retryable] = STORE_MAP[e.code] ?? [500, "internal", false];
    const message = status >= 500 ? (code === "storage_corrupt" ? "storage integrity check failed" : "storage unavailable") : e.message.slice(0, 500);
    return { status, body: { error: { code, message, retryable } }, headers: {}, log: status >= 500 };
  }
  const fe = e as { statusCode?: number; message?: string };
  if (typeof fe?.statusCode === "number" && fe.statusCode >= 400 && fe.statusCode < 500) {
    // Fastify's own client errors: body too large, bad JSON, unsupported media type.
    const code: ApiError["code"] = fe.statusCode === 404 ? "not_found" : "invalid_input";
    return { status: fe.statusCode, body: { error: { code, message: (fe.message ?? "bad request").slice(0, 300), retryable: false } }, headers: {}, log: false };
  }
  return { status: 500, body: { error: { code: "internal", message: "internal error", retryable: false } }, headers: {}, log: true };
}

/** Wraps data read from our own file store: authoritative, live, verified. */
export function fromStore<T>(data: T): Observed<T> {
  return { data, source: "filestore", observedAt: nowTimestamp(), freshness: "live", confidence: "verified", capability: "supported", errors: [] };
}
