import { IncidentsPanel } from "../ProjectOps";
import { Panel } from "../OpsKit";
import { Empty } from "./shared";

export function BottlenecksTab({ notObservable, projectId }: { notObservable: string[]; projectId: string }) {
  return (
    <div className="flex flex-col gap-gutter-md">
      {/* The same panel as the project screen: one card per cause, with Retry, Dismiss and Start. */}
      <IncidentsPanel projectId={projectId} />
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
