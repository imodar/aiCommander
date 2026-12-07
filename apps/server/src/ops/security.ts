import { randomBytes } from "node:crypto";
import {
  type ActorRef,
  ActorRef as ActorRefSchema,
  type AuditEntry,
  type AuditPage,
  type AuditQuery,
  nowTimestamp,
  type ProjectId,
  type SecurityAlert,
  SecurityEvent,
  type SecurityEventType,
  type WritePauseState,
} from "@aicommander/contracts";
import type { AppendLog, CommanderStore } from "@aicommander/filestore";
import { z } from "zod";
import { outcomeOf, readProjectEvents, sessionOf, summarize } from "./events";

/*
 * Platform security log: sign-ins, emergency controls, backups, restores and
 * endpoint registry changes. These are not project events, so they live in
 * their own append-only, checksummed log under system/audit/ (same log
 * format and fencing as the project streams). The audit view merges this log
 * with every project stream; nothing is copied.
 */

const LOG = ["system", "audit", "security.jsonl"];

export class SecurityLog {
  private log: AppendLog<SecurityEvent> | null = null;
  /** Throttle for noisy, repeated refusals (one record per key per window). */
  private readonly throttle = new Map<string, number>();

  constructor(
    private readonly store: CommanderStore,
    private readonly now: () => number = Date.now,
  ) {}

  private async open(): Promise<AppendLog<SecurityEvent>> {
    this.log ??= (await this.store.files.openLog(LOG, SecurityEvent, { create: true }))!;
    return this.log;
  }

  async record(e: { type: SecurityEventType; outcome: SecurityEvent["outcome"]; actor?: ActorRef; ip?: string; projectId?: ProjectId; detail?: string }): Promise<SecurityEvent> {
    return this.store.files.mutex.run("security-log", async () => {
      const log = await this.open();
      const rec = await log.append(() => {
        const v: SecurityEvent = { schemaVersion: 1, id: `sec_${randomBytes(12).toString("hex")}`, at: nowTimestamp(new Date(this.now())), type: e.type, outcome: e.outcome };
        if (e.actor) v.actor = e.actor;
        if (e.ip) v.ip = e.ip.slice(0, 64);
        if (e.projectId) v.projectId = e.projectId;
        if (e.detail) v.detail = e.detail.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").slice(0, 500);
        return v;
      });
      return rec.data;
    });
  }

  /** Records at most once per `windowMs` for the same key; returns false when throttled. */
  async recordThrottled(key: string, windowMs: number, e: Parameters<SecurityLog["record"]>[0]): Promise<boolean> {
    const t = this.now();
    const last = this.throttle.get(key);
    if (last !== undefined && t - last < windowMs) return false;
    this.throttle.set(key, t);
    if (this.throttle.size > 10_000) this.throttle.clear();
    await this.record(e);
    return true;
  }

  async all(): Promise<SecurityEvent[]> {
    return this.store.files.mutex.run("security-log", async () => (await this.open()).all().map((r) => r.data));
  }
}

// ---- emergency write pause --------------------------------------------------

const PAUSE_FILE = ["system", "controls", "write-pause.json"];
const PauseFile = z.strictObject({
  schemaVersion: z.literal(1),
  paused: z.boolean(),
  since: z.string().nullable(),
  by: ActorRefSchema.nullable(),
  reason: z.string().max(500).nullable(),
});

export const PAUSE_COVERS = [
  "Every write request made with a service or agent token (messages, sessions, operations)",
  "New requests to the advisor relay (a run already in progress finishes and records its result)",
];
export const PAUSE_DOES_NOT_COVER = [
  "Reads, live views, backups and your own actions as owner: they keep working",
  "AI runtimes running outside Commander (a Claude Code or Codex session you started yourself): pause them in their own tool",
  "Changes made directly on servers or in GitHub, which Commander does not control",
];

/** Platform-wide stop for AI write actions. Survives restarts. */
export class WritePause {
  private state: z.infer<typeof PauseFile> = { schemaVersion: 1, paused: false, since: null, by: null, reason: null };
  /** Called after each change: the emergency stop also stops running member tasks. */
  onChange: ((paused: boolean) => void) | undefined;

  private constructor(private readonly store: CommanderStore) {}

  static async load(store: CommanderStore): Promise<WritePause> {
    const w = new WritePause(store);
    // A corrupt file must not silently un-pause: treat it as paused and say why.
    try {
      const s = await store.files.readJson(PAUSE_FILE, PauseFile);
      if (s) w.state = s;
    } catch {
      w.state = { schemaVersion: 1, paused: true, since: nowTimestamp(), by: null, reason: "write-pause.json was unreadable at startup; paused to be safe" };
    }
    return w;
  }

  get paused(): boolean {
    return this.state.paused;
  }

  view(): WritePauseState {
    const { paused, since, by, reason } = this.state;
    return { paused, since, by, reason, covers: PAUSE_COVERS, doesNotCover: PAUSE_DOES_NOT_COVER };
  }

  async set(paused: boolean, actor: ActorRef, reason?: string): Promise<WritePauseState> {
    const next = { schemaVersion: 1 as const, paused, since: nowTimestamp(), by: actor, reason: reason ?? null };
    await this.store.files.writeJson(PAUSE_FILE, PauseFile, next);
    this.state = next;
    this.onChange?.(paused);
    return this.view();
  }
}

// ---- audit query -------------------------------------------------------------

function securityEntry(e: SecurityEvent): AuditEntry {
  const who = e.actor ? (e.actor.displayName ?? e.actor.id) : e.ip ? `client ${e.ip}` : "unknown client";
  const text: Record<SecurityEventType, string> = {
    "auth.sign_in": `${who} signed in`,
    "auth.sign_in_failed": `Failed sign-in from ${e.ip ?? "unknown address"}`,
    "auth.rate_limited": `Sign-in rate limit hit by ${e.ip ?? "unknown address"}`,
    "auth.sign_out": `${who} signed out`,
    "control.write_pause": `Emergency write pause changed by ${who}`,
    "control.write_refused": `Write refused while paused (${who})`,
    "backup.created": `Backup created by ${who}`,
    "backup.verified": `Backup dry-run by ${who}`,
    "backup.deleted": `Backup deleted by ${who}`,
    "restore.staged": `Restore staged by ${who}`,
    "restore.cancelled": `Staged restore cancelled by ${who}`,
    "restore.applied": "Restore applied at startup",
    "storage.verified": `Storage verification run by ${who}`,
    "endpoint.added": `Endpoint added by ${who}`,
    "endpoint.removed": `Endpoint removed by ${who}`,
    "brain.imported": `Project instructions imported by ${who}`,
    "workspace.changed": `Project work location changed by ${who}`,
    "steering.changed": `Project steering files changed by ${who}`,
    "team.changed": `Project agents or member accounts changed by ${who}`,
    "task.dispatched": `Task handed to a member account by ${who}`,
    "github.binding_changed": `Project GitHub repository or account changed by ${who}`,
    "monitoring.server_added": `Monitored server added by ${who}`,
    "monitoring.server_removed": `Monitored server removed by ${who}`,
    "servers.ssh_added": `SSH server added by ${who}`,
    "servers.ssh_removed": `SSH server removed by ${who}`,
    "servers.ssh_key_created": `This machine's SSH key was created by ${who}`,
    "workspace.code": `Project code cloned or pulled on its server by ${who}`,
    "containers.linked": `Project containers linked by ${who}`,
    "direct.attached": `Native terminal opened by ${who}`,
    "direct.session_started": `Claude Code session started from Commander by ${who}`,
    "direct.session_ended": `Claude Code session ended from Commander by ${who}`,
    "direct.channel_connected": `Session connected to the agent channel by ${who}`,
    "remote_agents.changed": `Agents on other computers changed by ${who}`,
    "incident.retried": `A bottleneck was retried by ${who}`,
    "incident.dismissed": `A bottleneck was dismissed by ${who}`,
    "direct.channel_disconnected": `Session disconnected from the agent channel by ${who}`,
    "comms.message_sent": `Message to an agent session submitted by ${who}`,
    "comms.message_cancelled": `Message withdrawn by ${who}`,
    "comms.delegation_created": `Advisor delegation created by ${who}`,
    "comms.delegation_revoked": `Advisor delegation revoked by ${who}`,
    "comms.delegated_message": `Message sent on the owner's behalf by ${who}`,
    "comms.mirror_changed": `GitHub audit mirror of agent messages changed by ${who}`,
    "comms.control_changed": `Project HOLD / FREEZE / STOP changed by ${who}`,
    "direct.account_switch": `Claude account switch step by ${who}`,
    "direct.hooks_changed": `Commander hooks of a session changed by ${who}`,
    "recovery.action": `Bounded recovery action by ${who}`,
    "secretary.settings_changed": `Secretary settings changed by ${who}`,
    "secretary.session_started": `Secretary started a session for the owner`,
  };
  return {
    id: e.id,
    at: e.at,
    source: "security",
    type: e.type,
    outcome: e.outcome,
    actor: e.actor ?? null,
    projectId: e.projectId ?? null,
    sessionId: null,
    stream: null,
    seq: null,
    correlationId: null,
    summary: e.detail ? `${text[e.type]}: ${e.detail}` : text[e.type],
  };
}

export async function storeAuditEntries(store: CommanderStore, projectIds: ProjectId[]): Promise<AuditEntry[]> {
  const out: AuditEntry[] = [];
  for (const pid of projectIds) {
    const { events } = await readProjectEvents(store, pid);
    for (const e of events) {
      out.push({
        id: e.id,
        at: e.recordedAt,
        source: "store",
        type: e.type,
        outcome: outcomeOf(e),
        actor: e.actor,
        projectId: e.projectId,
        sessionId: sessionOf(e),
        stream: e.stream,
        seq: e.seq,
        correlationId: e.correlationId ?? null,
        summary: summarize(e),
      });
    }
  }
  return out;
}

export async function queryAudit(
  security: SecurityLog,
  store: CommanderStore,
  q: z.output<typeof AuditQuery>,
): Promise<AuditPage> {
  const projects = q.projectId ? [q.projectId] : (await store.listProjects()).map((p) => p.id);
  let all: AuditEntry[] = [];
  if (q.source !== "store") all.push(...(await security.all()).map(securityEntry).filter((e) => !q.projectId || e.projectId === q.projectId));
  if (q.source !== "security") all.push(...(await storeAuditEntries(store, projects)));
  if (q.type) all = all.filter((e) => e.type === q.type || e.type.startsWith(`${q.type}.`));
  if (q.actorKind) all = all.filter((e) => e.actor?.kind === q.actorKind);
  // Newest first; ties broken by id so paging is stable.
  const key = (e: AuditEntry) => `${e.at}|${e.id}`;
  all.sort((a, b) => (key(a) < key(b) ? 1 : -1));
  const matched = all.length;
  const start = q.before ? all.findIndex((e) => key(e) < q.before!) : 0;
  const page = start < 0 ? [] : all.slice(start, start + q.limit);
  const last = page[page.length - 1];
  return { entries: page, nextBefore: last && start + q.limit < matched ? key(last) : null, matched };
}

// ---- alerts --------------------------------------------------------------------

export interface AlertInputs {
  now: number;
  security: SecurityEvent[];
  writePause: WritePauseState;
  startup: { logsTruncated: number; incompleteCreates: number };
  quarantinedFiles: number;
  lastVerification: { at: string; ok: boolean; problems: number } | null;
  lastBackupAt: string | null;
  backupIntervalHours: number;
  pendingRestore: { backupId: string; stagedAt: string } | null;
  projects: Array<{
    id: string;
    name: string;
    unresolved: Array<{ action: string; outcome: string; startedAt: string }>;
    recentFailures: Array<{ type: string; at: string; summary: string }>;
  }>;
  endpointsDown: Array<{ projectId: string; name: string; since: string; failure: string | null }>;
  mcpPublic: string | null;
}

const DAY = 24 * 3_600_000;

/** Facts about this server's configuration that decide whether it is ready to leave localhost. */
export interface ReadinessInputs {
  host: string;
  secureCookies: boolean;
  trustProxy: boolean | number | string;
  secretsDirConfigured: boolean;
  /** true = backups are on the same filesystem as the data; null = could not tell. */
  backupsOnDataDisk: boolean | null;
  backupRoot: string;
  /** AICOMMANDER_ORCHESTRATOR_WRITES: projects in work mode may edit files and run allowed commands. */
  orchestratorWrites?: boolean;
  /** CODEX_ADVISOR_ISOLATION=accept-host-reads: the owner accepted that a Codex advisor can read this user's files. */
  codexHostReads?: boolean;
  /** CODEX_ADVISOR_ISOLATION=dedicated-user: declared by the operator, not something Commander can check. */
  codexDedicatedUser?: boolean;
}

const isLoopback = (host: string) => /^(127\.\d+\.\d+\.\d+|::1|localhost)$/.test(host);

/**
 * Production-readiness checks, shown on the Security page next to the alerts. On localhost the
 * development settings are expected, so they are "info" there and become warnings or critical
 * once the server listens on another address.
 */
export function readinessAlerts(i: ReadinessInputs): SecurityAlert[] {
  const local = isLoopback(i.host);
  const out: SecurityAlert[] = [];
  const add = (id: string, severity: SecurityAlert["severity"], title: string, detail: string) =>
    out.push({ id: `ready.${id}`, severity, title, detail, firstAt: null, lastAt: null, count: null, projectId: null });
  if (!i.secureCookies) {
    add("cookies", local ? "info" : "critical", "Sign-in cookies are in development mode", local
      ? "Fine on localhost. On the server, serve Commander over HTTPS and set AICOMMANDER_SECURE_COOKIES=1."
      : "This server is reachable on another address but its cookies are not marked Secure. Serve it over HTTPS and set AICOMMANDER_SECURE_COOKIES=1.");
  }
  if (!i.secretsDirConfigured) {
    add("secrets", "warning", "No secret store is configured", "Accounts and MCP server keys cannot be saved. Set AICOMMANDER_SECRETS_DIR to a directory outside the data root.");
  }
  if (i.backupsOnDataDisk === true) {
    add("backup-disk", local ? "info" : "warning", "Backups are on the same disk as the data", `Backups in ${i.backupRoot} are lost with that disk. Point AICOMMANDER_BACKUP_ROOT at another disk or copy them off the server.`);
  } else if (i.backupsOnDataDisk === null) {
    add("backup-disk", "info", "Backup disk is Unknown", `Could not tell whether ${i.backupRoot} is on the same disk as the data.`);
  }
  if (i.orchestratorWrites) {
    add("orchestrator-writes", "info", "Work mode is allowed on this server", "Projects switched to work mode let the orchestrator edit files and run their allowed commands. An allowed command that runs project scripts (npm test, make, git hooks) runs whatever those scripts contain, so treat it as shell access for that folder's OS user.");
  }
  if (i.codexHostReads) {
    add("codex-host-reads", local ? "info" : "warning", "A Codex advisor may read this user's files", "CODEX_ADVISOR_ISOLATION is accept-host-reads. Codex's read-only sandbox blocks writes and network, not reads, so a Codex advisor can read anything the OS user running Commander can. On a server, run it through the advisor runner or run Commander as a user made for it.");
  }
  if (i.codexDedicatedUser) {
    add("codex-dedicated-user", "info", "Codex advisor isolation is declared, not checked", "CODEX_ADVISOR_ISOLATION is dedicated-user. Commander takes the operator's word that it runs as an OS user with nothing else to read; it cannot verify that.");
  }
  if (!local && i.trustProxy === false) {
    add("proxy", "warning", "Listening on another address without proxy settings", `Commander listens on ${i.host} and AICOMMANDER_TRUST_PROXY is off. Behind a reverse proxy, every client then shares one address for sign-in limits and audit. Set it to the proxy hop count.`);
  }
  return out;
}

export function computeAlerts(i: AlertInputs): SecurityAlert[] {
  const out: SecurityAlert[] = [];
  const recent = i.security.filter((e) => i.now - Date.parse(e.at) <= DAY);
  const group = (type: SecurityEventType) => recent.filter((e) => e.type === type);

  const failed = group("auth.sign_in_failed");
  if (failed.length) {
    const ips = new Set(failed.map((e) => e.ip ?? "unknown"));
    out.push({
      id: "auth.failed",
      severity: failed.length >= 10 ? "critical" : failed.length >= 3 ? "warning" : "info",
      title: `${failed.length} failed sign-in${failed.length === 1 ? "" : "s"} in the last 24 hours`,
      detail: `From ${[...ips].slice(0, 5).join(", ")}${ips.size > 5 ? ` and ${ips.size - 5} more` : ""}.`,
      firstAt: failed[0]!.at,
      lastAt: failed[failed.length - 1]!.at,
      count: failed.length,
      projectId: null,
    });
  }
  const limited = group("auth.rate_limited");
  if (limited.length) {
    out.push({ id: "auth.rate_limited", severity: "warning", title: "Sign-in rate limit triggered", detail: "Someone kept trying wrong passwords and was slowed down.", firstAt: limited[0]!.at, lastAt: limited[limited.length - 1]!.at, count: limited.length, projectId: null });
  }
  if (i.writePause.paused) {
    out.push({ id: "control.paused", severity: "warning", title: "AI write actions are paused", detail: i.writePause.reason ?? "Paused from Backup & Recovery.", firstAt: i.writePause.since, lastAt: null, count: null, projectId: null });
  }
  const refused = group("control.write_refused");
  if (refused.length) {
    out.push({ id: "control.refused", severity: "info", title: "Writes refused during the pause", detail: "Agents or services tried to write while paused.", firstAt: refused[0]!.at, lastAt: refused[refused.length - 1]!.at, count: refused.length, projectId: null });
  }
  if (i.lastVerification && !i.lastVerification.ok) {
    out.push({ id: "storage.verify", severity: "critical", title: "Storage verification found problems", detail: `${i.lastVerification.problems} problem(s). Open Backup & Recovery.`, firstAt: i.lastVerification.at, lastAt: i.lastVerification.at, count: i.lastVerification.problems, projectId: null });
  }
  if (i.startup.logsTruncated > 0) {
    out.push({ id: "storage.truncated", severity: "warning", title: "Torn log tails were cut at startup", detail: `${i.startup.logsTruncated} log(s) had unacknowledged bytes after a crash; they were kept in quarantine.`, firstAt: null, lastAt: null, count: i.startup.logsTruncated, projectId: null });
  }
  if (i.quarantinedFiles > 0) {
    out.push({ id: "storage.quarantine", severity: "info", title: "Files in quarantine", detail: `${i.quarantinedFiles} preserved file(s) under system/quarantine.`, firstAt: null, lastAt: null, count: i.quarantinedFiles, projectId: null });
  }
  if (i.pendingRestore) {
    out.push({ id: "restore.pending", severity: "warning", title: "A restore is staged", detail: `Backup ${i.pendingRestore.backupId} replaces the current data at the next restart.`, firstAt: i.pendingRestore.stagedAt, lastAt: null, count: null, projectId: null });
  }
  if (!i.lastBackupAt) {
    out.push({ id: "backup.none", severity: "warning", title: "No backup exists yet", detail: "Create one from Backup & Recovery.", firstAt: null, lastAt: null, count: null, projectId: null });
  } else if (i.backupIntervalHours > 0 && i.now - Date.parse(i.lastBackupAt) > 2 * i.backupIntervalHours * 3_600_000) {
    out.push({ id: "backup.stale", severity: "warning", title: "Last backup is old", detail: "Scheduled backups have not run on time.", firstAt: i.lastBackupAt, lastAt: i.lastBackupAt, count: null, projectId: null });
  }
  for (const p of i.projects) {
    if (p.unresolved.length) {
      out.push({ id: `ops.unresolved.${p.id}`, severity: "warning", title: `${p.unresolved.length} operation(s) need reconciliation in ${p.name}`, detail: p.unresolved.slice(0, 3).map((u) => `${u.action} (${u.outcome})`).join(", "), firstAt: p.unresolved[0]!.startedAt, lastAt: null, count: p.unresolved.length, projectId: p.id });
    }
    if (p.recentFailures.length) {
      out.push({ id: `ops.failed.${p.id}`, severity: "warning", title: `${p.recentFailures.length} failure(s) in ${p.name} in the last 24 hours`, detail: p.recentFailures.slice(-3).map((f) => f.summary).join("; "), firstAt: p.recentFailures[0]!.at, lastAt: p.recentFailures[p.recentFailures.length - 1]!.at, count: p.recentFailures.length, projectId: p.id });
    }
  }
  for (const d of i.endpointsDown) {
    out.push({ id: `endpoint.down.${d.projectId}.${d.name}`, severity: "warning", title: `Endpoint down: ${d.name}`, detail: d.failure ?? "not responding as expected", firstAt: d.since, lastAt: null, count: null, projectId: d.projectId });
  }
  if (i.mcpPublic) {
    out.push({ id: "mcp.public", severity: "info", title: "MCP endpoint is configured", detail: `External clients authenticate through OAuth at ${i.mcpPublic}. Access is read-only.`, firstAt: null, lastAt: null, count: null, projectId: null });
  }
  const rank = { critical: 0, warning: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}
