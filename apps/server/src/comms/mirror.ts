import type { FileStore } from "@aicommander/filestore";
import { z } from "zod";
import { type MessageView } from "./dispatcher";
import { isClosed } from "./journal";

/*
 * Optional audit mirror of a project's operational messages to one GitHub issue, chosen by the owner. GitHub is
 * never on the delivery path: messages are delivered and acknowledged in Commander; the mirror only posts a
 * periodic digest (at most every `everyMs`, only when something changed) for the engineering record. The
 * digest carries metadata, never message bodies: who to whom, authority, priority, the requested action line,
 * the delivery and action states, the evidence given for a completed action, and the ids.
 *
 * It writes to GitHub, so it needs the server's GitHub writes on (AICOMMANDER_GITHUB_WRITES=1) and the owner's
 * explicit choice per project; turning it on is recorded in the security log.
 */

const FILE = ["settings", "comms-mirror.json"];
const Entry = z.strictObject({
  projectId: z.string().max(80),
  issue: z.int().min(1).max(10_000_000),
  enabled: z.boolean(),
  setAt: z.string(),
  setBy: z.string().max(120),
  lastDigestAt: z.string().optional(),
  lastError: z.string().max(300).optional(),
});
type Entry = z.infer<typeof Entry>;
const File = z.strictObject({ schemaVersion: z.literal(1), projects: z.array(Entry).max(500) });

export interface MirrorDeps {
  files: FileStore;
  /** The project's repository and a client that can comment, or null (no GitHub for it). */
  github: (projectId: string) => Promise<{ repo: string; comment: (issue: number, body: string) => Promise<{ ok: boolean; status: string }> } | null>;
  messages: (projectId: string) => MessageView[];
  writesAllowed: () => boolean;
  now?: () => number;
  /** Minimum time between two digests of one project (default 30 minutes). */
  everyMs?: number;
}

export function digest(messages: MessageView[], sinceIso: string | null, nowIso: string): string | null {
  const changed = messages.filter((m) => {
    const last = [m.submittedAt, m.receivedAt, m.repliedAt, m.actionAt, m.cancelledAt].filter((x): x is string => !!x).sort().at(-1)!;
    return !sinceIso || last > sinceIso;
  });
  const ops = changed.filter((m) => !m.to.agentId.startsWith("principal:"));
  if (!ops.length) return null;
  const line = (m: MessageView) => {
    const state = isClosed(m) ? m.status : m.kind === "request" && m.actionState ? `${m.status}, action ${m.actionState}` : m.status;
    const done = m.acks.completion ? `; done${m.acks.completion.evidence ? `: ${m.acks.completion.evidence.slice(0, 160)}` : " (no evidence given)"}` : "";
    return `- \`${m.id}\` ${m.from.name} → ${m.to.name} · ${m.authority}${m.priority !== "normal" ? ` · ${m.priority}` : ""}${m.action ? ` · asks: ${m.action.slice(0, 160)}` : ""} · **${state}**${done}`;
  };
  return [
    `**aiCommander operational digest** (${sinceIso ? `${sinceIso} → ` : ""}${nowIso})`,
    "",
    "Delivered and acknowledged in aiCommander; this is the audit record only (no message bodies).",
    "",
    ...ops.slice(-40).map(line),
    ...(ops.length > 40 ? [``, `(${ops.length - 40} earlier entries in aiCommander)`] : []),
  ].join("\n");
}

export class CommsMirror {
  private entries: Entry[] = [];
  private constructor(private readonly deps: MirrorDeps) {}

  static async load(deps: MirrorDeps): Promise<CommsMirror> {
    const m = new CommsMirror(deps);
    m.entries = (await deps.files.readJson(FILE, File).catch(() => null))?.projects ?? [];
    return m;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async save(): Promise<void> {
    await this.deps.files.mutex.run("settings:comms-mirror", () => this.deps.files.writeJson(FILE, File, { schemaVersion: 1, projects: this.entries }));
  }

  get(projectId: string): (Entry & { writesAllowed: boolean }) | { enabled: false; writesAllowed: boolean } {
    const e = this.entries.find((x) => x.projectId === projectId);
    return e ? { ...e, writesAllowed: this.deps.writesAllowed() } : { enabled: false, writesAllowed: this.deps.writesAllowed() };
  }

  async set(projectId: string, issue: number, enabled: boolean, by: string): Promise<Entry> {
    if (enabled && !this.deps.writesAllowed()) throw new Error("GitHub writes are off on this server (AICOMMANDER_GITHUB_WRITES=1 turns them on)");
    const prev = this.entries.find((x) => x.projectId === projectId);
    const e: Entry = { projectId, issue, enabled, setAt: new Date(this.now()).toISOString(), setBy: by.slice(0, 120), ...(prev?.lastDigestAt && prev.issue === issue ? { lastDigestAt: prev.lastDigestAt } : {}) };
    this.entries = [...this.entries.filter((x) => x.projectId !== projectId), e];
    await this.save();
    return e;
  }

  /** One pass: a digest for each enabled project whose last one is old enough and that has changes since. */
  async tick(): Promise<Array<{ projectId: string; posted: boolean; reason?: string }>> {
    const out: Array<{ projectId: string; posted: boolean; reason?: string }> = [];
    if (!this.deps.writesAllowed()) return out;
    let changed = false;
    for (const e of this.entries.filter((x) => x.enabled)) {
      const now = this.now();
      if (e.lastDigestAt && now - Date.parse(e.lastDigestAt) < (this.deps.everyMs ?? 30 * 60_000)) continue;
      const nowIso = new Date(now).toISOString();
      const text = digest(this.deps.messages(e.projectId), e.lastDigestAt ?? null, nowIso);
      if (!text) continue;
      const gh = await this.deps.github(e.projectId).catch(() => null);
      if (!gh) {
        e.lastError = "no GitHub client for this project";
        out.push({ projectId: e.projectId, posted: false, reason: e.lastError });
        changed = true;
        continue;
      }
      const r = await gh.comment(e.issue, text);
      if (r.ok) {
        e.lastDigestAt = nowIso;
        delete e.lastError;
      } else e.lastError = `GitHub answered ${r.status}`;
      out.push(r.ok ? { projectId: e.projectId, posted: true } : { projectId: e.projectId, posted: false, reason: e.lastError ?? "failed" });
      changed = true;
    }
    if (changed) await this.save();
    return out;
  }
}
