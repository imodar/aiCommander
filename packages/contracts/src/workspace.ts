import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Where a project's code lives and where work on it happens: a folder on the
 * machine Commander runs on, or a folder on the project's own server reached
 * over SSH. Commander stores only this pointer; code, saves and deploys stay
 * there, and steering files stay in Commander.
 */

/** Absolute POSIX path without control characters or shell-hostile surprises (still always quoted). */
export const WorkspacePath = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^\/[^\x00-\x1f\x7f]*$/, "must be an absolute path")
  .refine((p) => !p.split("/").includes(".."), "must not contain ..");

/**
 * SSH destination as the server's own ssh client understands it: a Host alias
 * from its ssh config, or user@host. Keys and host verification are the ssh
 * client's; Commander never stores or reads a key or password.
 */
export const SshDestination = z.string().regex(/^(?:[A-Za-z_][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9](?:[A-Za-z0-9._-]{0,252})$/, "invalid ssh destination");

export const WorkspaceLocation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("local"), path: WorkspacePath }),
  z.strictObject({
    kind: z.literal("ssh"),
    destination: SshDestination,
    port: z.int().min(1).max(65535).optional(),
    path: WorkspacePath,
    /** Full path of `claude` on that server, when it is not on the non-interactive PATH. */
    claudePath: WorkspacePath.optional(),
  }),
]);
export type WorkspaceLocation = z.infer<typeof WorkspaceLocation>;

/** A command prefix the orchestrator may run in work mode, e.g. "npm test" or "git status". */
export const AllowedCommand = z.string().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9 ._\/=@+-]*$/, "letters, digits, spaces and . _ / = @ + - only");

/**
 * An orchestrator session that already exists in the work location (one the owner started in a
 * terminal there). Commander continues that conversation instead of starting its own. It is named
 * by its id (`/status` in that session shows it): "the most recent one" is not offered, because
 * the CLI silently starts a new session when there is none, and Commander must never pass a new
 * session off as the existing one.
 */
export const ExistingSession = z.strictObject({
  sessionId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "must be a Claude Code session id, like 0f3c1a2b-1111-2222-3333-444455556666"),
});
export type ExistingSession = z.infer<typeof ExistingSession>;

export const WorkspaceAccess = z.enum(["read", "write"]);
export type WorkspaceAccess = z.infer<typeof WorkspaceAccess>;

export const ProjectWorkspace = z.strictObject({
  version: z.literal(1),
  location: WorkspaceLocation,
  /** read = Read/Glob/Grep only. write = may also edit files there and run the allowed commands. */
  access: WorkspaceAccess,
  allowedCommands: z.array(AllowedCommand).max(32),
  /** Continue this existing orchestrator session there instead of starting a new one. */
  existingSession: ExistingSession.optional(),
  updatedAt: Timestamp,
  updatedBy: z.string().max(120),
});
export type ProjectWorkspace = z.infer<typeof ProjectWorkspace>;

export const SetWorkspaceRequest = z.strictObject({
  location: WorkspaceLocation,
  access: WorkspaceAccess.default("read"),
  allowedCommands: z.array(AllowedCommand).max(32).default([]),
  existingSession: ExistingSession.optional(),
});
export type SetWorkspaceRequest = z.input<typeof SetWorkspaceRequest>;

export const WorkspaceView = z.strictObject({
  workspace: ProjectWorkspace.nullable(),
  /** Where the orchestrator will actually run for this project right now. */
  effective: z.strictObject({
    source: z.enum(["project", "server-default", "none"]),
    summary: z.string(),
    access: WorkspaceAccess,
  }),
  /** Whether this server allows work mode at all (AICOMMANDER_ORCHESTRATOR_WRITES=1). */
  writesEnabled: z.boolean(),
  /** Folders a local workspace may be under. */
  localRoots: z.array(z.string()),
});
export type WorkspaceView = z.infer<typeof WorkspaceView>;

export const WorkspaceTestResult = z.strictObject({
  ok: z.boolean(),
  checkedAt: Timestamp,
  /** Each step with a plain result, e.g. "folder exists", "claude 2.1.x found". */
  steps: z.array(z.strictObject({ name: z.string(), ok: z.boolean(), detail: z.string() })),
});
export type WorkspaceTestResult = z.infer<typeof WorkspaceTestResult>;
