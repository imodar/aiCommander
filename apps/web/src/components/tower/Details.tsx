import type { EvidenceRef, TowerEvidenceFile, TowerPullDetail, TowerTaskDetail } from "@aicommander/contracts";
import { useCallback, useState } from "react";
import { towerApi } from "../../api/tower";
import { useNow } from "../../lib/hooks";
import { Drawer } from "../Drawer";
import { KV } from "../OpsKit";
import { Badge, Button, type Tone } from "../ui";
import { ChecksCell } from "./Pulls";
import { TimeInState } from "./Tasks";
import { DurationBar, DurationLegend, Empty, age, dateTime, linkBtn, Markdown, PullStateBadge, pullTone, rel, stateTone, taskTone, TaskStateBadge, tdClass, thClass, usePlainLoad } from "./shared";

const verdictTone = (v: string | null): Tone => (!v ? "warning" : /pass|approve|accept|ok|go\b|lgtm|merge/i.test(v) && !/no-?go|not/i.test(v) ? "success" : /fail|reject|block|no-?go|changes/i.test(v) ? "error" : "warning");

function EvidenceList({ list, onOpen }: { list: EvidenceRef[]; onOpen: (path: string) => void }) {
  if (list.length === 0) return <Empty>No evidence files reference this.</Empty>;
  return (
    <ul className="flex flex-col gap-gutter-xs">
      {list.map((e) => (
        <li key={e.path} className="flex flex-wrap items-center gap-gutter-xs">
          <Badge tone="neutral">{e.kind}</Badge>
          <button type="button" className={`${linkBtn} font-mono break-all`} onClick={() => onOpen(e.path)}>
            {e.path}
          </button>
          <span className="font-label text-label-sm text-on-surface-variant">
            {[e.date ? e.date.slice(0, 10) : "date Unknown", e.pr !== null ? `PR #${e.pr}` : null, e.sha ? `sha ${e.sha.slice(0, 7)}` : null].filter(Boolean).join(" · ")}
          </span>
        </li>
      ))}
    </ul>
  );
}

function EvidenceView({ projectId, path, onBack }: { projectId: string; path: string; onBack: () => void }) {
  const [load, reload] = usePlainLoad<TowerEvidenceFile>((s) => towerApi.evidence(projectId, path, s), [projectId, path]);
  const f = load.data;
  return (
    <section className="flex flex-col gap-gutter-sm" aria-label="Evidence file">
      <div className="flex flex-wrap items-center gap-gutter-sm">
        <button type="button" className={linkBtn} onClick={onBack}>
          ← Back
        </button>
        <span className="font-mono text-mono-sm break-all">{path}</span>
      </div>
      {load.state === "loading" && <Empty>Loading the evidence file…</Empty>}
      {load.error && (
        <p className="text-error">
          Could not read the file: {load.error.message}{" "}
          <button type="button" className={linkBtn} onClick={reload}>
            Retry
          </button>
        </p>
      )}
      {f && (
        <>
          <div className="flex flex-wrap items-center gap-gutter-xs">
            {f.gateLine ? (
              <>
                <Badge tone={verdictTone(f.gateLine.verdict)} dot>
                  verdict: {f.gateLine.verdict ?? "Unknown"}
                </Badge>
                <span className="font-label text-label-sm text-on-surface-variant">
                  {[
                    f.gateLine.pr !== null ? `PR #${f.gateLine.pr}` : null,
                    f.gateLine.task ? `task ${f.gateLine.task}` : null,
                    f.gateLine.reviewed ? `reviewed ${f.gateLine.reviewed.slice(0, 7)}` : null,
                    `P0 ${f.gateLine.p0 ?? "Unknown"}`,
                    `P1 ${f.gateLine.p1 ?? "Unknown"}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </>
            ) : (
              <Badge tone="neutral">no gate line</Badge>
            )}
            <span className="font-label text-label-sm text-on-surface-variant">ref {f.ref}</span>
            <a href={f.url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline font-label text-label-md">
              GitHub
            </a>
          </div>
          {f.truncated && <p className="text-warning font-label text-label-sm">The file is long: only its beginning is shown.</p>}
          <Markdown src={f.text} />
        </>
      )}
    </section>
  );
}

function Timeline({ items }: { items: Array<{ state: string; at: string; source?: string; tone: Tone }> }) {
  if (items.length === 0) return <Empty>No state change observed yet.</Empty>;
  return (
    <ol className="flex flex-col gap-gutter-xs border-s border-outline-variant ps-gutter-sm">
      {items.map((h, i) => (
        <li key={i} className="flex flex-wrap items-center gap-gutter-xs">
          <Badge tone={h.tone} dot>
            {h.state}
          </Badge>
          <span className="font-label text-label-sm text-on-surface-variant">
            {dateTime(h.at)}
            {h.source ? ` · ${h.source}` : ""}
          </span>
        </li>
      ))}
    </ol>
  );
}

const H3 = ({ children }: { children: string }) => <h3 className="font-title text-title-sm">{children}</h3>;

export function TaskDrawer({ projectId, taskId, onClose, onOpenPull }: { projectId: string; taskId: string; onClose: () => void; onOpenPull: (n: number) => void }) {
  const now = useNow(30_000);
  const [load, reload] = usePlainLoad<TowerTaskDetail>(useCallback((s: AbortSignal) => towerApi.task(projectId, taskId, s), [projectId, taskId]), [projectId, taskId]);
  const [evidence, setEvidence] = useState<string | null>(null);
  const d = load.data;
  const t = d?.task;
  return (
    <Drawer title={t ? `${t.id} · ${t.title}` : `Task ${taskId}`} onClose={onClose} wide>
      {load.state === "loading" && <Empty>Loading the task…</Empty>}
      {load.error && (
        <p className="text-error">
          Could not load the task: {load.error.message}{" "}
          <button type="button" className={linkBtn} onClick={reload}>
            Retry
          </button>
        </p>
      )}
      {evidence && <EvidenceView projectId={projectId} path={evidence} onBack={() => setEvidence(null)} />}
      {d && t && !evidence && (
        <>
          <div className="flex flex-wrap items-center gap-gutter-xs">
            <TaskStateBadge state={t.state} source={t.stateSource} confidence={t.stateConfidence} since={t.stateSince} />
            <span className="font-label text-label-sm text-on-surface-variant">
              {t.stateSource} · {t.stateConfidence} · in state <TimeInState since={t.stateSince} now={now} />
            </span>
            {t.conflict && <Badge tone="warning">conflict: {t.conflict}</Badge>}
            {t.blockReason && <Badge tone="error">blocked: {t.blockReason}</Badge>}
            <a href={d.url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline font-label text-label-md">
              Task file on GitHub
            </a>
          </div>
          <KV
            rows={[
              ["File says", `${t.declared.status ?? "no status"}${t.declared.comment ? ` (${t.declared.comment})` : ""}`],
              ["Phase", t.phase ?? "–"],
              ["Module", t.module ?? "–"],
              ["Work package", t.workPackage ?? "–"],
              ["Agent / coder", [t.agent, t.coder].filter(Boolean).join(" / ") || "–"],
              ["Lane", t.lane ?? "–"],
              ["Branch", t.branch ?? "–"],
              ["Depends on", t.dependsOn.length ? `${t.dependsOn.join(", ")}${t.waitingOn.length ? ` (waiting on ${t.waitingOn.join(", ")})` : " (all done)"}` : "–"],
              ["Last activity", rel(t.lastActivityAt, now)],
              ["Path", t.path],
            ]}
          />
          <H3>Task file</H3>
          {d.body ? <Markdown src={d.body} /> : <Empty>The task file's text could not be read.</Empty>}
          <H3>Pull requests</H3>
          {d.pulls.length === 0 ? (
            <Empty>No pull request linked.</Empty>
          ) : (
            <ul className="flex flex-col gap-gutter-xs">
              {d.pulls.map((p) => (
                <li key={p.number} className="flex flex-wrap items-center gap-gutter-xs">
                  <button type="button" className={linkBtn} onClick={() => onOpenPull(p.number)}>
                    #{p.number}
                  </button>
                  <PullStateBadge state={p.state} />
                  <span>{p.title}</span>
                </li>
              ))}
            </ul>
          )}
          <H3>Evidence</H3>
          <EvidenceList list={d.evidence} onOpen={setEvidence} />
          <H3>Lane rounds</H3>
          {d.laneRounds.length === 0 ? (
            <Empty>No GLM lane round for this task.</Empty>
          ) : (
            <table className="w-full">
              <thead>
                <tr>
                  <th className={thClass}>Round</th>
                  <th className={thClass}>State</th>
                  <th className={thClass}>Branch</th>
                  <th className={thClass}>Started</th>
                  <th className={thClass}>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {d.laneRounds.map((r) => (
                  <tr key={r.id} className="border-t border-outline-variant">
                    <td className={`${tdClass} font-mono`}>{r.id}</td>
                    <td className={tdClass}>
                      <Badge tone={stateTone(r.state)} dot>
                        {r.state}
                      </Badge>
                    </td>
                    <td className={`${tdClass} font-mono`}>{r.branch ?? "–"}</td>
                    <td className={tdClass}>{rel(r.startedAt, now)}</td>
                    <td className={tdClass}>
                      {r.outcome ?? "–"}
                      {r.outcomeAt && <div className="text-on-surface-variant">{rel(r.outcomeAt, now)}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <H3>State history</H3>
          <Timeline items={d.history.map((h) => ({ state: h.state, at: h.at, source: h.source, tone: taskTone[h.state] }))} />
        </>
      )}
    </Drawer>
  );
}

export function PullDrawer({ projectId, number, onClose, onOpenTask }: { projectId: string; number: number; onClose: () => void; onOpenTask: (id: string) => void }) {
  const now = useNow(30_000);
  const [load, reload] = usePlainLoad<TowerPullDetail>(useCallback((s: AbortSignal) => towerApi.pull(projectId, number, s), [projectId, number]), [projectId, number]);
  const [evidence, setEvidence] = useState<string | null>(null);
  const d = load.data;
  const p = d?.pull;
  return (
    <Drawer title={p ? `#${p.number} · ${p.title}` : `Pull request #${number}`} onClose={onClose} wide>
      {load.state === "loading" && <Empty>Loading the pull request…</Empty>}
      {load.error && (
        <p className="text-error">
          Could not load the pull request: {load.error.message}{" "}
          <button type="button" className={linkBtn} onClick={reload}>
            Retry
          </button>
        </p>
      )}
      {evidence && <EvidenceView projectId={projectId} path={evidence} onBack={() => setEvidence(null)} />}
      {d && p && !evidence && (
        <>
          <div className="flex flex-wrap items-center gap-gutter-xs">
            <PullStateBadge state={p.state} />
            {p.stateSince && <span className="font-label text-label-sm text-on-surface-variant">since {rel(p.stateSince, now)}</span>}
            <a href={p.url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline font-label text-label-md">
              Open on GitHub
            </a>
            {p.task && (
              <button type="button" className={linkBtn} onClick={() => onOpenTask(p.task!.id)}>
                Task {p.task.id}
              </button>
            )}
          </div>
          {p.blockers.length > 0 && (
            <ul className="flex flex-wrap gap-gutter-xs">
              {p.blockers.map((b) => (
                <li key={b}>
                  <Badge tone="error">{b}</Badge>
                </li>
              ))}
            </ul>
          )}
          <KV
            rows={[
              ["Author", p.author],
              ["Branch", `${p.headRef} → ${p.baseRef} (${p.headSha.slice(0, 7)})`],
              ["Created", dateTime(p.createdAt)],
              ["Updated", rel(p.updatedAt, now)],
              ["Merged / closed", p.mergedAt ? `merged ${dateTime(p.mergedAt)}` : p.closedAt ? `closed ${dateTime(p.closedAt)}` : "open"],
              ["Mergeable", `${p.mergeable === null ? "Unknown" : p.mergeable ? "yes" : "no"}${p.mergeableState ? ` (${p.mergeableState})` : ""}`],
              ["Gate", p.gate ? `${p.gate.name}: ${p.gate.state}${p.gate.description ? ` (${p.gate.description})` : ""}` : "no gate"],
              ["Builder", p.builder ?? "Unknown"],
              ["Live activity", p.activity ? `${p.activity.agent}: ${p.activity.state} (${rel(p.activity.at, now)}, ${p.activity.source})` : "none observed"],
              ["Labels", p.labels.join(", ") || "–"],
              ["Details read", rel(p.detailAt, now)],
            ]}
          />
          <H3>Time spent</H3>
          <DurationLegend />
          <DurationBar durations={p.durations} watchedSince={p.watchedSince} />
          <p className="font-label text-label-sm text-on-surface-variant">
            {p.watchedSince ? `Commander watched it since ${dateTime(p.watchedSince)}; time before that is unknown and not counted.` : "Since when it is watched is unknown."}
          </p>
          {p.durations.length > 0 && (
            <ul className="font-label text-label-sm flex flex-col gap-0.5">
              {p.durations.map((x, i) => (
                <li key={i}>
                  {x.state} ({x.category}): {age(x.ms)}
                  {x.open ? " · still running" : ""}
                </li>
              ))}
            </ul>
          )}
          <H3>Checks</H3>
          <ChecksCell p={p} />
          {d.checks.length > 0 && (
            <ul className="flex flex-col gap-0.5">
              {d.checks.map((c) => (
                <li key={c.name} className="flex flex-wrap items-center gap-gutter-xs">
                  <Badge tone={stateTone(c.conclusion ?? c.status)} dot>
                    {c.conclusion ?? c.status}
                  </Badge>
                  {c.url ? (
                    <a href={c.url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
                      {c.name}
                    </a>
                  ) : (
                    <span>{c.name}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          <H3>Reviews</H3>
          {d.reviews.length === 0 ? (
            <Empty>No review yet.</Empty>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {d.reviews.map((r, i) => (
                <li key={i} className="flex flex-wrap items-center gap-gutter-xs">
                  <Badge tone={stateTone(r.state === "APPROVED" ? "passed" : r.state === "CHANGES_REQUESTED" ? "blocked" : r.state)} dot>
                    {r.state}
                  </Badge>
                  <span>{r.author}</span>
                  <span className="font-label text-label-sm text-on-surface-variant">
                    {rel(r.at, now)} · {r.onHead ? "on the current head" : "on an older commit"}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <H3>State history</H3>
          <Timeline items={d.history.map((h) => ({ state: h.state, at: h.at, tone: pullTone[h.state] }))} />
          <H3>Evidence</H3>
          <EvidenceList list={d.evidence} onOpen={setEvidence} />
          <div>
            <Button onClick={reload}>Refresh</Button>
          </div>
        </>
      )}
    </Drawer>
  );
}
