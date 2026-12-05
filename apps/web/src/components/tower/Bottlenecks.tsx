import type { TowerIncident, TowerSection } from "@aicommander/contracts";
import { Link } from "react-router-dom";
import { Panel } from "../OpsKit";
import { Badge, Icon } from "../ui";
import { severityTone, sortIncidents } from "./Overview";
import { age, dateTime, Empty, rel } from "./shared";

export function BottlenecksTab({
  incidents,
  notObservable,
  onlyOwner,
  set,
  projectId,
  section,
  generatedAt,
  now,
}: {
  incidents: TowerIncident[];
  notObservable: string[];
  onlyOwner: boolean;
  set: (patch: Record<string, string | null>) => void;
  projectId: string;
  section: TowerSection;
  generatedAt: string;
  now: number;
}) {
  const shown = sortIncidents(incidents.filter((i) => !onlyOwner || i.needsOwner));
  const ref = Date.parse(generatedAt) || now;
  return (
    <div className="flex flex-col gap-gutter-md">
      <Panel
        title="Bottlenecks"
        actions={
          <>
            <label className="flex items-center gap-gutter-xs font-body text-body-sm">
              <input type="checkbox" checked={onlyOwner} onChange={(e) => set({ owner: e.target.checked ? "1" : null })} />
              Only what needs the owner
            </label>
            <Link to={`/p/${encodeURIComponent(projectId)}/work`} className="flex items-center gap-gutter-xs text-primary hover:underline font-label text-label-md">
              <Icon name="report" size={16} /> Live incidents panel
            </Link>
          </>
        }
      >
        {section.error && <p className="font-body text-body-sm text-error">Observer: {section.error}</p>}
        {shown.length === 0 ? (
          <Empty>
            {section.freshness === "unknown" ? "Unknown: the observer has not reported." : onlyOwner ? "Nothing needs the owner." : "Nothing stuck among what Commander can observe."}
          </Empty>
        ) : (
          <ul className="flex flex-col gap-gutter-sm">
            {shown.map((i) => (
              <li key={i.id} className="rounded bg-surface-container-low p-gutter-sm flex flex-col gap-gutter-xs" data-testid="incident">
                <div className="flex flex-wrap items-center gap-gutter-xs">
                  <Badge tone={severityTone(i.severity)}>{i.severity}</Badge>
                  {i.needsOwner && <Badge tone="error">needs owner</Badge>}
                  <span className="font-title text-title-sm">{i.title}</span>
                  <span className="font-mono text-mono-sm text-on-surface-variant">{i.rule}</span>
                </div>
                <div className="font-body text-body-sm text-on-surface-variant">
                  <span title={dateTime(i.firstObservedAt)}>
                    first observed {rel(i.firstObservedAt, now)} (open {age(ref - Date.parse(i.firstObservedAt))})
                  </span>
                  {" · "}last seen {rel(i.lastObservedAt, now)} · responsible: <span className="text-on-surface">{i.responsible}</span>
                </div>
                {i.action && (
                  <p className="font-body text-body-sm">
                    <span className="font-semibold">Recommended: </span>
                    {i.action}
                  </p>
                )}
                {i.evidence.length > 0 && (
                  <details className="font-body text-body-sm">
                    <summary className="cursor-pointer text-on-surface-variant">Evidence ({i.evidence.length})</summary>
                    <ul className="list-disc ps-gutter-lg">
                      {i.evidence.map((e, k) => (
                        <li key={k} className="break-words">
                          <span className="text-on-surface-variant">{e.source}:</span> {e.value}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <Panel title="Not observable">
        {notObservable.length === 0 ? (
          <Empty>Nothing listed.</Empty>
        ) : (
          <ul className="list-disc ps-gutter-lg font-body text-body-sm flex flex-col gap-0.5">
            {notObservable.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
