import type { ReactNode } from "react";
import type { IconName } from "../icons";
import { Badge, Card, Icon, PageHeader } from "./ui";

/**
 * A workspace from PRODUCT.md / Stitch whose backend does not exist yet.
 * It shows the real layout and what each panel will contain, and states
 * exactly which backend capability is missing. It never shows sample rows:
 * no UI may imply an integration exists before it is verified.
 */
export interface PlannedSection {
  title: string;
  icon: IconName;
  /** What this panel will show once connected (from PRODUCT.md). */
  shows: string[];
  /** The missing backend capability, stated plainly. */
  needs: string;
  /** Actions the panel will offer; rendered disabled. */
  actions?: string[];
  wide?: boolean;
}

export function PlannedWorkspace({
  title,
  subtitle,
  sections,
  scope,
  children,
}: {
  title: string;
  subtitle: string;
  sections: PlannedSection[];
  scope?: string;
  children?: ReactNode;
}) {
  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title={title} subtitle={subtitle} actions={scope ? <Badge>{scope}</Badge> : undefined} />
      <div role="note" className="flex items-start gap-gutter-sm rounded-md border border-outline-variant bg-surface-container-low px-gutter-md py-gutter-sm">
        <Icon name="link_off" className="text-on-surface-variant mt-0.5" />
        <p className="font-body text-body-sm text-on-surface-variant">
          Panels marked “not connected” show what this workspace will contain and which backend capability each one is waiting for.
          Nothing here is sample data, and their actions stay disabled until the capability exists and has been verified.
        </p>
      </div>
      {children}
      <div className="grid gap-gutter-lg lg:grid-cols-2">
        {sections.map((s) => (
          <Card key={s.title} className={`p-gutter-lg flex flex-col gap-gutter-sm ${s.wide ? "lg:col-span-2" : ""}`}>
            <div className="flex items-center justify-between gap-gutter-sm">
              <h2 className="flex items-center gap-gutter-xs font-title text-title-md">
                <Icon name={s.icon} className="text-on-surface-variant" />
                {s.title}
              </h2>
              <Badge tone="neutral" dot>not connected</Badge>
            </div>
            <ul className="flex flex-col gap-0.5 font-body text-body-sm text-on-surface-variant list-disc ps-gutter-lg">
              {s.shows.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
            <p className="font-label text-label-sm text-on-surface-variant border-t border-outline-variant pt-gutter-xs">
              <span className="text-on-surface">Needs:</span> {s.needs}
            </p>
            {s.actions && (
              <div className="flex flex-wrap gap-gutter-xs">
                {s.actions.map((a) => (
                  <button key={a} type="button" disabled title="Not available until the backend capability exists" className="px-gutter-sm py-1 rounded border border-outline-variant font-label text-label-sm text-on-surface-variant opacity-60 cursor-not-allowed">
                    {a}
                  </button>
                ))}
              </div>
            )}
          </Card>
        ))}
      </div>
    </div>
  );
}
