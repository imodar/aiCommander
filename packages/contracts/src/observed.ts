import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Response wrapper required by ARCHITECTURE.md "Interface contracts": every
 * response says where the data came from, when it was observed, how fresh and
 * how trustworthy it is, whether the capability exists, and what went wrong.
 * `data` is null when nothing could be observed; the UI must then show
 * Unknown/Unsupported instead of a fake value.
 */
export const Freshness = z.enum(["live", "fresh", "stale", "unknown"]);
export const Confidence = z.enum(["verified", "reported", "inferred", "unknown"]);
export const CapabilityState = z.enum(["supported", "unsupported", "disabled", "unknown"]);

export const ApiErrorCode = z.enum([
  "not_found",
  "invalid_input",
  "conflict",
  "unauthorized",
  "forbidden",
  "unsupported",
  "unavailable",
  "storage_corrupt",
  "internal",
]);

export const ApiError = z.strictObject({
  code: ApiErrorCode,
  message: z.string().max(2000),
  retryable: z.boolean(),
});
export type ApiError = z.infer<typeof ApiError>;

export function Observed<T extends z.ZodType>(data: T) {
  return z.strictObject({
    data: data.nullable(),
    /** e.g. "filestore", "adapter:docker", "fixture" (fixtures must be labeled). */
    source: z.string().regex(/^[a-z][a-z0-9:_.-]{0,79}$/),
    observedAt: Timestamp,
    freshness: Freshness,
    confidence: Confidence,
    capability: CapabilityState,
    errors: z.array(ApiError).max(32),
  });
}
export type Observed<T> = {
  data: T | null;
  source: string;
  observedAt: string;
  freshness: z.infer<typeof Freshness>;
  confidence: z.infer<typeof Confidence>;
  capability: z.infer<typeof CapabilityState>;
  errors: ApiError[];
};
