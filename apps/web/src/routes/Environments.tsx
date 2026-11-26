import { Link } from "react-router-dom";
import { api } from "../api/endpoints";
import { PlannedWorkspace, type PlannedSection } from "../components/Planned";
import { Badge, Card, ErrorState, Loading, ObservedMeta } from "../components/ui";
import { relativeTime } from "../lib/format";
import { useInfraEvents, useObserved } from "../lib/hooks";

/* Subset of ServerSummary in packages/contracts infrastructure.ts. */
interface ServerSummary {
  id: string;
  displayName: string;
  reachable: boolean;
  lastSeenAt?: string | null;
}

const sections: PlannedSection[] = [
  {
    title: "Environments",
    icon: "stacks",
    shows: ["Development, staging and production for this project", "Which server, stack and branch each environment runs", "Last deploy and who triggered it"],
    needs: "a project-to-environment mapping in the file store; servers are known to the host bridge but not yet assigned to projects.",
    actions: ["Add environment"],
    wide: true,
  },
  {
    title: "Environment health",
    icon: "monitoring",
    shows: ["Containers and health checks per environment", "Drift between expected and running image versions"],
    needs: "the same mapping, joined with the read-only Docker data already shown in Servers & Docker.",
  },
  {
    title: "Deploy and restart",
    icon: "pending_actions",
    shows: ["Deploys and restarts, each behind an approval"],
    needs: "the Approval Center and an execution runtime. Monitoring stays read-only until both exist.",
    actions: ["Deploy", "Restart"],
  },
];

export function Environments() {
  const [servers, reload] = useObserved((s) => api.infra<ServerSummary[]>("servers", s), []);
  useInfraEvents({ onItem: (i) => i.kind === "infra" && i.type === "infra.server.reachability" && reload() });
  return (
    <PlannedWorkspace title="Environments & Server Health" subtitle="Where this project runs and whether it is healthy." sections={sections} scope="Project">
      <Card className="p-gutter-lg flex flex-col gap-gutter-sm">
        <div className="flex items-center justify-between gap-gutter-sm">
          <h2 className="font-title text-title-md">Servers known to the host bridge</h2>
          <Link to="/infra" className="font-label text-label-md text-primary hover:underline">Open Servers & Docker</Link>
        </div>
        {servers.state === "loading" && <Loading />}
        {servers.state === "error" && (
          <ErrorState error={servers.error} onRetry={reload} what={servers.error.status === 404 ? "endpoint:Infrastructure monitoring" : "servers"} />
        )}
        {servers.state === "ready" && (
          <>
            <ObservedMeta o={servers.observed} />
            {!servers.data?.length ? (
              <p className="font-body text-body-sm text-on-surface-variant">No servers are registered with the bridge.</p>
            ) : (
              <ul className="flex flex-col gap-0.5">
                {servers.data.map((s) => (
                  <li key={s.id} className="flex items-center justify-between gap-gutter-sm px-gutter-sm py-1.5 rounded bg-surface-container-low">
                    <span className="font-title text-title-sm">{s.displayName}</span>
                    <span className="flex items-center gap-gutter-sm">
                      {s.lastSeenAt && <span className="font-label text-label-sm text-on-surface-variant">seen {relativeTime(s.lastSeenAt)}</span>}
                      <Badge tone={s.reachable ? "success" : "error"} dot>{s.reachable ? "reachable" : "unreachable"}</Badge>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="font-body text-body-sm text-on-surface-variant">These servers are not assigned to this project's environments yet.</p>
          </>
        )}
      </Card>
    </PlannedWorkspace>
  );
}
