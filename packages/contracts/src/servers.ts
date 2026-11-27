import { z } from "zod";
import { Timestamp } from "./common";
import { ServerId } from "./infrastructure";
import { SshDestination, WorkspacePath } from "./workspace";

/**
 * Project servers reached over SSH, folder browsing, getting a project's code
 * onto its server, and linking Docker containers to a project.
 *
 * What Commander keeps: the server list (name, ssh address), which containers
 * belong to which project, and nothing else. Keys stay in this machine's own
 * ssh client; code stays on the server and on GitHub. Everything Commander
 * runs on a server here is read-only (ls, git status, docker ps), except the
 * two code steps the owner presses: git clone into an empty folder, and
 * git pull --ff-only.
 */

export const SshServer = z.strictObject({
  id: ServerId,
  displayName: z.string().min(1).max(100),
  destination: SshDestination,
  port: z.int().min(1).max(65535).optional(),
  /** Full path of `claude` there, when it is not on the non-interactive PATH. */
  claudePath: WorkspacePath.optional(),
  createdAt: Timestamp,
});
export type SshServer = z.infer<typeof SshServer>;

/** SHA256 fingerprint as ssh-keygen -l prints it. */
export const HostKeyFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/, "must be a SHA256 fingerprint");

export const AddSshServerRequest = z.strictObject({
  id: ServerId,
  displayName: z.string().trim().min(1).max(100),
  destination: SshDestination,
  port: z.int().min(1).max(65535).optional(),
  claudePath: WorkspacePath.optional(),
  /** The fingerprint the owner checked: its key is added to this machine's known_hosts. Absent = the host must already be known. */
  trustHostKey: HostKeyFingerprint.optional(),
});
export type AddSshServerRequest = z.input<typeof AddSshServerRequest>;

export const HostKeyScanRequest = z.strictObject({ destination: SshDestination, port: z.int().min(1).max(65535).optional() });
export const HostKeyScan = z.strictObject({
  host: z.string(),
  port: z.int(),
  /** Already in this machine's known_hosts. */
  known: z.boolean(),
  keys: z.array(z.strictObject({ type: z.string(), fingerprint: HostKeyFingerprint })),
});
export type HostKeyScan = z.infer<typeof HostKeyScan>;

export const SshServerCheck = z.strictObject({
  ok: z.boolean(),
  steps: z.array(z.strictObject({ name: z.string(), ok: z.boolean(), detail: z.string() })),
});
export type SshServerCheck = z.infer<typeof SshServerCheck>;

export const SshServersView = z.strictObject({
  servers: z.array(SshServer),
  /** This machine's public key, to add to authorized_keys on each server. null = none yet. */
  publicKey: z.string().nullable(),
  /** Where that key is, for the owner. */
  publicKeyPath: z.string(),
});
export type SshServersView = z.infer<typeof SshServersView>;

// ---- folder browsing --------------------------------------------------------

export const BrowseTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local") }),
  z.strictObject({ kind: z.literal("ssh"), destination: SshDestination, port: z.int().min(1).max(65535).optional() }),
]);
export type BrowseTarget = z.infer<typeof BrowseTarget>;

export const BrowseRequest = z.strictObject({ target: BrowseTarget, path: WorkspacePath.optional() });
export type BrowseRequest = z.input<typeof BrowseRequest>;

export const BrowseResult = z.strictObject({
  /** The real folder shown (symlinks resolved). null = the list of roots is shown. */
  path: z.string().nullable(),
  /** One level up, or null at a root (then the roots list is the way up). */
  parent: z.string().nullable(),
  roots: z.array(z.string()),
  /** This folder is a git checkout. */
  isGit: z.boolean(),
  /** This folder has nothing in it (a clone can go here). */
  empty: z.boolean(),
  /** Sub-folders only; files are never listed. Hidden folders are left out. */
  entries: z.array(z.strictObject({ name: z.string(), git: z.boolean() })),
  truncated: z.boolean(),
});
export type BrowseResult = z.infer<typeof BrowseResult>;

// ---- the project's code on its server ----------------------------------------

export const CodeStatus = z.strictObject({
  /** missing: the folder does not exist yet; empty: exists, nothing in it; git: a checkout; other: has files but is not a checkout. */
  state: z.enum(["no-location", "unreachable", "missing", "empty", "git", "other"]),
  detail: z.string(),
  /** The project's GitHub repository (owner/name), when one is set. */
  repo: z.string().nullable(),
  git: z
    .strictObject({
      origin: z.string().nullable(),
      /** origin is the project's repository. null = no repository set to compare with. */
      matchesRepo: z.boolean().nullable(),
      branch: z.string().nullable(),
      head: z.string().nullable(),
      /** Changed or untracked files. */
      changes: z.int(),
      /** The folder belongs to another user than the ssh login: git reads it, but will not pull for this login. */
      otherOwner: z.boolean().optional(),
    })
    .nullable(),
  /** What the owner can do now. */
  canClone: z.boolean(),
  canPull: z.boolean(),
});
export type CodeStatus = z.infer<typeof CodeStatus>;

export const CodeActionRequest = z.discriminatedUnion("action", [
  /** ssh = git@github.com:owner/repo.git (a deploy key on the server); https = https://github.com/owner/repo.git (a credential helper there). */
  z.strictObject({ action: z.literal("clone"), via: z.enum(["ssh", "https"]).default("ssh") }),
  z.strictObject({ action: z.literal("pull") }),
]);
export type CodeActionRequest = z.input<typeof CodeActionRequest>;

export const CodeActionResult = z.strictObject({ ok: z.boolean(), output: z.string(), status: CodeStatus });
export type CodeActionResult = z.infer<typeof CodeActionResult>;

// ---- containers that belong to a project --------------------------------------

/** Where a container list comes from: a host bridge (`bridge:<id>`) or a server over SSH (`ssh:<id>`, `ssh:workspace` for the project's own location). */
export const ContainerSource = z.string().regex(/^(bridge|ssh):[a-z][a-z0-9-]{0,39}$/, "invalid container source");

/** A link by name, not by container id: a rebuilt container keeps its link. */
export const ContainerLink = z.strictObject({
  source: ContainerSource,
  /** stack = every container of one Compose project; container = one container by name. */
  kind: z.enum(["stack", "container"]),
  name: z.string().min(1).max(200),
});
export type ContainerLink = z.infer<typeof ContainerLink>;

export const ProjectContainerLinks = z.strictObject({
  version: z.literal(1),
  links: z.array(ContainerLink).max(200),
  updatedAt: Timestamp,
  updatedBy: z.string().max(120),
});
export type ProjectContainerLinks = z.infer<typeof ProjectContainerLinks>;

export const SetContainerLinks = z.strictObject({ links: z.array(ContainerLink).max(200) });
export type SetContainerLinks = z.input<typeof SetContainerLinks>;

export const ProjectContainerRow = z.strictObject({
  source: ContainerSource,
  name: z.string(),
  image: z.string(),
  state: z.string(),
  status: z.string(),
  composeProject: z.string().nullable(),
  composeService: z.string().nullable(),
  /** How it is linked: by the owner (stack or container), by an aicommander.project label on the server, or not. */
  linked: z.enum(["stack", "container", "label"]).nullable(),
  /** Why it looks like this project's, strongest first. Empty = no hint. */
  hints: z.array(z.string()),
  /** 0..100; 60+ is shown as "suggested". */
  score: z.int().min(0).max(100),
});
export type ProjectContainerRow = z.infer<typeof ProjectContainerRow>;

export const ProjectContainersView = z.strictObject({
  sources: z.array(
    z.strictObject({
      source: ContainerSource,
      kind: z.enum(["bridge", "ssh"]),
      displayName: z.string(),
      ok: z.boolean(),
      detail: z.string(),
    }),
  ),
  containers: z.array(ProjectContainerRow),
  links: z.array(ContainerLink),
  updatedAt: Timestamp.nullable(),
});
export type ProjectContainersView = z.infer<typeof ProjectContainersView>;

// ---- what is already in the project's folder ------------------------------------

/**
 * A read-only look at the project's folder on its server: the agent files Commander can
 * import, and what stays there (docs, records, settings, hooks, worktrees, branches).
 */
export const WorkspaceDiscovery = z.strictObject({
  state: z.enum(["no-location", "unreachable", "missing", "ok"]),
  detail: z.string(),
  /** Steering files Commander can copy in (CLAUDE.md, AGENTS.md, .claude agents, skills, rules, commands, notes). */
  found: z.array(
    z.strictObject({
      path: z.string(),
      kind: z.enum(["root-instructions", "agent", "rule", "skill", "command", "other"]),
      bytes: z.int().min(0),
      /** Offered ticked: the project's own top-level CLAUDE.md/AGENTS.md and its .claude files. Nested or archived copies are offered unticked. */
      suggested: z.boolean(),
      /** In the last import, at the same size. */
      imported: z.boolean(),
    }),
  ),
  /** Files that stay on the server, with what they are. Never copied. */
  stays: z.array(z.strictObject({ path: z.string(), what: z.string(), files: z.int().min(0).nullable() })),
  worktrees: z.array(z.string()),
  git: z
    .strictObject({
      branch: z.string().nullable(),
      head: z.string().nullable(),
      local: z.array(z.string()),
      remote: z.array(z.string()),
      /** record/* branches (local or on origin): the project's own records, kept on GitHub. */
      records: z.array(z.string()),
      /** The folder belongs to another user than the ssh login (git calls it "dubious ownership"). */
      otherOwner: z.boolean(),
    })
    .nullable(),
  truncated: z.boolean(),
  lastImport: z.strictObject({ at: Timestamp, documents: z.int(), commit: z.string().nullable() }).nullable(),
});
export type WorkspaceDiscovery = z.infer<typeof WorkspaceDiscovery>;

export const ImportFromWorkspaceRequest = z.strictObject({ paths: z.array(z.string().min(1).max(1024)).min(1).max(1000) });
export type ImportFromWorkspaceRequest = z.input<typeof ImportFromWorkspaceRequest>;

export const ImportFromWorkspaceResult = z.strictObject({
  documents: z.int(),
  agents: z.int(),
  skipped: z.array(z.strictObject({ path: z.string(), reason: z.string() })),
  redactions: z.int(),
  commit: z.string().nullable(),
});
export type ImportFromWorkspaceResult = z.infer<typeof ImportFromWorkspaceResult>;
