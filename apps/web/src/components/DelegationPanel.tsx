import { useCallback, useEffect, useState } from "react";
import { ApiRequestError } from "../api/client";
import { commsApi, type Delegation, delegationApi, mirrorApi } from "../api/comms";
import { relativeTime } from "../lib/format";
import { Badge, Button, Icon } from "./ui";

/*
 * The owner authorizes an advisor connection (ChatGPT) to send specific messages on the owner's behalf in this
 * project: to which agents, which kinds, up to which priority, for how long. Explicit, scoped, revocable, and
 * every creation, revocation and use is in the security log. A delegated message never lifts HOLD/FREEZE/STOP.
 */

const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : String(e));

export function DelegationPanel({ projectId }: { projectId: string }) {
  const [data, setData] = useState<{ delegations: Delegation[]; clients: Array<{ clientId: string; clientName?: string; scopes: string[] }> } | null>(null);
  const [agents, setAgents] = useState<string[]>([]);
  const [client, setClient] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [all, setAll] = useState(false);
  const [requests, setRequests] = useState(true);
  const [maxPriority, setMaxPriority] = useState<"high" | "normal" | "low">("normal");
  const [hours, setHours] = useState(24);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    delegationApi.list(projectId).then(setData, (e: unknown) => setError(errText(e)));
    commsApi.agents(projectId).then((a) => setAgents(a.map((x) => x.name).filter((n) => !n.includes("~"))), () => undefined);
  }, [projectId]);
  useEffect(load, [load]);

  const create = () => {
    setBusy(true);
    setError(null);
    delegationApi
      .create(projectId, { clientId: client || data?.clients[0]?.clientId || "", agents: all ? ["*"] : picked, kinds: requests ? ["message", "request"] : ["message"], maxPriority, hours, note })
      .then(
        () => {
          setBusy(false);
          setPicked([]);
          setNote("");
          load();
        },
        (e: unknown) => {
          setBusy(false);
          setError(errText(e));
        },
      );
  };
  const revoke = (id: string) => delegationApi.revoke(projectId, id).then(load, (e: unknown) => setError(errText(e)));
  const active = data?.delegations.filter((d) => d.active) ?? [];

  return (
    <section className="rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-sm font-body text-body-sm" aria-label="Advisor delegation">
      <h2 className="flex items-center gap-gutter-xs font-title text-title-sm">
        <Icon name="badge" size={18} /> Advisor delegation
      </h2>
      <p className="text-on-surface-variant">Lets an advisor (ChatGPT) send instructions on your behalf, only to the agents and for the time you choose. Without it, its messages are advice. It never lifts your Hold, Freeze or Stop.</p>
      {data && data.clients.length === 0 && <p className="text-on-surface-variant">No advisor is connected to Commander yet.</p>}
      {data && data.clients.length > 0 && (
        <details>
          <summary className="cursor-pointer font-label text-label-md">New delegation</summary>
          <div className="flex flex-col gap-gutter-xs pt-gutter-xs">
            <label className="flex items-center gap-gutter-xs">
              Advisor
              <select className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface" value={client || data.clients[0]!.clientId} onChange={(e) => setClient(e.target.value)}>
                {data.clients.map((c) => (
                  <option key={c.clientId} value={c.clientId}>
                    {c.clientName ?? c.clientId}
                    {c.scopes.includes("commander:write") ? "" : " (read only: cannot send)"}
                  </option>
                ))}
              </select>
            </label>
            <span className="flex flex-wrap items-center gap-gutter-xs">
              To:
              <label className="flex items-center gap-1">
                <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> every agent
              </label>
              {!all &&
                agents.map((n) => (
                  <label key={n} className="flex items-center gap-1">
                    <input type="checkbox" checked={picked.includes(n)} onChange={(e) => setPicked(e.target.checked ? [...picked, n] : picked.filter((x) => x !== n))} /> {n}
                  </label>
                ))}
            </span>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={requests} onChange={(e) => setRequests(e.target.checked)} /> Also requests for action (not only messages)
            </label>
            <label className="flex items-center gap-gutter-xs">
              Highest priority
              <select className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface" value={maxPriority} onChange={(e) => setMaxPriority(e.target.value as "high" | "normal" | "low")}>
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
              </select>
            </label>
            <label className="flex items-center gap-gutter-xs">
              For
              <select className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                <option value={1}>1 hour</option>
                <option value={8}>8 hours</option>
                <option value={24}>1 day</option>
                <option value={168}>7 days</option>
                <option value={720}>30 days</option>
              </select>
            </label>
            <input className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface" aria-label="Note" placeholder="Why (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
            <Button variant="primary" className="self-start py-0.5" disabled={busy || (!all && picked.length === 0)} onClick={create}>
              Delegate
            </Button>
          </div>
        </details>
      )}
      {active.length > 0 && (
        <ul className="flex flex-col gap-gutter-xs" aria-label="Active delegations">
          {active.map((d) => (
            <li key={d.id} className="rounded bg-surface-container-low p-gutter-sm flex flex-col gap-0.5">
              <span className="flex flex-wrap items-center gap-gutter-xs">
                <strong>{d.clientName || d.clientId}</strong> → {d.agents.includes("*") ? "every agent" : d.agents.join(", ")}
                <Badge>{d.kinds.includes("request") ? "messages and requests" : "messages"}</Badge>
                <Badge>{`up to ${d.maxPriority}`}</Badge>
              </span>
              <span className="text-on-surface-variant">
                until {new Date(d.expiresAt).toLocaleString()} · used {d.uses} time{d.uses === 1 ? "" : "s"}
                {d.lastUsedAt ? `, last ${relativeTime(d.lastUsedAt)}` : ""}
                {d.note ? ` · ${d.note}` : ""}
              </span>
              <Button className="self-start py-0" onClick={() => void revoke(d.id)}>
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      <MirrorLine projectId={projectId} />
      {error && (
        <p role="alert" className="text-error">
          {error}
        </p>
      )}
    </section>
  );
}

/** Optional audit copy of operational messages on a GitHub issue (a digest without message bodies). */
function MirrorLine({ projectId }: { projectId: string }) {
  const [m, setM] = useState<Awaited<ReturnType<typeof mirrorApi.get>> | null>(null);
  const [issue, setIssue] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    mirrorApi.get(projectId).then(
      (r) => {
        setM(r);
        if (r.issue) setIssue(String(r.issue));
      },
      () => undefined,
    );
  }, [projectId]);
  if (!m) return null;
  const set = (enabled: boolean) =>
    mirrorApi.set(projectId, { issue: Number(issue), enabled }).then(
      (r) => {
        setM(r);
        setError(null);
      },
      (e: unknown) => setError(errText(e)),
    );
  return (
    <div className="flex flex-col gap-0.5 border-t border-outline-variant pt-gutter-xs" aria-label="Audit copy on GitHub">
      <span className="flex flex-wrap items-center gap-gutter-xs">
        Audit copy on GitHub issue #
        <input className="w-20 px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface" inputMode="numeric" aria-label="Issue number" value={issue} onChange={(e) => setIssue(e.target.value.replace(/\D/g, ""))} />
        {m.enabled ? (
          <Button className="py-0" onClick={() => void set(false)}>
            Turn off
          </Button>
        ) : (
          <Button className="py-0" disabled={!issue || !m.writesAllowed} onClick={() => void set(true)}>
            Turn on
          </Button>
        )}
      </span>
      <span className="text-on-surface-variant">
        {m.writesAllowed ? "A digest every 30 minutes when something changed, without message bodies. Delivery never depends on it." : "GitHub writes are off on this server, so there is no audit copy."}
        {m.enabled && m.lastDigestAt ? ` Last digest ${relativeTime(m.lastDigestAt)}.` : ""}
        {m.enabled && m.lastError ? ` Last attempt: ${m.lastError}.` : ""}
      </span>
      {error && (
        <span role="alert" className="text-error">
          {error}
        </span>
      )}
    </div>
  );
}
