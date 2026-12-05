import type { TowerPull, TowerPullState } from "@aicommander/contracts";
import { Panel } from "../OpsKit";
import { Badge } from "../ui";
import { DurationBar, DurationLegend, Empty, linkBtn, PullStateBadge, rel, selectClass, stateTone, tdClass, thClass } from "./shared";

const PULL_STATES: TowerPullState[] = ["draft", "ci-running", "ci-failed", "changes-requested", "review-pending", "gate-failed", "conflict", "merge-blocked", "merge-ready", "merged", "closed", "unknown"];

export const isOpen = (p: TowerPull) => !p.mergedAt && !p.closedAt && p.state !== "merged" && p.state !== "closed";

export function filterPulls(pulls: TowerPull[], view: "open" | "closed", state: string): TowerPull[] {
  return pulls
    .filter((p) => (view === "open" ? isOpen(p) : !isOpen(p)))
    .filter((p) => !state || (state === "blocked" ? p.blockers.length > 0 : p.state === state))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function ChecksCell({ p }: { p: TowerPull }) {
  const c = p.checks;
  if (!c) return <span className="text-on-surface-variant">Unknown</span>;
  if (c.total === 0) return <span className="text-on-surface-variant">no checks</span>;
  return (
    <div className="flex flex-col gap-0.5">
      <span className="flex flex-wrap gap-gutter-xs">
        {c.failed > 0 && <Badge tone="error">{c.failed} failed</Badge>}
        {c.pending > 0 && <Badge tone="primary">{c.pending} pending</Badge>}
        <Badge tone={c.failed ? "neutral" : "success"}>{c.passed} passed</Badge>
      </span>
      {c.failing.length > 0 && <span className="text-error font-label text-label-sm">{c.failing.join(", ")}</span>}
      {c.running.length > 0 && <span className="text-on-surface-variant font-label text-label-sm">running: {c.running.join(", ")}</span>}
    </div>
  );
}

export function PullsTab({
  pulls,
  view,
  state,
  set,
  openPull,
  openTask,
  now,
  githubError,
}: {
  pulls: TowerPull[];
  view: "open" | "closed";
  state: string;
  set: (patch: Record<string, string | null>) => void;
  openPull: (n: number) => void;
  openTask: (id: string) => void;
  now: number;
  githubError: string | null;
}) {
  const shown = filterPulls(pulls, view, state);
  const openCount = pulls.filter(isOpen).length;
  return (
    <Panel
      title="Pull requests"
      actions={
        <>
          <div role="tablist" aria-label="Open or recent" className="flex gap-gutter-xs">
            {(["open", "closed"] as const).map((v) => (
              <button
                key={v}
                role="tab"
                type="button"
                aria-selected={view === v}
                onClick={() => set({ pview: v === "open" ? null : v })}
                className={`px-gutter-sm py-0.5 rounded font-label text-label-md ${view === v ? "bg-primary text-on-primary" : "bg-surface-container text-on-surface-variant"}`}
              >
                {v === "open" ? `Open (${openCount})` : `Merged or closed, last 7 days (${pulls.length - openCount})`}
              </button>
            ))}
          </div>
          <select className={selectClass} aria-label="Filter by PR state" value={state} onChange={(e) => set({ pstate: e.target.value || null })}>
            <option value="">All states</option>
            <option value="blocked">with a blocker</option>
            {PULL_STATES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </>
      }
    >
      {githubError && <p className="font-body text-body-sm text-error">GitHub: {githubError}</p>}
      <DurationLegend />
      {shown.length === 0 ? (
        <Empty>{pulls.length === 0 ? "No pull requests observed." : "No pull request matches."}</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full font-body text-body-sm">
            <thead>
              <tr>
                <th className={thClass}>#</th>
                <th className={thClass}>Title</th>
                <th className={thClass}>Task</th>
                <th className={thClass}>State</th>
                <th className={thClass}>CI</th>
                <th className={thClass}>Gate</th>
                <th className={thClass}>Reviews</th>
                <th className={thClass}>Mergeable</th>
                <th className={thClass}>Blockers</th>
                <th className={thClass}>Builder</th>
                <th className={thClass}>Time spent</th>
                <th className={thClass}>Updated</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((p) => (
                <tr key={p.number} className="border-t border-outline-variant hover:bg-surface-container-low" data-testid="pull-row">
                  <td className={tdClass}>
                    <button type="button" className={linkBtn} onClick={() => openPull(p.number)} aria-label={`Open pull request ${p.number}`}>
                      #{p.number}
                    </button>
                  </td>
                  <td className={`${tdClass} min-w-56`}>
                    <div>{p.title}</div>
                    <div className="font-label text-label-sm text-on-surface-variant">
                      {p.author} · <span className="font-mono">{p.headRef}</span>
                      {p.draft ? " · draft" : ""} ·{" "}
                      <a href={p.url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
                        GitHub
                      </a>
                    </div>
                  </td>
                  <td className={tdClass}>
                    {p.task ? (
                      <button type="button" className={`${linkBtn} font-mono`} onClick={() => openTask(p.task!.id)} title={`linked by ${p.task.via}`}>
                        {p.task.id}
                      </button>
                    ) : (
                      <span className="text-on-surface-variant">none</span>
                    )}
                  </td>
                  <td className={tdClass}>
                    <PullStateBadge state={p.state} />
                    {p.stateSince && <div className="font-label text-label-sm text-on-surface-variant">{rel(p.stateSince, now)}</div>}
                  </td>
                  <td className={tdClass}>
                    <ChecksCell p={p} />
                  </td>
                  <td className={tdClass}>
                    {p.gate ? (
                      <span title={p.gate.description ?? undefined}>
                        <Badge tone={stateTone(p.gate.state)}>{p.gate.state}</Badge>
                        <div className="font-label text-label-sm text-on-surface-variant">{p.gate.name}</div>
                        {p.gate.description && <div className="font-label text-label-sm text-on-surface-variant max-w-48">{p.gate.description}</div>}
                      </span>
                    ) : (
                      <span className="text-on-surface-variant">no gate</span>
                    )}
                  </td>
                  <td className={tdClass}>
                    {p.reviews ? (
                      <div className="flex flex-col gap-0.5 font-label text-label-sm">
                        {p.reviews.approved.length > 0 && <span className="text-success">approved: {p.reviews.approved.join(", ")}</span>}
                        {p.reviews.changesRequested.length > 0 && <span className="text-error">changes: {p.reviews.changesRequested.join(", ")}</span>}
                        {p.reviews.commented.length > 0 && <span>commented: {p.reviews.commented.join(", ")}</span>}
                        {p.reviews.requested.length > 0 && <span className="text-on-surface-variant">requested: {p.reviews.requested.join(", ")}</span>}
                        {!p.reviews.approved.length && !p.reviews.changesRequested.length && !p.reviews.commented.length && !p.reviews.requested.length && (
                          <span className="text-on-surface-variant">none</span>
                        )}
                      </div>
                    ) : (
                      <span className="text-on-surface-variant">Unknown</span>
                    )}
                  </td>
                  <td className={tdClass}>
                    {p.mergeable === null ? <span className="text-on-surface-variant">Unknown</span> : p.mergeable ? "yes" : "no"}
                    {p.mergeableState && <div className="font-label text-label-sm text-on-surface-variant">{p.mergeableState}</div>}
                  </td>
                  <td className={`${tdClass} text-error`}>
                    {p.blockers.length ? (
                      <ul>
                        {p.blockers.map((b) => (
                          <li key={b}>{b}</li>
                        ))}
                      </ul>
                    ) : (
                      ""
                    )}
                  </td>
                  <td className={tdClass}>
                    {p.builder ?? <span className="text-on-surface-variant">Unknown</span>}
                    {p.activity && (
                      <div title={`source: ${p.activity.source}`}>
                        <Badge tone={stateTone(p.activity.state)} dot>
                          {p.activity.agent}: {p.activity.state}
                        </Badge>
                        <div className="font-label text-label-sm text-on-surface-variant">{rel(p.activity.at, now)}</div>
                      </div>
                    )}
                  </td>
                  <td className={tdClass}>
                    <DurationBar durations={p.durations} watchedSince={p.watchedSince} />
                  </td>
                  <td className={`${tdClass} whitespace-nowrap`} title={p.detailAt ? `details read ${new Date(p.detailAt).toLocaleString()}` : "details not read yet"}>
                    {rel(p.updatedAt, now)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
