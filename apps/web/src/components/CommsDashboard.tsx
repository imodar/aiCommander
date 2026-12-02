import { useCallback, useEffect, useState } from "react";
import { ApiRequestError } from "../api/client";
import type { CommHealth } from "../api/comms";
import { type AgentsView, type MetricsView, observeViewsApi, type ThresholdsView, type ThresholdValues } from "../api/observe";
import { duration, relativeTime } from "../lib/format";
import { Badge, Button, Card, Icon, type Tone } from "./ui";

/*
 * Communication and execution health of a project's agents (the observer's read-only views): for each agent
 * its runtime state, whether it can read its inbox, its unread and in-flight work, its last read and read
 * latency; the GLM lane's capacity and why it is idle; and the watchdog's thresholds, which the owner sets.
 */

const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : String(e));
const ms = (v: number | null | undefined) => (v === null || v === undefined ? "–" : duration(v));
const commTone: Record<CommHealth["state"], Tone> = { verified: "success", unverified: "warning", broken: "error", not_connected: "error" };
const commText: Record<CommHealth["state"], string> = { verified: "reads its inbox", unverified: "not confirmed", broken: "cannot read", not_connected: "not connected" };

function usePolled<T>(load: (signal: AbortSignal) => Promise<T>, everyMs: number, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const ac = new AbortController();
    const run = () =>
      load(ac.signal).then(
        (d) => live && (setData(d), setError(null)),
        (e: unknown) => live && !(e instanceof DOMException) && setError(errText(e)),
      );
    void run();
    const t = setInterval(() => document.visibilityState === "visible" && void run(), everyMs);
    return () => {
      live = false;
      ac.abort();
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error };
}

export function AgentsCommCard({ projectId }: { projectId: string }) {
  const v = usePolled((s) => observeViewsApi.agents(projectId, s), 15_000, [projectId]);
  const rows = (v.data as AgentsView | null)?.agents.filter((a) => a.kind === "session") ?? [];
  return (
    <Card className="p-gutter-lg flex flex-col gap-gutter-sm" aria-label="Agents and communication">
      <h2 className="flex items-center gap-gutter-xs font-title text-title-md">
        <Icon name="forum" size={20} /> Agents and communication
      </h2>
      {v.error && <p className="text-error font-body text-body-sm">{v.error}</p>}
      {!v.data && !v.error && <p className="font-body text-body-sm text-on-surface-variant">Loading…</p>}
      {v.data && rows.length === 0 && <p className="font-body text-body-sm text-on-surface-variant">No session runs in this project now.</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full font-body text-body-sm">
            <thead className="font-label text-label-sm text-on-surface-variant">
              <tr>
                <th className="text-start py-1">Agent</th>
                <th className="text-start">Runtime</th>
                <th className="text-start">Inbox</th>
                <th className="text-end">Unread</th>
                <th className="text-end">Read, not started</th>
                <th className="text-end">Actions in flight</th>
                <th className="text-end">Last read</th>
                <th className="text-end">Read time (median)</th>
                <th className="text-end">Seen</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.key} className="border-t border-outline-variant align-top">
                  <td className="py-1 font-semibold">{a.name}</td>
                  <td>
                    {a.state}
                    {a.waitReason && <div className="text-on-surface-variant">{a.waitReason}</div>}
                  </td>
                  <td>
                    {a.communication ? (
                      <span title={a.communication.reason}>
                        <Badge tone={commTone[a.communication.state]} dot>
                          {commText[a.communication.state]}
                        </Badge>
                        {a.communication.state !== "verified" && <div className="text-on-surface-variant max-w-[22rem]">{a.communication.reason}</div>}
                      </span>
                    ) : (
                      <span className="text-on-surface-variant">–</span>
                    )}
                  </td>
                  <td className="text-end tabular-nums">{a.unread ?? "–"}</td>
                  <td className="text-end tabular-nums">{a.messaging?.readNotStarted ?? "–"}</td>
                  <td className="text-end tabular-nums">{a.messaging?.actionsInFlight ?? "–"}</td>
                  <td className="text-end">{a.messaging?.lastAckAt ? relativeTime(a.messaging.lastAckAt) : "–"}</td>
                  <td className="text-end tabular-nums">{ms(a.messaging?.readLatencyP50Ms)}</td>
                  <td className="text-end">{a.lastHeartbeatAt ? relativeTime(a.lastHeartbeatAt) : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {v.data && <ThresholdsEditor projectId={projectId} agentNames={rows.map((r) => r.name)} />}
    </Card>
  );
}

export function GlmCapacityCard({ projectId }: { projectId: string }) {
  const v = usePolled((s) => observeViewsApi.metrics(projectId, s), 30_000, [projectId]);
  const m = v.data as MetricsView | null;
  const c = m?.glm?.capacity ?? null;
  return (
    <Card className="p-gutter-lg flex flex-col gap-gutter-sm" aria-label="Delivery and GLM capacity">
      <h2 className="flex items-center gap-gutter-xs font-title text-title-md">
        <Icon name="monitoring" size={20} /> Delivery and GLM capacity
      </h2>
      {v.error && <p className="text-error font-body text-body-sm">{v.error}</p>}
      {m && (
        <p className="font-body text-body-sm">
          Messages read in {ms(m.messageDelivery.readLatency.p50Ms)} (median), {ms(m.messageDelivery.readLatency.p90Ms)} (90%); answered in {ms(m.messageDelivery.replyLatency.p50Ms)} (median). Unread now: {m.messageDelivery.unreadNow}
          {m.messageDelivery.oldestUnreadAt ? `, oldest ${relativeTime(m.messageDelivery.oldestUnreadAt)}` : ""}.
        </p>
      )}
      {m && !m.glm && <p className="font-body text-body-sm text-on-surface-variant">No GLM lane serves this project.</p>}
      {c && (
        <div className="flex flex-col gap-1 font-body text-body-sm">
          <span>
            Lanes: <strong>{c.lanes ?? "?"}</strong> · active <strong>{c.active}</strong> · idle <strong>{c.idle ?? "?"}</strong> · queued <strong>{c.queued.length}</strong> · started today {c.startedToday}
            {c.dailyCap !== null ? ` of ${c.dailyCap}` : ""}
          </span>
          <span>
            Today: {c.completedToday} done, {c.failedToday} not done · last hour {c.throughput.lastHour}, last 24 h {c.throughput.last24h}
          </span>
          {c.running.length > 0 && <span>Running: {c.running.map((r) => `${r.id}${r.branch ? ` (${r.branch})` : ""}`).join(", ")}</span>}
          {c.awaitingReview.length > 0 && <span>Results waiting for the Team Lead: {c.awaitingReview.map((r) => `${r.id} ${r.result ?? ""}`).join(", ")}</span>}
          {c.idleReasons.length > 0 && (
            <span className="text-on-surface-variant" aria-label="Why capacity is idle">
              Idle because: {c.idleReasons.join("; ")}
            </span>
          )}
        </div>
      )}
    </Card>
  );
}

const PROJECT_FIELDS: Array<{ key: keyof ThresholdValues; label: string }> = [
  { key: "urgentAckSeconds", label: "Urgent message read within (s)" },
  { key: "queueMinutes", label: "Any message read within (min)" },
  { key: "maxWakes", label: "Wakes before attention" },
  { key: "progressMinutes", label: "Accepted request started within (min)" },
  { key: "promptMinutes", label: "Permission prompt answered within (min)" },
  { key: "glmIdleMinutes", label: "GLM idle with work (min)" },
];
const AGENT_FIELDS: Array<{ key: "urgentAckSeconds" | "queueMinutes" | "maxWakes" | "progressMinutes"; label: string }> = [
  { key: "urgentAckSeconds", label: "urgent (s)" },
  { key: "queueMinutes", label: "any (min)" },
  { key: "maxWakes", label: "wakes" },
  { key: "progressMinutes", label: "start (min)" },
];

export function ThresholdsEditor({ projectId, agentNames }: { projectId: string; agentNames: string[] }) {
  const [v, setV] = useState<ThresholdsView | null>(null);
  const [values, setValues] = useState<ThresholdValues>({});
  const [agents, setAgents] = useState<ThresholdsView["agents"]>({});
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    observeViewsApi.thresholds(projectId).then(
      (r) => {
        setV(r);
        setValues(r.values);
        setAgents(r.agents);
      },
      (e: unknown) => setError(errText(e)),
    );
  }, [projectId]);
  useEffect(load, [load]);
  const num = (s: string) => (s.trim() === "" ? undefined : Number(s));
  const save = () => {
    setBusy(true);
    setError(null);
    setNote(null);
    const clean = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, x]) => x !== undefined && !Number.isNaN(x))) as T;
    const ag = Object.fromEntries(Object.entries(agents).map(([n, x]) => [n, clean(x)]).filter(([, x]) => Object.keys(x as object).length));
    observeViewsApi.setThresholds(projectId, { values: clean(values), agents: ag }).then(
      (r) => {
        setBusy(false);
        setV(r);
        setNote("Saved. The watchdog uses them from its next pass.");
      },
      (e: unknown) => {
        setBusy(false);
        setError(errText(e));
      },
    );
  };
  return (
    <details className="font-body text-body-sm">
      <summary className="cursor-pointer font-label text-label-md">Watchdog thresholds</summary>
      {!v && !error && <p className="text-on-surface-variant">Loading…</p>}
      {v && (
        <div className="flex flex-col gap-gutter-sm pt-gutter-xs">
          <p className="text-on-surface-variant">Empty uses the default (shown). Per agent, a value replaces the project's for messages to that agent.</p>
          <div className="grid gap-gutter-xs sm:grid-cols-2">
            {PROJECT_FIELDS.map((f) => (
              <label key={f.key} className="flex items-center justify-between gap-gutter-xs">
                {f.label}
                <input
                  className="w-24 px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface"
                  inputMode="numeric"
                  aria-label={f.label}
                  placeholder={String(v.defaults[f.key])}
                  value={values[f.key] ?? ""}
                  onChange={(e) => setValues({ ...values, [f.key]: num(e.target.value) })}
                />
              </label>
            ))}
          </div>
          {agentNames.length > 0 && (
            <table className="w-full">
              <thead className="font-label text-label-sm text-on-surface-variant">
                <tr>
                  <th className="text-start">Agent</th>
                  {AGENT_FIELDS.map((f) => (
                    <th key={f.key} className="text-end">
                      {f.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {agentNames.map((n) => (
                  <tr key={n}>
                    <td>{n}</td>
                    {AGENT_FIELDS.map((f) => (
                      <td key={f.key} className="text-end">
                        <input
                          className="w-16 px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface"
                          inputMode="numeric"
                          aria-label={`${n} ${f.label}`}
                          placeholder={String(v.effective[f.key])}
                          value={agents[n]?.[f.key] ?? ""}
                          onChange={(e) => setAgents({ ...agents, [n]: { ...agents[n], [f.key]: num(e.target.value) } })}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Button variant="primary" className="self-start py-0.5" disabled={busy} onClick={save}>
            Save thresholds
          </Button>
        </div>
      )}
      {note && <p role="status">{note}</p>}
      {error && (
        <p role="alert" className="text-error">
          {error}
        </p>
      )}
    </details>
  );
}
