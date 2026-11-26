import type { ActorRef, AppendMessageInput } from "@aicommander/contracts";

/*
 * Request/response shapes agreed with the backend thread. The backend will
 * publish the authoritative schemas in packages/contracts/src/api.ts; when it
 * lands, replace these with imports from @aicommander/contracts.
 */
export interface LoginRequest {
  username: string;
  password: string;
}

export interface MeResponse {
  actor: ActorRef;
  csrfToken: string;
  expiresAt: string;
}

/** The server sets `sender` from the signed-in identity; sending it is a 400. */
export type AppendMessageRequest = Omit<AppendMessageInput, "sender">;

/**
 * Provisional view of the runtime registry (GET /api/runtimes), mirroring
 * packages/contracts/src/runtimes.ts from the backend. Swap for the shared
 * contract once it lands.
 */
export interface RuntimeProviderView {
  id: string;
  kind: "cli" | "api";
  label: string;
  vendor: string;
  auth: "native-login" | "api-key-ref";
  configured: boolean;
  version?: string;
  roles: ("advisor" | "orchestrator" | "worker")[];
  health: { state: "ok" | "failing" | "unknown"; checkedAt?: string; detail?: string };
  models: { id: string; label: string }[];
}
export interface RuntimeRegistryView {
  providers: RuntimeProviderView[];
  assignments: Record<string, { providerId: string; model: string | null; updatedAt: string }>;
}
