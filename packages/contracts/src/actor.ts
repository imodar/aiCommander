import { z } from "zod";
import { DisplayText } from "./common";

/**
 * Who did something. `id` is the authenticated principal id assigned by the
 * platform's identity layer (not yet built), so it is validated as a safe token
 * only.
 *
 * GUESS: the kind set. "owner" = the human owner, "agent" = a model runtime
 * acting through an adapter, "service" = platform-internal component,
 * "external" = an authenticated external client such as ChatGPT over MCP.
 */
export const ActorKind = z.enum(["owner", "agent", "service", "external"]);
export type ActorKind = z.infer<typeof ActorKind>;

export const ActorRef = z.strictObject({
  kind: ActorKind,
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/, "invalid actor id"),
  displayName: DisplayText(120).optional(),
});
export type ActorRef = z.infer<typeof ActorRef>;
