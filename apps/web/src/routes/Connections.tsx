import { getWellKnown } from "../api/client";
import { PlannedWorkspace } from "../components/Planned";
import { Badge, Card, Icon, Loading } from "../components/ui";
import { useEffect, useState } from "react";

interface ProtectedResource {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
  resource_name?: string;
}

type Probe = { state: "loading" } | { state: "done"; status: number; data: ProtectedResource | null; at: string };

/** Real check: the MCP endpoint publishes RFC 9728 metadata when it is mounted. */
function McpStatus() {
  const [probe, setProbe] = useState<Probe>({ state: "loading" });
  const [n, setN] = useState(0);
  useEffect(() => {
    const ac = new AbortController();
    setProbe({ state: "loading" });
    getWellKnown<ProtectedResource>("/.well-known/oauth-protected-resource", ac.signal).then(
      (r) => setProbe({ state: "done", status: r.status, data: r.data, at: new Date().toISOString() }),
      () => {},
    );
    return () => ac.abort();
  }, [n]);

  const ok = probe.state === "done" && probe.data?.resource;
  return (
    <Card className="p-gutter-lg flex flex-col gap-gutter-sm">
      <div className="flex items-center justify-between gap-gutter-sm">
        <h2 className="flex items-center gap-gutter-xs font-title text-title-md">
          <Icon name="hub" className="text-on-surface-variant" /> MCP endpoint for ChatGPT
        </h2>
        {probe.state === "loading" ? <Badge>checking</Badge> : ok ? <Badge tone="success" dot>published</Badge> : <Badge tone="warning" dot>not mounted</Badge>}
      </div>
      {probe.state === "loading" && <Loading label="Reading discovery metadata…" />}
      {probe.state === "done" && ok && probe.data && (
        <dl className="grid gap-gutter-xs font-body text-body-sm sm:grid-cols-[10rem_1fr]">
          <dt className="text-on-surface-variant">Resource</dt>
          <dd className="font-mono text-mono-sm break-all">{probe.data.resource}</dd>
          <dt className="text-on-surface-variant">Authorization server</dt>
          <dd className="font-mono text-mono-sm break-all">{probe.data.authorization_servers?.join(", ") ?? "Unknown"}</dd>
          <dt className="text-on-surface-variant">Scopes offered</dt>
          <dd className="flex flex-wrap gap-gutter-xs">{probe.data.scopes_supported?.map((s) => <Badge key={s}>{s}</Badge>) ?? "Unknown"}</dd>
        </dl>
      )}
      {probe.state === "done" && !ok && (
        <p className="font-body text-body-sm text-on-surface-variant">
          The server does not publish MCP discovery metadata ({probe.status === 0 ? "unreachable" : `HTTP ${probe.status}`}), so external ChatGPT cannot connect.
        </p>
      )}
      <p className="font-label text-label-sm text-on-surface-variant border-t border-outline-variant pt-gutter-xs">
        This only proves the endpoint is published. Connected clients and their grants need an API that does not exist yet.
      </p>
      <div>
        <button type="button" onClick={() => setN((x) => x + 1)} className="font-label text-label-md text-primary">Check again</button>
      </div>
    </Card>
  );
}

export function Connections() {
  return (
    <PlannedWorkspace
      title="Connections"
      subtitle="SSH, GitHub and MCP connections, with secret references only."
      sections={[
        {
          title: "MCP clients and grants",
          icon: "key",
          shows: ["Which external clients hold grants, with scopes and projects", "Revoke a grant"],
          needs: "an API over the MCP grant store.",
          actions: ["Revoke"],
        },
        {
          title: "GitHub",
          icon: "merge",
          shows: ["Repositories, branches, PRs and CI status, read-only first", "Which account and app installation are used"],
          needs: "a read-only GitHub adapter.",
          actions: ["Test connection"],
        },
        {
          title: "SSH and host bridges",
          icon: "dns",
          shows: ["Host bridges and least-privilege SSH accounts with pinned host keys", "Last reachability check"],
          needs: "bridge configuration over HTTP. Reachability is already visible on Servers & Docker.",
          actions: ["Test connection"],
          wide: true,
        },
      ]}
    >
      <McpStatus />
    </PlannedWorkspace>
  );
}
