import { useCallback, useEffect, useRef, useState } from "react";
import { ApiRequestError } from "../api/client";
import {
  type CommHealth,
  type CommsAgent,
  type CommsMessage,
  commsApi,
  type ControlEntry,
  type DeliveryStatus,
  type Priority,
  type Incident,
  type IncidentsView,
  newKey,
  observeApi,
  type ProjectControlState,
  type SwitchOperation,
  switchApi,
} from "../api/comms";
import { relativeTime } from "../lib/format";
import { Badge, Button, Icon, type Tone } from "./ui";

/*
 * The project screen's operational parts: messages to the project's own sessions (orch, tl, ...) with
 * their real delivery state, the project's HOLD / FREEZE / STOP, account switches step by step, and the
 * bottlenecks the server-side observer found. Everything shown here comes from the server's own
 * records: nothing is reported as done before the server says so.
 */

const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : String(e));

// ---- account switch ---------------------------------------------------------------

const SWITCH_STEPS: Array<{ step: SwitchOperation["step"]; label: string }> = [
  { step: "preflight", label: "Check the target account, the session and its settings" },
  { step: "safe_point", label: "Hold new messages, note the work in progress" },
  { step: "old_stopped", label: "Stop the old runtime and confirm it is gone" },
  { step: "transferred", label: "Copy the conversation and verify it" },
  { step: "launched", label: "Start Claude Code on the new account" },
  { step: "verified", label: "Verify conversation, account, settings and channel" },
  { step: "committed", label: "Done" },
];
const FINISHED: ReadonlySet<SwitchOperation["step"]> = new Set(["committed", "refused", "rolled_back", "abandoned"]);
const STOPPED: ReadonlySet<SwitchOperation["step"]> = new Set(["failed", "interrupted"]);

export const switchIsDone = (op: SwitchOperation) => FINISHED.has(op.step);

/** Where each step stands, from the operation's own history. */
export function stepStates(op: SwitchOperation): Array<{ step: string; label: string; state: "done" | "running" | "failed" | "pending"; detail?: string }> {
  return SWITCH_STEPS.map(({ step, label }) => {
    const h = op.history.filter((x) => x.step === step);
    const last = h.at(-1);
    if (step === "committed") return { step, label, state: op.step === "committed" ? "done" : "pending" };
    if (last?.outcome === "ok") return { step, label, state: "done", detail: last.detail };
    if (last?.outcome === "failed") return { step, label, state: "failed", detail: last.detail };
    if (last?.outcome === "started" && !STOPPED.has(op.step) && !FINISHED.has(op.step)) return { step, label, state: "running" };
    return { step, label, state: "pending" };
  });
}

const outcomeText: Partial<Record<SwitchOperation["step"], { tone: Tone; text: string }>> = {
  committed: { tone: "success", text: "Switched. Held messages are delivered now." },
  refused: { tone: "warning", text: "Refused before anything changed. The session keeps running as it was." },
  failed: { tone: "error", text: "Stopped part-way. Choose how to recover." },
  interrupted: { tone: "error", text: "Commander stopped during this switch. Nothing was resumed by itself: choose how to recover." },
  rolled_back: { tone: "warning", text: "Rolled back: the session runs on its previous account again, with everything the new one added." },
  abandoned: { tone: "neutral", text: "Abandoned before the session changed." },
};

/** Follows one switch operation until it finishes, and offers the recovery the server allows. */
export function SwitchProgress({ initial, accountName, onFinished }: { initial: SwitchOperation; accountName: (config: string) => string; onFinished?: (op: SwitchOperation) => void }) {
  const [op, setOp] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const told = useRef(false);
  useEffect(() => {
    if (switchIsDone(op) || STOPPED.has(op.step)) {
      if (!told.current) {
        told.current = true;
        onFinished?.(op);
      }
      return;
    }
    told.current = false;
    const t = setTimeout(() => {
      switchApi.get(op.id).then(setOp, (e: unknown) => setError(errText(e)));
    }, 1500);
    return () => clearTimeout(t);
  }, [op, onFinished]);
  const outcome = outcomeText[op.step];
  const recover = (action: "retry" | "rollback" | "abandon" | "accept") => {
    setBusy(true);
    setError(null);
    switchApi.recover(op.id, action).then(
      (o) => {
        setBusy(false);
        setOp(o);
      },
      (e: unknown) => {
        setBusy(false);
        setError(errText(e));
      },
    );
  };
  const recoveryLabel = { retry: `Retry on ${accountName(op.to)}`, rollback: `Roll back to ${accountName(op.from)}`, abandon: "Abandon", accept: `Keep it on ${accountName(op.to)} without the Agent Channel` } as const;
  return (
    <div className="flex flex-col gap-1 p-gutter-xs rounded bg-surface-container" aria-label={`Account switch of ${op.agent}`}>
      <span className="font-label text-label-md">
        {op.agent}: {accountName(op.from)} → {accountName(op.to)}
      </span>
      <ol className="flex flex-col gap-0.5">
        {stepStates(op).map((s) => (
          <li key={s.step} className="flex items-start gap-gutter-xs">
            <Icon name={s.state === "done" ? "check_circle" : s.state === "failed" ? "error" : s.state === "running" ? "sync" : "more_horiz"} size={16} />
            <span className={s.state === "pending" ? "text-on-surface-variant" : s.state === "failed" ? "text-error" : ""}>
              {s.label}
              {s.detail && s.state !== "pending" && <span className="block text-on-surface-variant break-words">{s.detail}</span>}
            </span>
          </li>
        ))}
      </ol>
      {op.auth && <span className="text-on-surface-variant">Target sign-in: {op.auth.verdict}. Quota: unknown (no supported report).</span>}
      {outcome && (
        <span role="status">
          <Badge tone={outcome.tone}>{op.step.replace("_", " ")}</Badge> {outcome.text}
        </span>
      )}
      {op.warning && <span className="text-warning break-words">{op.warning}</span>}
      {op.failure?.reason && op.step !== "committed" && (
        <span role="alert" className="text-error break-words">
          {op.failure.reason}
        </span>
      )}
      {op.workers && op.workers.length > 0 && (
        <ul className="text-on-surface-variant">
          {op.workers.map((w) => (
            <li key={w.name}>
              {w.name}: {w.state} ({w.evidence})
            </li>
          ))}
        </ul>
      )}
      {STOPPED.has(op.step) && (op.failure?.recovery.length ?? 0) > 0 && (
        <span className="flex flex-wrap gap-gutter-xs">
          {op.failure!.recovery.map((a) => (
            <Button key={a} className="py-0.5" disabled={busy} variant={a === "retry" ? "primary" : "secondary"} onClick={() => recover(a)}>
              {recoveryLabel[a]}
            </Button>
          ))}
        </span>
      )}
      {error && (
        <span role="alert" className="text-error">
          {error}
        </span>
      )}
    </div>
  );
}

/** Switches of this project that are not finished (failed or interrupted): visible until the owner recovers them. */
export function OpenSwitches({ projectId, accountName }: { projectId: string; accountName: (config: string) => string }) {
  const ops = usePolled((signal) => switchApi.list(projectId, signal), 20_000, [projectId]);
  // Running ones show where they were started; this lists the ones waiting for the owner's recovery choice.
  const open = (ops.data ?? []).filter((o) => STOPPED.has(o.step));
  if (!open.length) return null;
  return (
    <section className="rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-sm font-body text-body-sm" aria-label="Unfinished account switches">
      <h2 className="flex items-center gap-gutter-xs font-title text-title-sm">
        <Icon name="swap_horiz" size={18} /> Unfinished account switches
      </h2>
      {open.map((o) => (
        <SwitchProgress key={o.id} initial={o} accountName={accountName} />
      ))}
    </section>
  );
}

// ---- messages -------------------------------------------------------------------

const statusTone: Record<DeliveryStatus, Tone> = { stored: "neutral", queued: "warning", woken: "primary", uncertain: "warning", received: "primary", replied: "success", failed: "error", cancelled: "neutral", expired: "error" };
const statusText: Record<DeliveryStatus, string> = {
  stored: "Stored",
  queued: "Waiting",
  woken: "Told to read",
  uncertain: "Unclear, rechecking",
  received: "Read",
  replied: "Answered",
  failed: "Failed",
  cancelled: "Withdrawn",
  expired: "Expired",
};

/** Polls one fetcher while the tab is visible. */
function usePolled<T>(fetch: (signal: AbortSignal) => Promise<T>, ms: number, deps: unknown[]): { data: T | null; error: string | null; refresh: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const run = () => {
      if (typeof document !== "undefined" && document.hidden) {
        timer = setTimeout(run, ms);
        return;
      }
      fetch(ac.signal).then(
        (d) => {
          setData(d);
          setError(null);
        },
        (e: unknown) => {
          if (!ac.signal.aborted) setError(errText(e));
        },
      ).finally(() => {
        if (!ac.signal.aborted) timer = setTimeout(run, ms);
      });
    };
    run();
    return () => {
      ac.abort();
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, ms]);
  return { data, error, refresh };
}

/** Why a message is not read yet, in the owner's terms; for an unclear wake, what was actually seen. */
export function waitText(m: CommsMessage): string | null {
  if (m.status === "replied" || m.status === "received" || m.status === "failed") return null;
  if (m.status === "uncertain" && m.lastWake?.reason) return `${m.lastWake.reason}. Commander checks the screen again before typing anything.`;
  if (m.waitReason === "waiting before the next wake") return "Told once already; Commander waits before telling it again.";
  if (m.waitReason === "woken; waiting for the receiver to read its inbox") return "Told to read its inbox; waiting for it to read.";
  return m.waitReason ?? null;
}

function MessageItem({ m, onChanged }: { m: CommsMessage; onChanged?: () => void }) {
  const [open, setOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const unread = !m.receivedAt && m.status !== "failed" && m.status !== "cancelled" && m.status !== "expired" && !m.to.agentId.startsWith("principal:");
  const [detail, setDetail] = useState<{ text: string; replies: Array<{ id: string; from: string; text: string; at: string }>; timeline: Array<{ at: string; step: string; detail: string }> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    commsApi.message(m.id).then(
      (r) => setDetail({ text: r.message.text, replies: r.replies.map((x) => ({ id: x.id, from: x.from.name, text: x.text, at: x.submittedAt })), timeline: r.timeline ?? [] }),
      (e: unknown) => setError(errText(e)),
    );
  }, [open, m.id, m.status]);
  return (
    <li className="rounded bg-surface-container-low p-gutter-sm flex flex-col gap-0.5">
      <button type="button" className="text-start flex flex-col gap-0.5" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="flex flex-wrap items-center gap-gutter-xs font-label text-label-sm text-on-surface-variant">
          <span className="text-primary font-semibold">{m.from.name}</span> → {m.to.name}
          <Badge tone={statusTone[m.status]}>{statusText[m.status]}</Badge>
          {m.kind === "request" && <Badge tone={m.actionState === "done" ? "success" : m.actionState === "blocked" || m.actionState === "declined" ? "warning" : "neutral"}>{`Action: ${m.actionState ?? "not started"}`}</Badge>}
          {m.authority === "advice" && <Badge>advice</Badge>}
          {m.authority === "owner-delegated" && <Badge tone="primary">{`on your behalf${m.from.delegation ? ` (${m.from.delegation.id})` : ""}`}</Badge>}
          {m.priority && m.priority !== "normal" && <Badge tone={m.priority === "critical" ? "error" : m.priority === "high" ? "warning" : "neutral"}>{m.priority}</Badge>}
          <span>· {relativeTime(m.submittedAt)}</span>
        </span>
        {m.action && <span className="font-body text-body-sm">Asked: {m.action}</span>}
        {waitText(m) && <span className="font-body text-body-sm text-on-surface-variant">{waitText(m)}</span>}
        {m.failedReason && <span className="font-body text-body-sm text-error">{m.failedReason}</span>}
      </button>
      {open && (
        <div className="flex flex-col gap-1 font-body text-body-sm">
          {detail ? (
            <>
              <span className="whitespace-pre-wrap break-words">{detail.text}</span>
              {detail.replies.map((r) => (
                <span key={r.id} className="whitespace-pre-wrap break-words border-s-2 border-primary ps-gutter-xs">
                  <span className="font-label text-label-sm text-primary">{r.from}</span> · {relativeTime(r.at)}
                  <br />
                  {r.text}
                </span>
              ))}
              {m.actionNote && <span className="text-on-surface-variant">Action note: {m.actionNote}</span>}
              {detail.timeline.length > 0 && (
                <ol className="flex flex-col gap-0.5 text-on-surface-variant" aria-label="Timeline">
                  {detail.timeline.map((t, i) => (
                    <li key={i}>
                      <span className="tabular-nums">{new Date(t.at).toLocaleTimeString()}</span> · <span className="text-on-surface">{t.step}</span>
                      {t.detail ? ` · ${t.detail}` : ""}
                    </li>
                  ))}
                </ol>
              )}
              {m.acks?.completion && <span className="text-on-surface-variant">Done {relativeTime(m.acks.completion.at)}: {m.acks.completion.evidence ? `evidence: ${m.acks.completion.evidence}` : "reported without evidence"}</span>}
              {unread && (
                <Button
                  className="self-start py-0.5"
                  disabled={cancelling}
                  onClick={() => {
                    setCancelling(true);
                    commsApi.cancel(m.id).then(
                      () => {
                        setCancelling(false);
                        onChanged?.();
                      },
                      (e: unknown) => {
                        setCancelling(false);
                        setError(errText(e));
                      },
                    );
                  }}
                >
                  Withdraw (not read yet)
                </Button>
              )}
            </>
          ) : error ? (
            <span className="text-error">{error}</span>
          ) : (
            <span className="text-on-surface-variant">Loading…</span>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Messages to the project's own sessions. A message is stored first; it shows "Read" only when the
 * session itself read it, and "Answered" when it replied. A request's action is tracked on its own.
 */
export function MessagesPanel({ projectId, paused, msgs }: { projectId: string; paused: boolean; msgs: { data: { messages: CommsMessage[] } | null; error: string | null; refresh: () => void } }) {
  const agents = usePolled((signal) => commsApi.agents(projectId, signal), 20_000, [projectId]);
  const [to, setTo] = useState("");
  const [text, setText] = useState("");
  const [action, setAction] = useState("");
  const [asRequest, setAsRequest] = useState(false);
  const [priority, setPriority] = useState<Priority>("normal");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per composed message: pressing Send again after a failed attempt is the same message.
  const key = useRef(newKey("owner"));
  const list: CommsAgent[] = (agents.data ?? []).filter((a) => !a.name.includes("~"));
  const target = to || list[0]?.name || "";
  const send = () => {
    setBusy(true);
    setError(null);
    commsApi.send(projectId, { to: target, text, ...(asRequest && action.trim() ? { action: action.trim() } : {}), ...(priority !== "normal" ? { priority } : {}), idempotencyKey: key.current }).then(
      () => {
        setBusy(false);
        setText("");
        setAction("");
        setAsRequest(false);
        setPriority("normal");
        key.current = newKey("owner");
        msgs.refresh();
      },
      (e: unknown) => {
        setBusy(false);
        setError(errText(e));
      },
    );
  };
  const shown = [...(msgs.data?.messages ?? [])].reverse().slice(0, 20);
  return (
    <section className="rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-sm" aria-label="Messages to sessions">
      <h2 className="flex items-center gap-gutter-xs font-title text-title-sm">
        <Icon name="send" size={18} /> Messages to sessions
      </h2>
      {list.length === 0 ? (
        <p className="font-body text-body-sm text-on-surface-variant">No session is connected to the agent channel yet, so none can read messages. Sessions connect by themselves within a minute when allowed.</p>
      ) : (
        <form
          className="flex flex-col gap-gutter-xs font-body text-body-sm"
          onSubmit={(e) => {
            e.preventDefault();
            if (target && text.trim() && !busy) send();
          }}
        >
          <label className="flex items-center gap-gutter-xs">
            To
            <select className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface" value={target} onChange={(e) => setTo(e.target.value)}>
              {list.map((a) => (
                <option key={a.agentId} value={a.name}>
                  {a.name}
                  {a.binding.state === "switching" ? " (switching)" : ""}
                  {a.pending ? ` · ${a.pending} unread` : ""}
                  {a.communication?.state === "broken" ? " · cannot read its inbox" : ""}
                </option>
              ))}
            </select>
          </label>
          <CommLine c={list.find((a) => a.name === target)?.communication ?? null} />
          <label className="flex items-center gap-gutter-xs">
            Priority
            <select className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface" value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
              <option value="low">Low</option>
              <option value="normal">Normal</option>
              <option value="high">High: at its next safe point</option>
              <option value="critical">Critical</option>
            </select>
          </label>
          <textarea
            className="min-h-[4rem] px-gutter-xs py-1 rounded border border-outline-variant bg-surface"
            aria-label="Message to the session"
            placeholder="Your message. The session reads it from its inbox; nothing is typed over what it is doing."
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <label className="flex items-center gap-gutter-xs">
            <input type="checkbox" checked={asRequest} onChange={(e) => setAsRequest(e.target.checked)} /> Ask it to do something (tracked separately from its answer)
          </label>
          {asRequest && (
            <input className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface" aria-label="Requested action" placeholder="What to do, in one line" value={action} onChange={(e) => setAction(e.target.value)} />
          )}
          <Button type="submit" variant="primary" className="self-start py-0.5" disabled={busy || !text.trim() || paused}>
            <Icon name="send" size={16} /> {busy ? "Sending…" : "Send"}
          </Button>
          {error && (
            <span role="alert" className="text-error">
              {error}
            </span>
          )}
        </form>
      )}
      {msgs.error && !msgs.data && <p className="font-body text-body-sm text-error">{msgs.error}</p>}
      {shown.length > 0 && (
        <ul className="flex flex-col gap-gutter-xs" aria-label="Recent messages">
          {shown.map((m) => (
            <MessageItem key={m.id} m={m} onChanged={msgs.refresh} />
          ))}
        </ul>
      )}
    </section>
  );
}

const commTone: Record<CommHealth["state"], Tone> = { verified: "success", unverified: "warning", broken: "error", not_connected: "error" };
const commText: Record<CommHealth["state"], string> = { verified: "Reads its inbox", unverified: "Not confirmed yet", broken: "Cannot read its inbox", not_connected: "Not connected" };

/** Whether the selected session can read its inbox, from evidence (a channel call from its current runtime). */
export function CommLine({ c }: { c: CommHealth | null }) {
  if (!c) return null;
  return (
    <p className="flex flex-wrap items-center gap-gutter-xs font-label text-label-sm text-on-surface-variant" aria-label="Inbox health">
      <Badge tone={commTone[c.state]} dot>
        {commText[c.state]}
      </Badge>
      {c.state !== "verified" && <span>{c.reason}</span>}
    </p>
  );
}

// ---- HOLD / FREEZE / STOP --------------------------------------------------------

const CONTROLS: Array<{ state: ProjectControlState; label: string; what: string }> = [
  { state: "none", label: "Normal", what: "Messages and requests are delivered as usual." },
  { state: "hold", label: "Hold", what: "Messages from agents and advisors are kept, not delivered. Yours still go." },
  { state: "freeze", label: "Freeze", what: "Requests for action from agents and advisors are refused or held; plain messages still go." },
  { state: "stop", label: "Stop", what: "Only you can message the project's agents; Commander's own follow-ups stop; sessions with Commander's hooks on cannot run any tool until you lift it." },
];

export function ControlBar({ projectId, control, onChanged }: { projectId: string; control: ControlEntry | null; onChanged: () => void }) {
  const [pick, setPick] = useState<ProjectControlState | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = control?.state ?? "none";
  const apply = (state: ProjectControlState) => {
    setBusy(true);
    setError(null);
    commsApi.setControl(projectId, { state, reason }).then(
      () => {
        setBusy(false);
        setPick(null);
        setReason("");
        onChanged();
      },
      (e: unknown) => {
        setBusy(false);
        setError(errText(e));
      },
    );
  };
  const info = CONTROLS.find((c) => c.state === current)!;
  return (
    <section className="rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-xs font-body text-body-sm" aria-label="Project control">
      <h2 className="flex items-center gap-gutter-xs font-title text-title-sm">
        <Icon name="pause_circle" size={18} /> Project control
      </h2>
      <div className="flex flex-wrap gap-gutter-xs" role="radiogroup" aria-label="Project control state">
        {CONTROLS.map((c) => (
          <button
            key={c.state}
            type="button"
            role="radio"
            aria-checked={current === c.state}
            disabled={busy}
            onClick={() => (c.state === current ? setPick(null) : setPick(c.state))}
            className={`px-gutter-sm py-1 rounded-full font-label text-label-md ${current === c.state ? (c.state === "none" ? "bg-primary text-on-primary" : "bg-warning text-on-warning") : "bg-surface-container-low text-on-surface-variant"}`}
          >
            {c.label}
          </button>
        ))}
      </div>
      <span className="text-on-surface-variant">
        {info.what}
        {current !== "none" && control?.setAt ? ` Set ${relativeTime(control.setAt)}${control.reason ? `: ${control.reason}` : ""}.` : ""}
      </span>
      {pick && (
        <div className="flex flex-col gap-1 p-gutter-xs rounded bg-surface-container">
          <span>
            {CONTROLS.find((c) => c.state === pick)!.label}: {CONTROLS.find((c) => c.state === pick)!.what}
          </span>
          <input className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface" placeholder="Reason (optional)" aria-label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} />
          <span className="flex gap-gutter-xs">
            <Button variant="primary" className="py-0.5" disabled={busy} onClick={() => apply(pick)}>
              {busy ? "Applying…" : `Set ${CONTROLS.find((c) => c.state === pick)!.label}`}
            </Button>
            <Button className="py-0.5" disabled={busy} onClick={() => setPick(null)}>
              Cancel
            </Button>
          </span>
        </div>
      )}
      {error && (
        <span role="alert" className="text-error">
          {error}
        </span>
      )}
    </section>
  );
}

// ---- bottlenecks ----------------------------------------------------------------

const actionText: Record<Incident["allowedNextAction"], string> = {
  none: "Commander only watches it",
  notify_responsible_agent: "Commander tells the responsible agent (bounded tries)",
  owner_decision: "Needs your decision",
};

function IncidentItem({ i }: { i: Incident }) {
  return (
    <li className="rounded bg-surface-container-low p-gutter-sm flex flex-col gap-0.5">
      <span className="flex flex-wrap items-center gap-gutter-xs font-label text-label-sm">
        <Badge tone={i.allowedNextAction === "owner_decision" || i.escalated ? "warning" : "primary"}>{i.escalated ? "Needs you (tries used up)" : actionText[i.allowedNextAction]}</Badge>
        <span className="text-on-surface-variant">since {relativeTime(i.firstSeen)}</span>
      </span>
      <span className="font-title text-title-sm">{i.title}</span>
      <span className="font-body text-body-sm text-on-surface-variant">{i.impact}</span>
      <span className="font-body text-body-sm">Responsible: {i.responsibleActor}</span>
      {i.suppressed && <span className="font-body text-body-sm text-on-surface-variant">Not acted on: {i.suppressed}</span>}
      {i.attempts.length > 0 && (
        <span className="font-body text-body-sm text-on-surface-variant">
          {i.attempts.length} follow-up{i.attempts.length === 1 ? "" : "s"}, last {relativeTime(i.attempts.at(-1)!.at)} ({i.attempts.at(-1)!.result})
        </span>
      )}
      <details className="font-body text-body-sm">
        <summary className="cursor-pointer">Evidence</summary>
        <ul className="flex flex-col gap-0.5">
          {i.evidence.map((e, n) => (
            <li key={n} className="break-words">
              <span className="text-on-surface-variant">
                {e.source} · {relativeTime(e.observedAt)} · {e.confidence}:
              </span>{" "}
              {e.value}
            </li>
          ))}
        </ul>
      </details>
    </li>
  );
}

/** What the server-side observer found stuck, why, and who can unblock it. Unknown stays unknown. */
export function IncidentsPanel({ projectId }: { projectId: string }) {
  const v = usePolled((signal) => observeApi.incidents(projectId, signal), 20_000, [projectId]);
  const data: IncidentsView | null = v.data;
  const open = [...(data?.open ?? []), ...(data?.host.open ?? [])];
  const blind = (data?.coverage ?? []).filter((c) => c.note !== "observed");
  return (
    <section className="rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-sm" aria-label="Bottlenecks">
      <div className="flex items-center justify-between gap-gutter-sm">
        <h2 className="flex items-center gap-gutter-xs font-title text-title-sm">
          <Icon name="report" size={18} /> Bottlenecks
        </h2>
        {data?.evaluatedAt && <span className="font-label text-label-sm text-on-surface-variant">checked {relativeTime(data.evaluatedAt)}</span>}
      </div>
      {v.error && !data && <p className="font-body text-body-sm text-error">{v.error}</p>}
      {data && open.length === 0 && (
        <p className="font-body text-body-sm text-on-surface-variant">{data.evaluatedAt ? "Nothing stuck among what Commander can observe." : "Not checked yet."}</p>
      )}
      {open.length > 0 && (
        <ul className="flex flex-col gap-gutter-xs">
          {open.map((i) => (
            <IncidentItem key={i.id} i={i} />
          ))}
        </ul>
      )}
      {blind.length > 0 && (
        <details className="font-body text-body-sm">
          <summary className="cursor-pointer text-on-surface-variant">What Commander cannot see yet ({blind.length})</summary>
          <ul className="flex flex-col gap-0.5">
            {blind.map((c) => (
              <li key={c.rule}>
                <span className="font-mono text-mono-sm">{c.rule}</span>: {c.note}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(data?.resolved.length ?? 0) > 0 && <span className="font-label text-label-sm text-on-surface-variant">{data!.resolved.length} resolved recently</span>}
    </section>
  );
}
