import { useEffect, useMemo, useRef, useState } from "react";
import { ApiRequestError } from "../api/client";
import { type SwitchOperation, switchApi } from "../api/comms";
import { type AccountProcess, directApi, type LiveSession, type NativeAccount } from "../api/direct";
import { Badge, Button, Icon, type Tone } from "./ui";
import { stepStates, switchIsDone } from "./ProjectOps";

/*
 * Transfer: move several sessions (orch, tl, ...) to another of the owner's Claude accounts in one go.
 * Each move is the same recoverable switch as the per-session "Switch account" (checked first, verified
 * after); they run one after another so two restarts never compete, and the log shows every step.
 */

const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : String(e));
const keyOf = (s: Pick<LiveSession, "source" | "name">) => `${s.source}/${s.name}`;

type Row = { s: LiveSession; account: string };
/** A Claude Code process Commander found on an account that is not one of the sessions it can move. */
type Other = { source: string; sourceLabel: string; p: AccountProcess; why: string };
type Run = { key: string; name: string; state: "waiting" | "running" | "done"; op?: SwitchOperation; error?: string; skipped?: string };

export function accountLabel(config: string, list: NativeAccount[] | undefined): string {
  const a = list?.find((x) => x.config === config);
  const base = config === ".claude" ? "default sign-in" : config.replace(/^\.claude-/, "");
  return a?.email ? `${a.email} (${base})` : base;
}

const STOPPED = new Set(["failed", "interrupted"]);
const finished = (op: SwitchOperation) => switchIsDone(op) || STOPPED.has(op.step);

/** The box above "Agents & sessions". */
export function TransferPanel({ projectId, sessions, paused, onChanged }: { projectId: string; sessions: LiveSession[]; paused: boolean; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const movable = sessions.filter((s) => s.native && s.claude && !s.name.startsWith("signin-"));
  return (
    <section className="rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-sm" aria-label="Transfer">
      <div className="flex items-center justify-between gap-gutter-sm">
        <h2 className="flex items-center gap-gutter-xs font-title text-title-sm">
          <Icon name="swap_horiz" size={18} /> Transfer
        </h2>
        <Button variant="primary" className="py-1" disabled={paused || movable.length === 0} onClick={() => setOpen(true)}>
          <Icon name="swap_horiz" size={16} /> Transfer accounts
        </Button>
      </div>
      <p className="font-body text-body-sm text-on-surface-variant">
        {movable.length ? "Move several sessions to another Claude account at once." : "No session that can move between accounts was found yet."}
      </p>
      {open && (
        <TransferDialog
          projectId={projectId}
          all={sessions}
          sessions={movable}
          onClose={() => {
            setOpen(false);
            onChanged();
          }}
        />
      )}
    </section>
  );
}

function TransferDialog({ projectId, all, sessions, onClose }: { projectId: string; all: LiveSession[]; sessions: LiveSession[]; onClose: () => void }) {
  const [accounts, setAccounts] = useState<Record<string, NativeAccount[]>>({});
  const [procs, setProcs] = useState<Record<string, AccountProcess[] | string>>({});
  const [blocked, setBlocked] = useState<Map<string, SwitchOperation>>(new Map());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState<string | null>(null);
  const [interrupt, setInterrupt] = useState(false);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [running, setRunning] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const sources = [...new Set(all.filter((s) => s.sourceKind !== "commander").map((s) => s.source))];
    for (const src of sources) {
      directApi.nativeAccounts(projectId, src, true).then(
        (list) => alive.current && setAccounts((a) => ({ ...a, [src]: list })),
        (e: unknown) => alive.current && setLoadError(errText(e)),
      );
      // Every Claude Code process there, from Claude Code's own registry: also what Commander does not manage.
      directApi.nativeProcesses(projectId, src).then(
        (list) => alive.current && setProcs((p) => ({ ...p, [src]: list })),
        (e: unknown) => alive.current && setProcs((p) => ({ ...p, [src]: errText(e) })),
      );
    }
    // A session with a switch that is not finished cannot start another one: shown, not selectable.
    switchApi.list(projectId).then(
      (ops) => {
        const m = new Map<string, SwitchOperation>();
        for (const o of ops) if (!switchIsDone(o)) m.set(`${o.source}/${o.session}`, o);
        if (alive.current) setBlocked(m);
      },
      () => undefined,
    );
    dialog.current?.focus();
    return () => {
      alive.current = false;
    };
  }, [projectId, sessions]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !running) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [running, onClose]);

  // The account a session runs on now: what its running process uses (the registry), else what Commander recorded.
  const procOf = (s: LiveSession) => {
    const list = procs[s.source];
    return Array.isArray(list) ? list.find((p) => p.tmuxSession === s.name) : undefined;
  };
  const rows: Row[] = sessions.map((s) => ({ s, account: procOf(s)?.config ?? s.native?.account ?? ".claude" }));
  const others: Other[] = [];
  for (const [src, list] of Object.entries(procs)) {
    if (!Array.isArray(list)) continue;
    const label = all.find((s) => s.source === src)?.sourceLabel ?? src;
    for (const p of list) {
      if (sessions.some((s) => s.source === src && s.name === p.tmuxSession)) continue;
      const inTmux = p.tmuxSession ? all.find((s) => s.source === src && s.name === p.tmuxSession) : undefined;
      others.push({
        source: src,
        sourceLabel: label,
        p,
        why: p.tmuxSession
          ? inTmux
            ? `runs in tmux session "${p.tmuxSession}", which Commander does not track as a Claude Code session yet`
            : `runs in tmux session "${p.tmuxSession}" on another tmux server or window`
          : "runs outside tmux (a terminal of its own)",
      });
    }
  }
  const groups = useMemo(() => {
    const g = new Map<string, { rows: Row[]; others: Other[]; source: string }>();
    const at = (account: string, source: string) => g.get(account) ?? (g.set(account, { rows: [], others: [], source }), g.get(account)!);
    for (const r of rows) at(r.account, r.s.source).rows.push(r);
    for (const o of others) at(o.p.config, o.source).others.push(o);
    return [...g.entries()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, procs]);
  const scanning = Object.keys(procs).length < new Set(all.filter((s) => s.sourceKind !== "commander").map((s) => s.source)).size;
  const scanErrors = Object.entries(procs).filter(([, v]) => typeof v === "string") as Array<[string, string]>;
  const fromCommander = all.filter((s) => s.sourceKind === "commander" && s.direct);
  const chosen = rows.filter((r) => picked.has(keyOf(r.s)));
  // Accounts signed in where every chosen session runs (an account is a folder in that container user's home).
  const targets = useMemo(() => {
    if (!chosen.length) return [] as NativeAccount[];
    const lists = [...new Set(chosen.map((r) => r.s.source))].map((src) => accounts[src] ?? []);
    return (lists[0] ?? []).filter((a) => a.signedIn && lists.every((l) => l.some((b) => b.config === a.config && b.signedIn)));
  }, [chosen, accounts]);
  const labelFor = (config: string, source: string) => accountLabel(config, accounts[source]);
  const toggle = (k: string) => setPicked((p) => (p.has(k) ? new Set([...p].filter((x) => x !== k)) : new Set([...p, k])));

  const start = async () => {
    if (!target) return;
    const plan: Run[] = chosen.map((r) => ({ key: keyOf(r.s), name: r.s.name, state: "waiting", ...(r.account === target ? { state: "done" as const, skipped: "already on that account" } : {}) }));
    setRuns(plan);
    setRunning(true);
    const update = (key: string, patch: Partial<Run>) => alive.current && setRuns((rs) => (rs ?? []).map((r) => (r.key === key ? { ...r, ...patch } : r)));
    // One after another: each waits for the previous to be verified (or to stop) before it starts.
    for (const r of chosen) {
      if (!alive.current) return;
      if (r.account === target) continue;
      const key = keyOf(r.s);
      update(key, { state: "running" });
      try {
        let op = await switchApi.start(projectId, { source: r.s.source, session: r.s.name, account: target, mode: interrupt ? "interrupt" : "idle" });
        update(key, { op });
        while (!finished(op)) {
          await new Promise((res) => setTimeout(res, 1500));
          if (!alive.current) return;
          op = await switchApi.get(op.id);
          update(key, { op });
        }
        update(key, { state: "done", op });
      } catch (e) {
        update(key, { state: "done", error: errText(e) });
      }
    }
    if (alive.current) setRunning(false);
  };

  const ok = (r: Run) => r.skipped || r.op?.step === "committed";
  const done = runs && !running;
  const moved = runs?.filter((r) => r.op?.step === "committed").length ?? 0;
  const notMoved = runs?.filter((r) => !ok(r)).length ?? 0;
  const targetLabel = target ? (chosen[0] ? labelFor(target, chosen[0].s.source) : target) : "";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-gutter-md" style={{ background: "rgb(0 0 0 / 0.45)" }} onClick={() => !running && onClose()}>
      <div
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Transfer sessions to another account"
        className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-md bg-surface p-gutter-lg flex flex-col gap-gutter-md shadow-lg font-body text-body-md outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-gutter-sm">
          <h2 className="flex items-center gap-gutter-xs font-title text-title-md">
            <Icon name="swap_horiz" /> Transfer sessions to another account
          </h2>
          <Button variant="ghost" className="py-1" disabled={running} onClick={onClose} aria-label="Close">
            Close
          </Button>
        </div>

        {!runs && (
          <>
            <p className="text-on-surface-variant">Every session and the account it runs on now. Tick the ones to move.</p>
            {loadError && <p className="text-error">Could not read the accounts: {loadError}</p>}
            {scanning && <p className="text-on-surface-variant">Looking for every Claude Code process on these accounts…</p>}
            {scanErrors.map(([src, e]) => (
              <p key={src} className="text-on-surface-variant">
                Could not list every process in {src} ({e}). Only the sessions Commander knows are shown there; after an update, run docker-access.sh --refresh as root.
              </p>
            ))}
            {groups.map(([account, g]) => {
              const list = g.rows;
              const all2 = list.length > 0 && list.every((r) => picked.has(keyOf(r.s)));
              const label = labelFor(account, g.source);
              return (
                <fieldset key={account} className="flex flex-col gap-1 rounded bg-surface-container-low p-gutter-sm" aria-label={`On ${label}`}>
                  <div className="flex items-center justify-between gap-gutter-sm">
                    <span className="font-title text-title-sm">
                      On {label} · {list.length + g.others.length} running
                    </span>
                    {list.length > 0 && (
                      <button
                        type="button"
                        className="text-primary hover:underline font-label text-label-md"
                        onClick={() => setPicked((p) => (all2 ? new Set([...p].filter((k) => !list.some((r) => keyOf(r.s) === k))) : new Set([...p, ...list.filter((r) => !blocked.has(keyOf(r.s))).map((r) => keyOf(r.s))])))}
                      >
                        {all2 ? "Clear" : "Select all"}
                      </button>
                    )}
                  </div>
                  {list.map((r) => (
                    <label key={keyOf(r.s)} className="flex flex-wrap items-center gap-gutter-sm py-0.5">
                      <input type="checkbox" disabled={blocked.has(keyOf(r.s))} checked={picked.has(keyOf(r.s))} onChange={() => toggle(keyOf(r.s))} />
                      <span className="font-semibold">{r.s.name}</span>
                      <span className="text-on-surface-variant">{r.s.sourceLabel}</span>
                      {blocked.has(keyOf(r.s)) && <span className="text-warning basis-full ps-gutter-lg">has a switch that is not finished: recover it on its card first</span>}
                      <Badge tone={r.s.state === "working" ? "primary" : r.s.state === "waiting" ? "warning" : r.s.running ? "success" : "neutral"}>{r.s.running ? r.s.state : "stopped"}</Badge>
                    </label>
                  ))}
                  {g.others.map((o) => (
                    <div key={`${o.source}/${o.p.pid}`} className="flex flex-col py-0.5 ps-gutter-lg text-body-sm">
                      <span>
                        <span className="font-semibold">{o.p.tmuxSession ?? `process ${o.p.pid}`}</span> <span className="text-on-surface-variant">{o.sourceLabel} · pid {o.p.pid}{o.p.cwd ? ` · ${o.p.cwd}` : ""}</span>
                      </span>
                      <span className="text-on-surface-variant">Also uses this account: {o.why}. It cannot be moved from here.</span>
                    </div>
                  ))}
                </fieldset>
              );
            })}
            {fromCommander.length > 0 && (
              <p className="text-on-surface-variant text-body-sm">
                Sessions started from Commander ({fromCommander.map((s) => `${s.title}: ${s.direct!.account}`).join(", ")}) run on Commander&apos;s own accounts and are not moved here.
              </p>
            )}
            <p className="text-on-surface-variant text-body-sm">Subagents run inside their session and move with it.</p>

            {chosen.length > 0 && (
              <div className="flex flex-col gap-gutter-xs rounded bg-surface-container p-gutter-sm">
                <span className="font-title text-title-sm">Move {chosen.length === 1 ? chosen[0]!.s.name : `these ${chosen.length} sessions`} to which account?</span>
                {targets.length === 0 && <span className="text-on-surface-variant">{Object.keys(accounts).length ? "No account is signed in where all of them run." : "Reading the accounts…"}</span>}
                {targets.map((a) => (
                  <label key={a.config} className="flex items-center gap-gutter-sm">
                    <input type="radio" name="transfer-target" checked={target === a.config} onChange={() => setTarget(a.config)} />
                    {labelFor(a.config, chosen[0]!.s.source)}
                    {chosen.every((r) => r.account === a.config) && <span className="text-on-surface-variant">(they already use it)</span>}
                  </label>
                ))}
                <label className="flex items-center gap-gutter-sm text-on-surface-variant">
                  <input type="checkbox" checked={interrupt} onChange={(e) => setInterrupt(e.target.checked)} /> Interrupt a session that is busy (otherwise a busy one is skipped and keeps working)
                </label>
                <Button variant="primary" className="self-start" disabled={!target || chosen.every((r) => r.account === target)} onClick={() => void start()}>
                  <Icon name="swap_horiz" size={16} /> Move {chosen.length} {chosen.length === 1 ? "session" : "sessions"}
                </Button>
              </div>
            )}
          </>
        )}

        {runs && (
          <div className="flex flex-col gap-gutter-sm" aria-live="polite">
            <span className="font-title text-title-sm">Moving to {targetLabel}</span>
            <ol className="flex flex-col gap-gutter-sm">
              {runs.map((r) => (
                <TransferRow key={r.key} run={r} />
              ))}
            </ol>
            {done && notMoved === 0 && (
              <p role="status" className="p-gutter-sm rounded bg-success-container text-on-success-container font-title text-title-sm flex items-center gap-gutter-xs">
                <Icon name="check_circle" /> Transfer complete: {moved === runs.length ? `all ${moved}` : `${moved}`} {moved === 1 ? "session" : "sessions"} moved to {targetLabel} and verified.
              </p>
            )}
            {done && notMoved > 0 && (
              <p role="alert" className="p-gutter-sm rounded bg-warning-container text-on-warning-container">
                {moved} moved, {notMoved} not moved. Each one above says why; a session that stopped part-way can be recovered from its card or from "Unfinished account switches".
              </p>
            )}
            {done && (
              <Button className="self-start" onClick={onClose}>
                Close
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const rowTone = (r: Run): Tone => (r.skipped || r.op?.step === "committed" ? "success" : r.error || (r.op && STOPPED.has(r.op.step)) ? "error" : r.op?.step === "refused" ? "warning" : r.state === "running" ? "primary" : "neutral");
const rowText = (r: Run): string =>
  r.skipped ? "skipped" : r.error ? "error" : r.op?.step === "committed" ? "moved" : r.op?.step === "refused" ? "not moved" : r.op && STOPPED.has(r.op.step) ? "stopped part-way" : r.state === "running" ? "moving…" : "waiting";

function TransferRow({ run }: { run: Run }) {
  const steps = run.op ? stepStates(run.op) : [];
  const current = steps.find((s) => s.state === "running");
  return (
    <li className="rounded bg-surface-container-low p-gutter-sm flex flex-col gap-1">
      <span className="flex items-center gap-gutter-xs">
        <span className="font-semibold">{run.name}</span>
        <Badge tone={rowTone(run)}>{rowText(run)}</Badge>
        {current && <span className="text-on-surface-variant font-body text-body-sm">{current.label}…</span>}
      </span>
      {run.skipped && <span className="text-on-surface-variant font-body text-body-sm">{run.skipped}</span>}
      {run.error && <span className="text-error font-body text-body-sm">{run.error}</span>}
      {steps.length > 0 && (
        <ol className="flex flex-col gap-0.5 font-body text-body-sm">
          {steps
            .filter((s) => s.state !== "pending")
            .map((s) => (
              <li key={s.step} className="flex items-start gap-gutter-xs">
                <Icon name={s.state === "done" ? "check_circle" : s.state === "failed" ? "error" : "sync"} size={16} />
                <span className={s.state === "failed" ? "text-error" : ""}>
                  {s.label}
                  {s.detail && <span className="block text-on-surface-variant break-words">{s.detail}</span>}
                </span>
              </li>
            ))}
        </ol>
      )}
      {run.op?.failure?.reason && run.op.step !== "committed" && <span className="text-error font-body text-body-sm break-words">{run.op.failure.reason}</span>}
    </li>
  );
}
