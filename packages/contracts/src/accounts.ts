import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Accounts the owner manages from the UI: GitHub tokens, Claude and Codex
 * (ChatGPT) command-line sign-ins, and provider API keys (Anthropic, OpenAI,
 * Z.ai, OpenRouter; keys are separately billed API usage). "system-omniroute" is
 * the OmniRoute gateway installed beside Commander (free models only): it appears
 * by itself once the server holds its key file, and cannot be added or edited here. Secret values go
 * one way only: the browser sends them once, the server verifies them,
 * encrypts them into its secret store and never returns them. CLI accounts
 * hold no secret here at all: the CLI's own official login writes its own
 * credentials into a per-account profile directory on the server, and
 * Commander only asks the CLI whether it is signed in.
 */

export const AccountId = z.string().regex(/^(acc_[0-9a-f]{16}|system-claude|system-codex|system-omniroute)$/);
export type AccountId = z.infer<typeof AccountId>;

export const AccountKind = z.enum(["github-token", "claude-cli", "codex-cli", "anthropic-api-key", "openai-api-key", "zai-api-key", "openrouter-api-key", "omniroute-key"]);
export type AccountKind = z.infer<typeof AccountKind>;
export const SECRET_KINDS = ["github-token", "anthropic-api-key", "openai-api-key", "zai-api-key", "openrouter-api-key"] as const satisfies readonly AccountKind[];
export const CLI_KINDS = ["claude-cli", "codex-cli"] as const satisfies readonly AccountKind[];
export function isSecretKind(k: AccountKind): k is (typeof SECRET_KINDS)[number] {
  return (SECRET_KINDS as readonly string[]).includes(k);
}

export const AccountStatus = z.strictObject({
  state: z.enum(["ok", "signed-out", "failing", "unknown"]),
  /** Who the credential belongs to, when the service says (GitHub login, CLI auth method). */
  identity: z.string().max(200).optional(),
  checkedAt: Timestamp.optional(),
  detail: z.string().max(500).optional(),
});
export type AccountStatus = z.infer<typeof AccountStatus>;

export const Account = z.strictObject({
  id: AccountId,
  kind: AccountKind,
  label: z.string().min(1).max(80),
  /** CLI accounts: "system" uses this machine's existing sign-in, "isolated" a profile of its own. */
  profile: z.enum(["system", "isolated"]).optional(),
  /** A secret is stored for it (the value itself is never returned). */
  hasSecret: z.boolean(),
  /** GitHub: this token backs the GitHub views. */
  active: z.boolean().optional(),
  status: AccountStatus,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Account = z.infer<typeof Account>;

const Label = z.string().trim().min(1).max(80);
const SecretValue = z.string().trim().min(8).max(8192).regex(/^[\x21-\x7e]+$/, "must be a single token without spaces");

export const CreateAccountRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(SECRET_KINDS), label: Label, secret: SecretValue }),
  z.strictObject({ kind: z.enum(CLI_KINDS), label: Label }),
]);
export type CreateAccountRequest = z.infer<typeof CreateAccountRequest>;

export const UpdateAccountRequest = z.strictObject({ label: Label.optional(), secret: SecretValue.optional(), active: z.literal(true).optional() });
export type UpdateAccountRequest = z.infer<typeof UpdateAccountRequest>;

export const LoginFlow = z.strictObject({
  accountId: AccountId,
  state: z.enum(["starting", "waiting", "succeeded", "failed", "cancelled"]),
  /** Official sign-in page to open (allowlisted hosts only). */
  url: z.string().max(2000).optional(),
  /** Device code to type on that page (Codex device sign-in). */
  userCode: z.string().max(40).optional(),
  /** The CLI asks for the code shown after signing in (Claude). */
  acceptsCode: z.boolean(),
  detail: z.string().max(500).optional(),
  startedAt: Timestamp,
});
export type LoginFlow = z.infer<typeof LoginFlow>;

export const LoginCodeRequest = z.strictObject({ code: z.string().trim().min(4).max(2000).regex(/^[\x21-\x7e]+$/) });

export const AccountsView = z.strictObject({
  /** false when AICOMMANDER_SECRETS_DIR is not set: secrets and isolated profiles cannot be stored. */
  storeConfigured: z.boolean(),
  accounts: z.array(Account),
});
export type AccountsView = z.infer<typeof AccountsView>;

/**
 * Free provider keys for the OmniRoute gateway on this server (docs/OMNIROUTE.md). Only
 * official API-key providers with a free tier can be added; the key goes to OmniRoute once
 * and is never returned (OmniRoute keeps it, Commander does not).
 */
export const OMNIROUTE_FREE_PROVIDERS = ["gemini", "groq", "cerebras", "mistral", "nvidia", "openrouter"] as const;
export const OmniRouteFreeProvider = z.enum(OMNIROUTE_FREE_PROVIDERS);
export type OmniRouteFreeProvider = z.infer<typeof OmniRouteFreeProvider>;

export const AddOmniRouteKeyRequest = z.strictObject({ provider: OmniRouteFreeProvider, apiKey: SecretValue });
export type AddOmniRouteKeyRequest = z.infer<typeof AddOmniRouteKeyRequest>;

export const OmniRouteConnection = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9-]{1,80}$/),
  provider: z.string().max(80),
  name: z.string().max(120),
  active: z.boolean(),
  /** OmniRoute's own last test result ("ok", "error", "unknown"...). */
  test: z.string().max(40),
  detail: z.string().max(300).optional(),
});
export type OmniRouteConnection = z.infer<typeof OmniRouteConnection>;

export const OmniRouteProvidersView = z.strictObject({
  /** false when OmniRoute is not installed on this server (no settings file). */
  installed: z.boolean(),
  connections: z.array(OmniRouteConnection).max(200),
});
export type OmniRouteProvidersView = z.infer<typeof OmniRouteProvidersView>;
