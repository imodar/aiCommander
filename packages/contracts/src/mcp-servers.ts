import { z } from "zod";
import { Timestamp } from "./common";
import { RuntimeRole } from "./runtimes";

/**
 * MCP servers that Commander's own agents may use (tools for the advisor,
 * orchestrator or workers). Not the endpoint Commander publishes to ChatGPT
 * (that one is in docs/MCP.md). Header and environment values are secrets:
 * they are stored encrypted and only their names are returned.
 */

export const McpServerId = z.string().regex(/^mcp_[0-9a-f]{16}$/);
export type McpServerId = z.infer<typeof McpServerId>;

const Name = z.string().trim().min(1).max(80);
const HeaderName = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const EnvName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/);
const SecretValue = z.string().min(1).max(8192).regex(/^[^\r\n\0]+$/);
const Arg = z.string().max(500).regex(/^[^\0\r\n]*$/);

export const McpServerStatus = z.strictObject({
  state: z.enum(["ok", "failing", "unknown"]),
  checkedAt: Timestamp.optional(),
  detail: z.string().max(500).optional(),
  serverName: z.string().max(200).optional(),
  serverVersion: z.string().max(100).optional(),
  tools: z.array(z.string().max(128)).max(200).optional(),
});
export type McpServerStatus = z.infer<typeof McpServerStatus>;

export const McpServer = z.strictObject({
  id: McpServerId,
  name: Name,
  transport: z.enum(["http", "stdio"]),
  url: z.string().max(2000).optional(),
  command: z.string().max(500).optional(),
  args: z.array(Arg).max(32).optional(),
  /** Names only; values stay in the secret store. */
  headerNames: z.array(HeaderName).max(16),
  envNames: z.array(EnvName).max(32),
  enabled: z.boolean(),
  /** Roles or agent ids that get this server. Empty = none yet. */
  roles: z.array(RuntimeRole).max(64),
  status: McpServerStatus,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type McpServer = z.infer<typeof McpServer>;

const Common = { name: Name, enabled: z.boolean().default(true), roles: z.array(RuntimeRole).max(64).default([]) };
export const CreateMcpServerRequest = z.discriminatedUnion("transport", [
  z.strictObject({ ...Common, transport: z.literal("http"), url: z.url().max(2000), headers: z.record(HeaderName, SecretValue).default({}) }),
  z.strictObject({ ...Common, transport: z.literal("stdio"), command: z.string().min(1).max(500), args: z.array(Arg).max(32).default([]), env: z.record(EnvName, SecretValue).default({}) }),
]);
export type CreateMcpServerRequest = z.input<typeof CreateMcpServerRequest>;

export const UpdateMcpServerRequest = z.strictObject({
  name: Name.optional(),
  enabled: z.boolean().optional(),
  roles: z.array(RuntimeRole).max(64).optional(),
  /** Replaces all header (http) or env (stdio) secrets when given. */
  headers: z.record(HeaderName, SecretValue).optional(),
  env: z.record(EnvName, SecretValue).optional(),
});
export type UpdateMcpServerRequest = z.infer<typeof UpdateMcpServerRequest>;

export const McpServersView = z.strictObject({
  storeConfigured: z.boolean(),
  /** Absolute commands the server allows for stdio servers (AICOMMANDER_RUNTIMES_FILE mcpCommands). */
  allowedCommands: z.array(z.string()),
  servers: z.array(McpServer),
});
export type McpServersView = z.infer<typeof McpServersView>;
