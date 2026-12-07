import { z } from "zod";
import { ActorRef } from "./actor";
import { DisplayText, Sha256, Timestamp } from "./common";
import { ProjectId } from "./ids";

/*
 * Operations DTOs: security audit, recovery controls, endpoints, analytics
 * and live host activity. Browser-safe. Every response the server sends with
 * these shapes is wrapped in Observed<T>; values that could not be observed
 * are null (shown as Unknown), never zero.
 */

// ---- security log (platform events that are not project events) ----------

export const SecurityEventType = z.enum([
  "auth.sign_in",
  "auth.sign_in_failed",
  "auth.rate_limited",
  "auth.sign_out",
  "control.write_pause",
  "control.write_refused",
  "backup.created",
  "backup.verified",
  "backup.deleted",
  "restore.staged",
  "restore.cancelled",
  "restore.applied",
  "storage.verified",
  "endpoint.added",
  "endpoint.removed",
  "brain.imported",
  "workspace.changed",
  "steering.changed",
  "team.changed",
  "task.dispatched",
  "github.binding_changed",
  "monitoring.server_added",
  "monitoring.server_removed",
  "servers.ssh_added",
  "servers.ssh_removed",
  "servers.ssh_key_created",
  "workspace.code",
  "containers.linked",
  "direct.attached",
  "direct.session_started",
  "direct.session_ended",
  "direct.channel_connected",
  "remote_agents.changed",
  "incident.retried",
  "incident.dismissed",
  "direct.channel_disconnected",
  "comms.message_sent",
  "comms.message_cancelled",
  "comms.delegation_created",
  "comms.delegation_revoked",
  "comms.delegated_message",
  "comms.mirror_changed",
  "comms.control_changed",
  "direct.account_switch",
  "direct.hooks_changed",
  "recovery.action",
  "secretary.settings_changed",
  "secretary.session_started",
]);
export type SecurityEventType = z.infer<typeof SecurityEventType>;

export const SecurityEvent = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^sec_[0-9a-f]{24}$/),
  at: Timestamp,
  type: SecurityEventType,
  outcome: z.enum(["succeeded", "failed", "refused"]),
  actor: ActorRef.optional(),
  /** Client address as the server saw it (after trusted-proxy handling). */
  ip: z.string().max(64).optional(),
  projectId: ProjectId.optional(),
  detail: DisplayText(500).optional(),
});
export type SecurityEvent = z.infer<typeof SecurityEvent>;

// ---- audit ---------------------------------------------------------------

export interface AuditEntry {
  id: string;
  at: string;
  /** "security" = platform security log, "store" = a project event stream. */
  source: "security" | "store";
  type: string;
  outcome: "succeeded" | "failed" | "refused" | "unknown" | null;
  actor: ActorRef | null;
  projectId: string | null;
  sessionId: string | null;
  /** Store events only: stream and seq, so the entry can be found in the log. */
  stream: string | null;
  seq: number | null;
  correlationId: string | null;
  summary: string;
}

export interface AuditPage {
  entries: AuditEntry[];
  /** Pass as `before` for the next (older) page; null at the end. */
  nextBefore: string | null;
  /** How many entries matched the filters in total. */
  matched: number;
}

export const AuditQuery = z.strictObject({
  projectId: ProjectId.optional(),
  source: z.enum(["security", "store"]).optional(),
  type: z.string().regex(/^[a-z][a-z0-9_.]{0,79}$/).optional(),
  actorKind: z.enum(["owner", "agent", "service", "external"]).optional(),
  before: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export interface SecurityAlert {
  id: string;
  severity: "info" | "warning" | "critical";
  title: string;
  detail: string;
  /** When the condition was first/last seen, if known. */
  firstAt: string | null;
  lastAt: string | null;
  count: number | null;
  projectId: string | null;
}

export interface PrincipalInfo {
  actor: ActorRef;
  via: "cookie" | "bearer" | "oauth";
  scopes: string[];
  projects: "*" | string[];
  /** Last request seen in this server process; null = not seen since start. */
  lastSeenAt: string | null;
  note: string | null;
}

// ---- recovery ------------------------------------------------------------

export const WritePauseRequest = z.strictObject({
  paused: z.boolean(),
  reason: DisplayText(500).optional(),
});

export interface WritePauseState {
  paused: boolean;
  since: string | null;
  by: ActorRef | null;
  reason: string | null;
  /** What the switch stops and what it cannot stop. */
  covers: string[];
  doesNotCover: string[];
}

export interface StorageHealth {
  dataRoot: string;
  filesystem: { type: string; trusted: boolean } | null;
  freeBytes: number | null;
  totalBytes: number | null;
  lock: { pid: number; hostname: string; startedAt: string; generation: number } | null;
  openedAt: string;
  startupRecovery: { logsTruncated: number; projectionsRebuilt: number; incompleteCreates: number; tempFilesRemoved: number };
  quarantinedFiles: number;
  projects: number;
  sessions: number;
  logFiles: number;
  logBytes: number;
}

export interface VerificationResult {
  at: string;
  ok: boolean;
  filesChecked: number;
  recordsChecked: number;
  bytesChecked: number;
  problems: Array<{ file: string; line: number | null; problem: string }>;
  durationMs: number;
}

export const BackupId = z.string().regex(/^bkp-\d{8}T\d{6}Z(?:-\d{1,3})?$/);

export const BackupManifest = z.strictObject({
  schemaVersion: z.literal(1),
  id: BackupId,
  createdAt: Timestamp,
  createdBy: ActorRef,
  reason: z.enum(["manual", "scheduled", "pre-restore"]),
  projects: z.int().min(0),
  sessions: z.int().min(0),
  files: z.array(z.strictObject({ path: z.string().max(512), bytes: z.int().min(0), sha256: Sha256 })).max(100_000),
  totalBytes: z.int().min(0),
});
export type BackupManifest = z.infer<typeof BackupManifest>;

export interface BackupSummary {
  id: string;
  createdAt: string;
  createdBy: ActorRef;
  reason: "manual" | "scheduled" | "pre-restore";
  projects: number;
  sessions: number;
  files: number;
  totalBytes: number;
  /** Last dry-run of this backup in this server process. */
  lastCheck: { at: string; ok: boolean; detail: string } | null;
}

export interface BackupPolicy {
  root: string;
  keep: number;
  intervalHours: number;
  nextScheduledAt: string | null;
}

export interface RestoreDryRun {
  backupId: string;
  at: string;
  ok: boolean;
  checksumsOk: boolean;
  filesChecked: number;
  /** From opening a copy of the backup as a store (full log verification + replay). */
  projects: number | null;
  sessions: number | null;
  messages: number | null;
  problems: string[];
}

export const PendingRestore = z.strictObject({
  schemaVersion: z.literal(1),
  backupId: BackupId,
  stagedAt: Timestamp,
  stagedBy: ActorRef,
});
export type PendingRestore = z.infer<typeof PendingRestore>;

export const AppliedRestore = z.strictObject({
  schemaVersion: z.literal(1),
  backupId: BackupId,
  appliedAt: Timestamp,
  previousDataKeptAt: z.string().max(1024),
});
export type AppliedRestore = z.infer<typeof AppliedRestore>;

export interface RecoveryStatus {
  writePause: WritePauseState;
  storage: StorageHealth;
  lastVerification: VerificationResult | null;
  backups: BackupSummary[];
  policy: BackupPolicy;
  pendingRestore: PendingRestore | null;
  lastRestoreApplied: AppliedRestore | null;
}

export const RestoreRequest = z.strictObject({
  /** Must repeat the backup id: a typed confirmation, not a click. */
  confirm: z.string().max(64),
});

export interface CheckpointInfo {
  projectId: string;
  projectName: string;
  documents: Array<{ name: string; bytes: number; modifiedAt: string }>;
  unresolvedOperations: Array<{ operationId: string; action: string; startedAt: string; outcome: "pending" | "unknown"; actor: ActorRef }>;
}

// ---- endpoints -----------------------------------------------------------

export const EndpointKind = z.enum(["app", "preview", "production", "api", "docs", "admin", "other"]);
export type EndpointKind = z.infer<typeof EndpointKind>;
export const DependencyRef = z.strictObject({
  kind: z.enum(["endpoint", "container", "server", "external"]),
  /** endpoint id, "serverId/containerName", server id, or a free-text external name. */
  ref: z.string().min(1).max(200).regex(/^[^\x00-\x1f\x7f]*$/),
});
export type DependencyRef = z.infer<typeof DependencyRef>;

export const CreateEndpointRequest = z.strictObject({
  name: DisplayText(120),
  url: z.string().min(1).max(2048),
  kind: EndpointKind.default("app"),
  environment: DisplayText(60).optional(),
  /** Expected HTTP status range for "up". Default 200-399. */
  expectStatus: z.tuple([z.int().min(100).max(599), z.int().min(100).max(599)]).optional(),
  dependsOn: z.array(DependencyRef).max(32).default([]),
  probe: z.boolean().default(true),
});
export type CreateEndpointRequest = z.input<typeof CreateEndpointRequest>;

export interface ProbeResult {
  at: string;
  status: "up" | "down" | "degraded";
  httpStatus: number | null;
  latencyMs: number | null;
  /** dns | connect | tls | timeout | http | refused, when the probe failed. */
  failure: string | null;
  detail: string | null;
  tls: { validTo: string | null; daysLeft: number | null; issuer: string | null } | null;
}

export interface EndpointView {
  id: string;
  projectId: string;
  name: string;
  /** Query values and fragment are redacted; credentials are never accepted. */
  url: string;
  kind: EndpointKind;
  environment: string | null;
  expectStatus: [number, number];
  dependsOn: DependencyRef[];
  probe: boolean;
  createdAt: string;
  createdBy: ActorRef;
  last: ProbeResult | null;
  /** Up share over the probes kept in memory; null when there are none. */
  uptime: { probes: number; up: number; ratio: number } | null;
  history: Array<{ at: string; status: ProbeResult["status"]; latencyMs: number | null }>;
}

export interface DependencyNode {
  id: string;
  kind: "endpoint" | "container" | "server" | "external";
  label: string;
  status: "up" | "down" | "degraded" | "unknown";
  detail: string | null;
}
export interface DependencyGraph {
  nodes: DependencyNode[];
  /** from depends on to. */
  edges: Array<{ from: string; to: string }>;
  /** For each node that is not up: which endpoints it affects (transitively). */
  impact: Array<{ node: string; affects: string[] }>;
}

// ---- analytics -----------------------------------------------------------

export interface ProjectAnalytics {
  from: string;
  to: string;
  days: number;
  totals: {
    events: number;
    messages: number;
    sessions: number;
    sessionsByStatus: Record<string, number>;
    operations: number;
    operationsByOutcome: Record<string, number>;
    deliveryFailures: number;
  };
  /** One row per UTC day in the window, oldest first. */
  daily: Array<{ day: string; messages: number; events: number; operations: number; byActorKind: Record<string, number> }>;
  actors: Array<{ actor: ActorRef; messages: number; events: number; lastAt: string }>;
  operationDurations: { count: number; p50Ms: number | null; p90Ms: number | null; maxMs: number | null };
  busiestHourUtc: number | null;
  /** Runtime and wait-time metrics need runtime status reporting; listed so the UI can show Unknown. */
  notObservable: string[];
}

// ---- live host activity --------------------------------------------------

export interface HostActivity {
  host: {
    hostname: string;
    platform: string;
    uptimeSeconds: number;
    loadAverage: [number, number, number] | null;
    cpus: number;
    memoryTotalBytes: number;
    memoryFreeBytes: number;
  };
  process: {
    pid: number;
    uptimeSeconds: number;
    rssBytes: number;
    heapUsedBytes: number;
    node: string;
  };
  disk: { path: string; freeBytes: number | null; totalBytes: number | null };
  writePaused: boolean;
  monitoring: { enabled: boolean; servers: Array<{ id: string; displayName: string; reachable: boolean; lastSeenAt: string | null }> };
  recent: LiveFeedItem[];
}

export interface LiveFeedItem {
  id: string;
  at: string;
  projectId: string;
  projectName: string;
  type: string;
  stream: string;
  seq: number;
  actor: ActorRef;
  summary: string;
}

export interface ProjectLive {
  recent: LiveFeedItem[];
  runtimes: Array<{ sessionId: string; sessionTitle: string; runtime: string; nativeSessionId: string; state: string; boundAt: string }>;
  unresolvedOperations: number;
  sessions: { open: number; paused: number; archived: number; closed: number };
  lastEventAt: string | null;
}
