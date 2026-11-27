import type { EventEnvelope, ProjectId, Session } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";

/*
 * Read helpers over the authoritative event logs. Everything the audit,
 * analytics and live views show is derived from these records, so there is
 * no second copy that could drift from the store.
 */

const PAGE = 5000;

async function readAll(read: (after: number) => Promise<EventEnvelope[]>): Promise<EventEnvelope[]> {
  const out: EventEnvelope[] = [];
  let after = 0;
  for (;;) {
    const page = await read(after);
    out.push(...page);
    if (page.length < PAGE) return out;
    after = page[page.length - 1]!.seq;
  }
}

export interface ProjectEvents {
  sessions: Session[];
  events: EventEnvelope[];
}

/** Every event of one project (project stream + both logs of every session), oldest first by recordedAt. */
export async function readProjectEvents(store: CommanderStore, pid: ProjectId): Promise<ProjectEvents> {
  const sessions = await store.listSessions(pid);
  const events = await readAll((after) => store.readProjectStream(pid, after, PAGE));
  for (const s of sessions) {
    events.push(...(await readAll((after) => store.readStream(pid, s.id, "events", after, PAGE))));
    events.push(...(await readAll((after) => store.readStream(pid, s.id, "messages", after, PAGE))));
  }
  events.sort((a, b) => (a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : a.id < b.id ? -1 : 1));
  return { sessions, events };
}

export function sessionOf(e: EventEnvelope): string | null {
  const m = /^session\/(ses_[0-9A-Z]+)\//.exec(e.stream);
  return m ? m[1]! : null;
}

const who = (e: EventEnvelope) => e.actor.displayName ?? e.actor.id;

/** One-line, content-free description of a store event (message text is never included). */
export function summarize(e: EventEnvelope): string {
  switch (e.type) {
    case "project.created":
      return `Project "${e.payload.name}" created by ${who(e)}`;
    case "project.updated":
      return `Project updated by ${who(e)}${e.payload.status ? ` (status ${e.payload.status})` : ""}`;
    case "session.opened":
      return `Session "${e.payload.title}" opened by ${who(e)}`;
    case "session.status_changed":
      return `Session set to ${e.payload.to} by ${who(e)}${e.payload.reason ? `: ${e.payload.reason}` : ""}`;
    case "session.closed":
      return `Session closed by ${who(e)}`;
    case "session.runtime_bound":
      return `Runtime ${e.payload.binding.runtime} bound (${e.payload.binding.state}) by ${who(e)}`;
    case "message.appended": {
      const m = e.payload.message;
      const size = m.content.type === "text" ? `${m.content.text.length} chars` : "attachment";
      return `${m.kind} message from ${who(e)} (${size})`;
    }
    case "message.delivery_changed":
      return `Delivery ${e.payload.to}${e.payload.detail ? `: ${e.payload.detail}` : ""}`;
    case "operation.intent":
      return `Operation ${e.payload.action} started by ${who(e)}`;
    case "operation.result":
      return `Operation ${e.payload.outcome}${e.payload.detail ? `: ${e.payload.detail}` : ""}`;
  }
}

export function outcomeOf(e: EventEnvelope): "succeeded" | "failed" | "unknown" | null {
  if (e.type === "operation.result") return e.payload.outcome;
  if (e.type === "message.delivery_changed") return e.payload.to === "failed" ? "failed" : e.payload.to === "unknown" ? "unknown" : null;
  return null;
}
