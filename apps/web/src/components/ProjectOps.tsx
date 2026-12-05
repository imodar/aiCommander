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
import { directApi } from "../api/direct";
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
/** Read and nothing left to do (a request: done or declined), withdrawn or expired: off the open list. */
export function messageFinished(m: CommsMessage): boolean {
  if (m.status === "cancelled" || m.status === "expired") return true;
  if (m.status !== "received" && m.status !== "replied") return false;
  if (m.kind === "request") return m.actionState === "done" || m.actionState === "declined";
  return true;
}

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
  const all = [...(msgs.data?.messages ?? [])].reverse();
  const shown = all.filter((m) => !messageFinished(m)).slice(0, 20);
  const finished = all.filter(messageFinished).slice(0, 10);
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
      {finished.length > 0 && (
        <details className="font-body text-body-sm">
          <summary className="cursor-pointer text-on-surface-variant">Finished ({finished.length} latest)</summary>
          <ul className="flex flex-col gap-gutter-xs mt-1" aria-label="Finished messages">
            {finished.map((m) => (
              <MessageItem key={m.id} m={m} onChanged={msgs.refresh} />
            ))}
          </ul>
        </details>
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
  owner_decision: "Needs you",
};

const ISO = /\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\b/g;
/** Times as people read them: ISO stamps become "3h ago", long second counts become hours or days. */
export function humanize(text: string, now = Date.now()): string {
  return text.replace(ISO, (iso) => relativeTime(iso, now)).replace(/\b(\d{3,}) s\b/g, (_m, n: string) => {
    const s = Number(n);
    return s < 5400 ? `${Math.round(s / 60)} min` : s < 129_600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86_400)} d`;
  });
}

const needsOwner = (i: Incident) => i.allowedNextAction === "owner_decision" || i.escalated;

/** Most basic cause first: an agent that is not running explains every unread message to it. */
const ROOT_ORDER = ["runtime-down", "account-limit", "blocked-prompt", "inbox-tools-hidden", "communication-broken", "lost-heartbeat", "message-queued", "urgent-unread"];
const rank = (i: Incident) => {
  const n = ROOT_ORDER.indexOf(i.rule);
  return n < 0 ? ROOT_ORDER.length : n;
};

export interface IncidentGroup {
  agent: { name: string; key: string | null };
  root: Incident;
  items: Incident[];
}

/** One card per agent for what needs the owner; the rest stays one item each. Pure, for tests. */
export function groupIncidents(open: Incident[]): { groups: IncidentGroup[]; single: Incident[] } {
  const by = new Map<string, Incident[]>();
  const single: Incident[] = [];
  for (const i of open) {
    if (i.agent?.name && needsOwner(i)) by.set(i.agent.name, [...(by.get(i.agent.name) ?? []), i]);
    else single.push(i);
  }
  const groups: IncidentGroup[] = [];
  for (const items of by.values()) {
    if (items.length === 1) {
      single.push(items[0]!);
      continue;
    }
    const sorted = [...items].sort((a, b) => rank(a) - rank(b) || a.firstSeen.localeCompare(b.firstSeen));
    const root = sorted[0]!;
    const key = sorted.find((i) => i.agent?.key)?.agent?.key ?? null;
    groups.push({ agent: { name: root.agent!.name, key }, root, items: sorted });
  }
  return { groups, single };
}

/** What the owner does about a group, in one line, and whether Commander can do it with one button. */
export function groupAdvice(g: IncidentGroup): { title: string; action: string; button: "start" | "restart" | null } {
  const n = g.agent.name;
  switch (g.root.rule) {
    case "runtime-down":
      return { title: `${n} is not running`, action: `Start ${n}; it then reads what waits for it.`, button: "start" };
    case "inbox-tools-hidden":
    case "communication-broken":
      return { title: `${n} cannot read its messages`, action: `Restart ${n} so it loads Commander's tools, then it reads what waits for it.`, button: "restart" };
    case "blocked-prompt":
      return { title: g.root.title, action: `Open ${n} on this screen and answer its question.`, button: null };
    case "account-limit":
      return { title: g.root.title, action: `Wait for the limit to reset, or switch ${n} to another account.`, button: null };
    case "lost-heartbeat":
      return { title: g.root.title, action: `Open ${n} on this screen and check it is still working.`, button: null };
    default:
      return { title: `${n} is not reading its messages`, action: `Open ${n} on this screen and check what it is doing; restart it if it is stuck.`, button: "restart" };
  }
}

/** How many messages wait on the agent, and how many of them are urgent. */
function waitingLine(g: IncidentGroup): string | null {
  const queued = g.items.find((i) => i.rule === "message-queued");
  const count = queued ? Number(/^(\d+) message/.exec(queued.title)?.[1] ?? 0) : 0;
  const urgent = g.items.filter((i) => i.rule === "urgent-unread").length;
  const total = Math.max(count, urgent);
  if (!total) return null;
  return `${total} message${total === 1 ? "" : "s"} wait for it${urgent ? `, ${urgent} of them high priority` : ""}.`;
}

function EvidenceList({ i }: { i: Incident }) {
  const rows = i.evidence.filter((e) => e.value.trim());
  if (!rows.length) return null;
  return (
    <ul className="flex flex-col gap-0.5 ps-gutter-sm">
      {rows.map((e, n) => (
        <li key={n} className="break-words text-on-surface-variant">
          {e.source} · {relativeTime(e.observedAt)}: {humanize(e.value)}
        </li>
      ))}
    </ul>
  );
}

/** Retry, Dismiss and (for a message nobody reads) Withdraw: what the owner can do about any bottleneck. */
function IncidentActions({ projectId, ids, retryId, messageId, onChanged }: { projectId: string; ids: string[]; retryId: string; messageId?: string | null; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const go = (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    setError(null);
    fn().then(
      () => {
        setBusy(null);
        onChanged();
      },
      (e: unknown) => {
        setBusy(null);
        setError(e instanceof ApiRequestError ? e.message : String(e));
      },
    );
  };
  return (
    <span className="flex flex-wrap items-center gap-gutter-xs">
      <Button className="py-0.5" disabled={!!busy} title="Check again now; Commander's reminders to the agent start again" onClick={() => go("retry", () => observeApi.retry(projectId, retryId))}>
        <Icon name="sync" size={16} /> {busy === "retry" ? "Checking…" : "Retry"}
      </Button>
      {messageId && (
        <Button className="py-0.5" disabled={!!busy} title="Withdraw the message: its sender stops waiting on it" onClick={() => go("withdraw", () => commsApi.cancel(messageId, "withdrawn by the owner from Bottlenecks"))}>
          {busy === "withdraw" ? "Withdrawing…" : "Withdraw message"}
        </Button>
      )}
      <Button className="py-0.5" disabled={!!busy} title="Hide it; it shows again if anything about it changes" onClick={() => go("dismiss", () => Promise.all(ids.map((id) => observeApi.dismiss(projectId, id))))}>
        {busy === "dismiss" ? "Hiding…" : "Dismiss"}
      </Button>
      {error && (
        <span role="alert" className="font-body text-body-sm text-error">
          {error}
        </span>
      )}
    </span>
  );
}

const messageOf = (i: Incident) => (i.subject.startsWith("message:") ? i.subject.slice(8) : null);

function IncidentItem({ i, projectId, onChanged }: { i: Incident; projectId: string; onChanged: () => void }) {
  const hasEvidence = i.evidence.some((e) => e.value.trim());
  return (
    <li className="rounded bg-surface-container-low p-gutter-sm flex flex-col gap-0.5">
      <span className="flex flex-wrap items-center gap-gutter-xs font-label text-label-sm">
        <Badge tone={needsOwner(i) ? "warning" : "primary"}>{i.escalated ? "Needs you (tries used up)" : actionText[i.allowedNextAction]}</Badge>
        <span className="text-on-surface-variant">since {relativeTime(i.firstSeen)}</span>
      </span>
      <span className="font-title text-title-sm">{humanize(i.title)}</span>
      <span className="font-body text-body-sm text-on-surface-variant">{humanize(i.impact)}</span>
      {i.responsibleActor !== "owner" && <span className="font-body text-body-sm">Responsible: {i.responsibleActor}</span>}
      {i.suppressed && <span className="font-body text-body-sm text-on-surface-variant">Not acted on: {humanize(i.suppressed)}</span>}
      {i.attempts.length > 0 && (
        <span className="font-body text-body-sm text-on-surface-variant">
          Commander reminded {i.responsibleActor} {i.attempts.length} time{i.attempts.length === 1 ? "" : "s"}, last {relativeTime(i.attempts.at(-1)!.at)}
        </span>
      )}
      {hasEvidence && (
        <details className="font-body text-body-sm">
          <summary className="cursor-pointer">Evidence</summary>
          <EvidenceList i={i} />
        </details>
      )}
      <IncidentActions projectId={projectId} ids={[i.id]} retryId={i.id} messageId={messageOf(i)} onChanged={onChanged} />
    </li>
  );
}

function GroupItem({ g, projectId, onChanged }: { g: IncidentGroup; projectId: string; onChanged: () => void }) {
  const advice = groupAdvice(g);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const since = g.items.reduce((a, i) => (i.firstSeen < a ? i.firstSeen : a), g.root.firstSeen);
  const waiting = waitingLine(g);
  const key = g.agent.key;
  const cut = key ? key.lastIndexOf("/") : -1;
  const target = key && cut > 0 ? { source: key.slice(0, cut), session: key.slice(cut + 1) } : null;
  const run = () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    setConfirm(false);
    directApi.startNative(projectId, target).then(
      (r) => {
        setBusy(false);
        setNote(`${r.restarted ? "Restarted" : "Started"}. This clears once ${g.agent.name} reads its messages.`);
      },
      (e: unknown) => {
        setBusy(false);
        setError(e instanceof ApiRequestError ? e.message : String(e));
      },
    );
  };
  const label = advice.button === "start" ? `Start ${g.agent.name}` : `Restart ${g.agent.name}`;
  return (
    <li className="rounded bg-surface-container-low p-gutter-sm flex flex-col gap-gutter-xs" data-testid="incident-group">
      <span className="flex flex-wrap items-center gap-gutter-xs font-label text-label-sm">
        <Badge tone="warning">Needs you</Badge>
        <span className="text-on-surface-variant">since {relativeTime(since)}</span>
      </span>
      <span className="font-title text-title-sm">{advice.title}</span>
      {waiting && <span className="font-body text-body-sm">{waiting}</span>}
      <span className="font-body text-body-sm">
        <span className="font-semibold">What to do: </span>
        {advice.action}
      </span>
      {advice.button && target && !note && (
        <span className="flex flex-wrap items-center gap-gutter-xs">
          {advice.button === "restart" && !confirm ? (
            <Button className="py-0.5" disabled={busy} onClick={() => setConfirm(true)}>
              <Icon name="sync" size={16} /> {label}
            </Button>
          ) : (
            <Button variant="primary" className="py-0.5" disabled={busy} onClick={run}>
              <Icon name={advice.button === "start" ? "play_arrow" : "sync"} size={16} /> {busy ? "Working…" : advice.button === "restart" ? `Yes, restart ${g.agent.name}` : label}
            </Button>
          )}
          {confirm && (
            <>
              <span className="font-body text-body-sm text-on-surface-variant">What it is doing now stops; it continues its own conversation.</span>
              <Button className="py-0.5" onClick={() => setConfirm(false)}>
                Cancel
              </Button>
            </>
          )}
        </span>
      )}
      {note && <span className="font-body text-body-sm text-success">{note}</span>}
      {error && (
        <span role="alert" className="font-body text-body-sm text-error">
          {error}
        </span>
      )}
      <IncidentActions projectId={projectId} ids={g.items.map((i) => i.id)} retryId={g.root.id} onChanged={onChanged} />
      <details className="font-body text-body-sm">
        <summary className="cursor-pointer text-on-surface-variant">Details ({g.items.length})</summary>
        <ul className="flex flex-col gap-gutter-xs mt-1">
          {g.items.map((i) => (
            <li key={i.id} className="flex flex-col gap-0.5">
              <span className="font-semibold">{humanize(i.title)}</span>
              <span className="text-on-surface-variant">{humanize(i.impact)}</span>
              <EvidenceList i={i} />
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
  const { groups, single } = groupIncidents(open);
  const blind = (data?.coverage ?? []).filter((c) => c.note !== "observed" && c.rule.trim() && c.note.trim());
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
          {groups.map((g) => (
            <GroupItem key={g.agent.name} g={g} projectId={projectId} onChanged={v.refresh} />
          ))}
          {single.map((i) => (
            <IncidentItem key={i.id} i={i} projectId={projectId} onChanged={v.refresh} />
          ))}
        </ul>
      )}
      {blind.length > 0 && (
        <details className="font-body text-body-sm">
          <summary className="cursor-pointer text-on-surface-variant">What Commander cannot see yet ({blind.length})</summary>
          <ul className="flex flex-col gap-0.5">
            {blind.map((c) => (
              <li key={c.rule}>
                <span className="font-mono text-mono-sm">{c.rule}</span>: {humanize(c.note)}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(data?.resolved.length ?? 0) > 0 && <span className="font-label text-label-sm text-on-surface-variant">{data!.resolved.length} resolved recently</span>}
    </section>
  );
}
