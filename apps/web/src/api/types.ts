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
