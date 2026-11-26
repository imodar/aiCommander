import type { ProjectStatus } from "./project";
import type { SessionStatus } from "./session";

/**
 * Classes of write, so pause/archive rules are decided in one place.
 *
 *   conversation  new chat/instruction messages
 *   dispatch      starting new execution (sending work to a runtime)
 *   result        late results of operations started earlier: status/system
 *                 messages with a correlationId, delivery changes, operation results
 *   checkpoint    recovery checkpoints
 *   audit         audit events
 */
export type WriteClass = "conversation" | "dispatch" | "result" | "checkpoint" | "audit";

export type EffectiveStatus = "open" | "paused" | "archived";

/** The stricter of the project's and the session's status wins. */
export function effectiveStatus(project: ProjectStatus, session?: SessionStatus): EffectiveStatus {
  const rank = { open: 0, paused: 1, archived: 2 } as const;
  const p: EffectiveStatus = project === "active" ? "open" : project;
  const s: EffectiveStatus = session === undefined || session === "open" ? "open" : session === "paused" ? "paused" : "archived";
  return rank[p] >= rank[s] ? p : s;
}

export interface WriteDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * Owner rulings (2026-11-26):
 * - archived: no new conversational writes or dispatch; authorized audit
 *   events and late results of previously initiated operations still land.
 * - paused: messages, incoming results, checkpoints and audit allowed; new
 *   execution dispatch only when explicitly authorized (or after resume).
 */
export function decideWrite(status: EffectiveStatus, cls: WriteClass, opts: { dispatchAuthorized?: boolean } = {}): WriteDecision {
  if (cls === "audit" || cls === "result") return { allowed: true };
  if (status === "open") return { allowed: true };
  if (status === "paused") {
    if (cls === "dispatch" && !opts.dispatchAuthorized) return { allowed: false, reason: "paused: dispatch needs explicit authorization or resume" };
    return { allowed: true };
  }
  if (cls === "checkpoint") return { allowed: true }; // preserving recoverable work is never blocked
  return { allowed: false, reason: `archived: no new ${cls}` };
}
