import type { TowerAgent, TowerCapacitySample, TowerLane, TowerSection } from "@aicommander/contracts";
import { Fragment, useState } from "react";
import { Link } from "react-router-dom";
import { KV, Panel } from "../OpsKit";
import { Badge } from "../ui";
import { Empty, FreshBadge, linkBtn, n, rel, SourcedText, stateTone, tdClass, thClass } from "./shared";

export const isActiveAgent = (a: TowerAgent) => a.activity === "active";
const hasSubagents = (a: TowerAgent, all: TowerAgent[]) => (a.hooks?.subagentsRunning.length ?? 0) > 0 || all.some((c) => c.parent === a.key);

export function AgentsTab({
  agents,
  lane,
  filter,
  set,
  projectId,
  openTask,
  openPull,
  now,
  sections,
  generatedAt,
}: {
  generatedAt: string;
  agents: TowerAgent[];
  lane: TowerLane | null;
  filter: string;
  set: (patch: Record<string, string | null>) => void;
  projectId: string;
  openTask: (id: string) => void;
  openPull: (n: number) => void;
  now: number;
  sections: { agents: TowerSection; lane: TowerSection };
}) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const keys = new Set(agents.map((a) => a.key));
  const top = agents.filter((a) => !a.parent || !keys.has(a.parent));
  const shown = top.filter((a) => (filter === "active" ? isActiveAgent(a) || agents.some((c) => c.parent === a.key && isActiveAgent(c)) : filter === "subagents" ? hasSubagents(a, agents) : true));
  const toggle = (k: string) => setOpen((s) => (s.has(k) ? new Set([...s].filter((x) => x !== k)) : new Set([...s, k])));
  const sessions = `/p/${encodeURIComponent(projectId)}/sessions`;

  return (
    <div className="flex flex-col gap-gutter-md">
      <Panel
        title="Agents"
        actions={
          <div role="group" aria-label="Filter agents" className="flex gap-gutter-xs">
            {[
              ["", "All"],
              ["active", "Active"],
              ["subagents", "With subagents"],
            ].map(([v, l]) => (
              <button
                key={v}
                type="button"
                aria-pressed={filter === v}
                onClick={() => set({ afilter: v || null })}
                className={`px-gutter-sm py-0.5 rounded-full font-label text-label-sm ${filter === v ? "bg-primary text-on-primary" : "bg-surface-container text-on-surface-variant"}`}
              >
                {l}
              </button>
            ))}
          </div>
        }
      >
        {sections.agents.error && <p className="font-body text-body-sm text-error">{sections.agents.error}</p>}
        {shown.length === 0 ? (
          <Empty>{agents.length === 0 ? "No agent observed in this project." : "No agent matches."}</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full font-body text-body-sm">
              <thead>
                <tr>
                  <th className={thClass}>Agent</th>
                  <th className={thClass}>Role</th>
                  <th className={thClass}>Runtime</th>
                  <th className={thClass}>Model / account</th>
                  <th className={thClass}>State</th>
                  <th className={thClass}>Working on</th>
                  <th className={thClass}>Heartbeat</th>
                  <th className={thClass}>Activity</th>
                  <th className={thClass}>Hooks</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((a) => {
                  const children = agents.filter((c) => c.parent === a.key);
                  const expandable = children.length > 0 || (a.hooks?.subagentsRunning.length ?? 0) > 0;
                  const expanded = open.has(a.key);
                  return (
                    <Fragment key={a.key}>
                      <AgentRow a={a} now={now} sessions={sessions} openTask={openTask} openPull={openPull} expandable={expandable} expanded={expanded} onToggle={() => toggle(a.key)} />
                      {expanded && (
                        <>
                          {children.map((c) => (
                            <AgentRow key={c.key} a={c} now={now} sessions={sessions} openTask={openTask} openPull={openPull} child />
                          ))}
                          {(a.hooks?.subagentsRunning.length ?? 0) > 0 && (
                            <tr className="bg-surface-container-low">
                              <td className={`${tdClass} ps-gutter-lg`} colSpan={9}>
                                <span className="font-label text-label-sm text-on-surface-variant">Subagents running (from hooks): </span>
                                {a.hooks!.subagentsRunning.map((s) => (
                                  <Badge key={s} tone="primary" dot>
                                    {s}
                                  </Badge>
                                ))}
                              </td>
                            </tr>
                          )}
                        </>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <LaneCard lane={lane} section={sections.lane} now={now} end={Date.parse(generatedAt) || now} />
    </div>
  );
}

function AgentRow({
  a,
  now,
  sessions,
  openTask,
  openPull,
  child,
  expandable,
  expanded,
  onToggle,
}: {
  a: TowerAgent;
  now: number;
  sessions: string;
  openTask: (id: string) => void;
  openPull: (n: number) => void;
  child?: boolean;
  expandable?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  const h = a.hooks;
  return (
    <tr className={`border-t border-outline-variant ${child ? "bg-surface-container-low" : ""}`} data-testid="agent-row">
      <td className={`${tdClass} ${child ? "ps-gutter-lg" : ""} min-w-40`}>
        <div className="flex items-center gap-gutter-xs">
          {expandable && (
            <button type="button" className={linkBtn} aria-expanded={expanded} aria-label={`${expanded ? "Hide" : "Show"} subagents of ${a.name}`} onClick={onToggle}>
              {expanded ? "▾" : "▸"}
            </button>
          )}
          <span className="font-semibold">{a.name}</span>
        </div>
        <div className="font-label text-label-sm text-on-surface-variant">
          {a.kind}
          {a.kind === "session" && (
            <>
              {" · "}
              <Link to={sessions} className="text-primary hover:underline">
                sessions
              </Link>
            </>
          )}
        </div>
      </td>
      <td className={tdClass}>{a.role ?? <span className="text-on-surface-variant">Unknown</span>}</td>
      <td className={tdClass}>{a.runtime}</td>
      <td className={tdClass}>
        {a.model ?? <span className="text-on-surface-variant">Unknown</span>}
        <div className="font-label text-label-sm text-on-surface-variant">{a.account ?? "account Unknown"}</div>
      </td>
      <td className={tdClass}>
        <span className="flex flex-wrap gap-gutter-xs">
          <Badge tone={stateTone(a.state)} dot>
            {a.state}
          </Badge>
          <FreshBadge f={a.freshness} />
        </span>
        {a.waitReason && <div className="font-label text-label-sm text-on-surface-variant">{a.waitReason}</div>}
        {h?.permissionWaiting && (
          <div className="font-label text-label-sm text-error">
            permission waiting {rel(h.permissionWaiting.since, now)}
            {h.permissionWaiting.for ? `: ${h.permissionWaiting.for}` : ""}
          </div>
        )}
      </td>
      <td className={tdClass}>
        {a.task ? (
          <button type="button" className={`${linkBtn} font-mono`} onClick={() => openTask(a.task!)}>
            {a.task}
          </button>
        ) : null}
        {a.branch && <div className="font-mono text-mono-sm">{a.branch}</div>}
        {a.pr !== null && (
          <button type="button" className={linkBtn} onClick={() => openPull(a.pr!)}>
            #{a.pr}
          </button>
        )}
        {!a.task && !a.branch && a.pr === null && <span className="text-on-surface-variant">–</span>}
      </td>
      <td className={`${tdClass} whitespace-nowrap`}>{rel(a.lastHeartbeatAt, now)}</td>
      <td className={`${tdClass} whitespace-nowrap`}>{rel(a.lastActivityAt, now)}</td>
      <td className={tdClass}>
        {h ? (
          <div className="font-label text-label-sm flex flex-col gap-0.5">
            <span title={h.subagentsRunning.join(", ") || undefined}>
              {h.subagentsRunning.length} subagent(s) running · {h.subagentsDone} done
            </span>
            <span className="text-on-surface-variant">
              {h.lastEvent} {rel(h.lastEventAt, now)}
            </span>
          </div>
        ) : (
          <span className="text-on-surface-variant">no hooks</span>
        )}
      </td>
    </tr>
  );
}

type Pt = { t: number; v: number };
function runsOf(samples: TowerCapacitySample[], key: "occupied" | "configured", gapMs: number): Pt[][] {
  const out: Pt[][] = [];
  let cur: Pt[] = [];
  for (const s of samples) {
    const v = s[key];
    const t = Date.parse(s.at);
    if (v === null || Number.isNaN(t)) {
      if (cur.length) out.push(cur);
      cur = [];
      continue;
    }
    const last = cur[cur.length - 1];
    if (last && t - last.t > gapMs) {
      out.push(cur);
      cur = [];
    }
    cur.push({ t, v });
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Occupied vs configured slots over the window. Stretches without samples are left blank (unknown), never drawn as zero. */
export function UtilizationChart({ lane, end }: { lane: TowerLane; end: number }) {
  const samples = [...lane.utilization.samples].sort((a, b) => a.at.localeCompare(b.at));
  const W = 720;
  const H = 140;
  const pad = 4;
  const u = lane.utilization;
  end = Date.parse(u.windowEnd) || end;
  const start = Date.parse(u.windowStart) || end - u.windowHours * 3_600_000;
  // A gap longer than 2.5 sample intervals has no observation: drawn blank (unknown), never as zero.
  const gapMs = 2.5 * u.sampleEveryMs * Math.max(1, u.sampleStepMinutes);
  const max = Math.max(1, ...samples.flatMap((s) => [s.configured ?? 0, s.occupied ?? 0]));
  const x = (t: number) => pad + ((Math.min(end, Math.max(start, t)) - start) / Math.max(1, end - start)) * (W - 2 * pad);
  const y = (v: number) => H - pad - (v / max) * (H - 2 * pad);
  const step = (run: Pt[]) => {
    let d = `M${x(run[0]!.t)},${y(run[0]!.v)}`;
    for (let i = 1; i < run.length; i++) d += ` H${x(run[i]!.t)} V${y(run[i]!.v)}`;
    return d + ` H${x(run[run.length - 1]!.t + 60_000)}`;
  };
  const occ = runsOf(samples, "occupied", gapMs);
  const conf = runsOf(samples, "configured", gapMs);
  const label = `Lane utilization over ${lane.utilization.windowHours} hours: ${samples.length} samples, ${lane.utilization.observedMinutes} observed minutes. Blank stretches have no samples (unknown).`;
  if (samples.length === 0) return <Empty>No utilization samples in this window: utilization is Unknown.</Empty>;
  return (
    <figure className="flex flex-col gap-gutter-xs">
      <svg role="img" aria-label={label} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-36 rounded bg-surface-container-low">
        {occ.map((r, i) => (
          <path key={`a${i}`} d={`${step(r)} V${y(0)} H${x(r[0]!.t)} Z`} className="fill-primary/25" />
        ))}
        {occ.map((r, i) => (
          <path key={`o${i}`} d={step(r)} className="stroke-primary fill-none" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        ))}
        {conf.map((r, i) => (
          <path key={`c${i}`} d={step(r)} className="stroke-on-surface-variant fill-none" strokeWidth={1} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
        ))}
      </svg>
      <figcaption className="flex flex-wrap justify-between gap-gutter-sm font-label text-label-sm text-on-surface-variant">
        <span>{new Date(start).toLocaleString()}</span>
        <span className="flex flex-wrap gap-gutter-sm">
          <span className="flex items-center gap-gutter-xs">
            <span className="w-3 h-1.5 bg-primary" aria-hidden="true" /> occupied
          </span>
          <span className="flex items-center gap-gutter-xs">
            <span className="w-3 border-t border-dashed border-on-surface-variant" aria-hidden="true" /> configured (max {max})
          </span>
          <span>blank = no samples (unknown)</span>
        </span>
        <span>{new Date(end).toLocaleString()}</span>
      </figcaption>
    </figure>
  );
}

function LaneCard({ lane, section, now, end }: { lane: TowerLane | null; section: TowerSection; now: number; end: number }) {
  if (!lane)
    return (
      <Panel title="GLM lane">
        <Empty>{section.error ? `Not readable: ${section.error}` : "No GLM lane is observed for this project."}</Empty>
      </Panel>
    );
  const u = lane.utilization;
  return (
    <Panel
      title={`GLM lane: ${lane.name}`}
      actions={
        <span className="flex items-center gap-gutter-xs">
          <Badge tone={lane.alive === null ? "warning" : lane.alive ? "primary" : "error"} dot>
            {lane.alive === null ? "alive Unknown" : lane.alive ? "alive" : "heartbeat lost"}
          </Badge>
          <span className="font-label text-label-sm text-on-surface-variant">heartbeat {rel(lane.heartbeatAt, now)}</span>
        </span>
      }
    >
      {section.error && <p className="font-body text-body-sm text-error">{section.error}</p>}
      <div className="grid gap-gutter-sm grid-cols-2 sm:grid-cols-4 lg:grid-cols-8" aria-label="Lane slots">
        {(
          [
            ["Configured", <SourcedText s={lane.configured} />],
            ["Available", <SourcedText s={lane.available} />],
            ["Occupied", n(lane.occupied)],
            ["Productive", n(lane.productive)],
            ["Idle", n(lane.idle)],
            ["Queued", n(lane.queued)],
            ["Rate-limited", <SourcedText s={lane.rateLimited} />],
            ["Ready, eligible", n(lane.readyEligible)],
          ] as const
        ).map(([k, v]) => (
          <div key={k} className="rounded bg-surface-container-low p-gutter-sm min-w-0">
            <div className="font-label text-label-sm text-on-surface-variant">{k}</div>
            <div className={`font-headline text-title-lg tabular-nums ${v === "Unknown" ? "text-on-surface-variant" : ""}`}>{v}</div>
          </div>
        ))}
      </div>
      {lane.idleReasons.length > 0 && (
        <div className="flex flex-wrap items-center gap-gutter-xs font-body text-body-sm">
          <span className="text-on-surface-variant">Why slots are idle:</span>
          {lane.idleReasons.map((r) => (
            <Badge key={r} tone="tertiary">
              {r}
            </Badge>
          ))}
        </div>
      )}
      <UtilizationChart lane={lane} end={Math.max(end, lastSample(lane))} />
      <KV
        rows={[
          ["Observed", `${u.observedMinutes} of ${u.windowHours * 60} minutes in the window`],
          ["Slot-minutes used", n(u.slotMinutesUsed)],
          ["Slot-minutes idle", n(u.slotMinutesIdle)],
          ["Idle with ready work", n(u.slotMinutesIdleWithWork)],
        ]}
      />
    </Panel>
  );
}

const lastSample = (lane: TowerLane) => lane.utilization.samples.reduce((m, s) => Math.max(m, Date.parse(s.at) || 0), 0);
