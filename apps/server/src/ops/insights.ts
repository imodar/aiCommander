import { statfs } from "node:fs/promises";
import os from "node:os";
import type { EventEnvelope, HostActivity, LiveFeedItem, Project, ProjectAnalytics, ProjectId, ProjectLive } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import type { InfraView } from "./endpoints";
import { readProjectEvents, summarize } from "./events";

/*
 * Analytics and live activity, computed on request from the event logs.
 * Only what the events actually record is counted. The observer (observe/)
 * shows what runs now and measures the waits it can see (message delivery,
 * incident recovery, sampled CI, GLM queue); everything else is listed as
 * not observable instead of being estimated.
 */

const DAY = 86_400_000;

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}

export async function projectAnalytics(store: CommanderStore, pid: ProjectId, days: number, now = Date.now()): Promise<ProjectAnalytics> {
  const { sessions, events } = await readProjectEvents(store, pid);
  const end = now;
  const startDay = Math.floor(end / DAY) * DAY - (days - 1) * DAY;
  const inWindow = events.filter((e) => Date.parse(e.recordedAt) >= startDay && Date.parse(e.recordedAt) <= end);

  const daily = Array.from({ length: days }, (_, i) => ({
    day: new Date(startDay + i * DAY).toISOString().slice(0, 10),
    messages: 0,
    events: 0,
    operations: 0,
    byActorKind: {} as Record<string, number>,
  }));
  const actors = new Map<string, ProjectAnalytics["actors"][number]>();
  const hours = new Array<number>(24).fill(0);
  const opsByOutcome: Record<string, number> = {};
  let messages = 0;
  let operations = 0;
  let deliveryFailures = 0;

  for (const e of inWindow) {
    const t = Date.parse(e.recordedAt);
    const d = daily[Math.floor((t - startDay) / DAY)];
    if (d) d.events++;
    hours[new Date(t).getUTCHours()]!++;
    const key = `${e.actor.kind}:${e.actor.id}`;
    const a = actors.get(key) ?? { actor: e.actor, messages: 0, events: 0, lastAt: e.recordedAt };
    a.events++;
    a.lastAt = e.recordedAt;
    if (e.type === "message.appended") {
      messages++;
      a.messages++;
      if (d) {
        d.messages++;
        d.byActorKind[e.actor.kind] = (d.byActorKind[e.actor.kind] ?? 0) + 1;
      }
    }
    if (e.type === "operation.intent") {
      operations++;
      if (d) d.operations++;
    }
    if (e.type === "message.delivery_changed" && e.payload.to === "failed") deliveryFailures++;
    actors.set(key, a);
  }

  // Operation outcomes and durations over the whole history of operations started in the window.
  const intents = new Map<string, number>();
  const durations: number[] = [];
  const resolved = new Set<string>();
  for (const e of events) {
    if (e.type === "operation.intent" && Date.parse(e.recordedAt) >= startDay) intents.set(e.payload.operationId, Date.parse(e.occurredAt));
    if (e.type === "operation.result" && intents.has(e.payload.operationId)) {
      opsByOutcome[e.payload.outcome] = (opsByOutcome[e.payload.outcome] ?? 0) + 1;
      resolved.add(e.payload.operationId);
      durations.push(Math.max(0, Date.parse(e.occurredAt) - intents.get(e.payload.operationId)!));
    }
  }
  const pending = [...intents.keys()].filter((k) => !resolved.has(k)).length;
  if (pending) opsByOutcome.pending = pending;
  durations.sort((x, y) => x - y);

  const byStatus: Record<string, number> = {};
  for (const s of sessions) byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
  const maxHour = Math.max(...hours);

  return {
    from: new Date(startDay).toISOString(),
    to: new Date(end).toISOString(),
    days,
    totals: { events: inWindow.length, messages, sessions: sessions.length, sessionsByStatus: byStatus, operations, operationsByOutcome: opsByOutcome, deliveryFailures },
    daily,
    actors: [...actors.values()].sort((x, y) => y.events - x.events).slice(0, 20),
    operationDurations: { count: durations.length, p50Ms: percentile(durations, 50), p90Ms: percentile(durations, 90), maxMs: durations.length ? durations[durations.length - 1]! : null },
    busiestHourUtc: maxHour > 0 ? hours.indexOf(maxHour) : null,
    // What runs now and the measurable waits come from the observer (observe/), not from these event logs.
    notObservable: [
      "Concurrent execution history: the observer shows which agents run now (Observe: agents), but keeps no samples, so past concurrency is not counted",
      "Review wait and gate wait: PR reviews, branch protection and required checks are not read",
      "Approval and capacity wait: not recorded (message delivery latency, incident recovery time, sampled CI wait and GLM queue wait are in Observe: metrics)",
      "Verified outcomes and rework (needs linked task, review and CI evidence)",
      "Token usage and cost per provider",
    ],
  };
}

function feedItem(e: EventEnvelope, project: Pick<Project, "id" | "name">): LiveFeedItem {
  return { id: e.id, at: e.recordedAt, projectId: project.id, projectName: project.name, type: e.type, stream: e.stream, seq: e.seq, actor: e.actor, summary: summarize(e) };
}

export async function projectLive(store: CommanderStore, project: Project, limit = 100): Promise<ProjectLive> {
  const { sessions, events } = await readProjectEvents(store, project.id);
  const runtimes: ProjectLive["runtimes"] = [];
  for (const s of sessions) for (const b of s.runtimeBindings) runtimes.push({ sessionId: s.id, sessionTitle: s.title, runtime: b.runtime, nativeSessionId: b.nativeSessionId, state: b.state, boundAt: b.boundAt });
  const counts = { open: 0, paused: 0, archived: 0, closed: 0 };
  for (const s of sessions) counts[s.status]++;
  const unresolved = await store.unresolvedOperations(project.id);
  return {
    recent: events.slice(-limit).reverse().map((e) => feedItem(e, project)),
    runtimes,
    unresolvedOperations: unresolved.length,
    sessions: counts,
    lastEventAt: events.at(-1)?.recordedAt ?? null,
  };
}

export async function hostActivity(store: CommanderStore, opts: { dataRoot: string; writePaused: boolean; infra: InfraView | null; recentLimit?: number }): Promise<HostActivity> {
  const fs = await statfs(opts.dataRoot).catch(() => null);
  const mem = process.memoryUsage();
  const load = os.loadavg();
  const recent: LiveFeedItem[] = [];
  for (const p of await store.listProjects()) {
    const { events } = await readProjectEvents(store, p.id);
    for (const e of events.slice(-(opts.recentLimit ?? 50))) recent.push(feedItem(e, p));
  }
  recent.sort((a, b) => (a.at < b.at ? 1 : -1));
  const servers = opts.infra?.listServers().data ?? [];
  return {
    host: {
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()}`,
      uptimeSeconds: Math.round(os.uptime()),
      // Windows reports zeros for load average: that is "unknown", not idle.
      loadAverage: process.platform === "win32" ? null : [load[0]!, load[1]!, load[2]!],
      cpus: os.cpus().length,
      memoryTotalBytes: os.totalmem(),
      memoryFreeBytes: os.freemem(),
    },
    process: { pid: process.pid, uptimeSeconds: Math.round(process.uptime()), rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, node: process.version },
    disk: { path: opts.dataRoot, freeBytes: fs ? fs.bavail * fs.bsize : null, totalBytes: fs ? fs.blocks * fs.bsize : null },
    writePaused: opts.writePaused,
    monitoring: { enabled: Boolean(opts.infra), servers: servers.map((s) => ({ id: s.id, displayName: s.displayName, reachable: s.reachable, lastSeenAt: s.lastSeenAt })) },
    recent: recent.slice(0, opts.recentLimit ?? 50),
  };
}
