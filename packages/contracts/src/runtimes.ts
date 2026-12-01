import { z } from "zod";
import { AccountId } from "./accounts";
import { Timestamp } from "./common";

/**
 * Runtime registry: which model runtimes this host can use (native CLIs on
 * the owner's own logins, or provider APIs with a key held by reference), how
 * healthy they are, and which one fills each agent role. Keys are never
 * returned; `auth` says only how the runtime authenticates.
 */

export const ProviderId = z.enum(["claude-code", "codex", "glm", "anthropic-api", "openai-api", "zai-api", "openrouter", "omniroute"]);
export type ProviderId = z.infer<typeof ProviderId>;

/** Free-form role key shared with Agent Studio: "advisor", "orchestrator", "worker" or an agent id. */
export const RuntimeRole = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export type RuntimeRole = z.infer<typeof RuntimeRole>;
/** Role classes a provider can fill. A role key that is not one of these is treated as "worker". */
export const RoleClass = z.enum(["advisor", "orchestrator", "worker"]);
export type RoleClass = z.infer<typeof RoleClass>;

export const RuntimeHealth = z.strictObject({
  state: z.enum(["ok", "failing", "unknown"]),
  checkedAt: Timestamp.optional(),
  detail: z.string().max(500).optional(),
});
export type RuntimeHealth = z.infer<typeof RuntimeHealth>;

export const RuntimeModel = z.strictObject({
  /** "default" means: let the CLI or API pick its own default model. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/),
  label: z.string().max(120),
});

export const RuntimeProvider = z.strictObject({
  id: ProviderId,
  kind: z.enum(["cli", "api"]),
  label: z.string().max(120),
  vendor: z.enum(["anthropic", "openai", "zhipu", "openrouter", "omniroute"]),
  /** Usage is paid per request on the provider's own bill, not on a Claude or ChatGPT subscription. */
  billedSeparately: z.boolean().optional(),
  auth: z.enum(["native-login", "api-key-ref"]),
  /** CLI found on PATH, or API key reference present. */
  configured: z.boolean(),
  command: z.string().max(200).optional(),
  version: z.string().max(200).optional(),
  roles: z.array(RoleClass),
  health: RuntimeHealth,
  models: z.array(RuntimeModel).max(200),
  /** Managed accounts this runtime can run as (Accounts page). */
  accounts: z.array(z.strictObject({ id: AccountId, label: z.string(), state: z.string() })).max(64).optional(),
});
export type RuntimeProvider = z.infer<typeof RuntimeProvider>;

export const RuntimeAssignment = z.strictObject({
  providerId: ProviderId,
  /** null = the runtime's own default model. */
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/).nullable(),
  /** Which managed account the runtime runs as (Accounts page). Absent = this machine's own sign-in or the key file. */
  accountId: AccountId.optional(),
  updatedAt: Timestamp,
});
export type RuntimeAssignment = z.infer<typeof RuntimeAssignment>;

export const RuntimeRegistry = z.strictObject({
  providers: z.array(RuntimeProvider),
  assignments: z.record(RuntimeRole, RuntimeAssignment),
});
export type RuntimeRegistry = z.infer<typeof RuntimeRegistry>;

export const SetAssignmentRequest = z.strictObject({
  providerId: ProviderId,
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/).nullable().default(null),
  accountId: AccountId.optional(),
});
export type SetAssignmentRequest = z.infer<typeof SetAssignmentRequest>;

export function roleClassOf(role: string): RoleClass {
  return role === "advisor" || role === "orchestrator" ? role : "worker";
}
