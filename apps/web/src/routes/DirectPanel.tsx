import type { Account } from "@aicommander/contracts";
import { useCallback, useEffect, useState } from "react";
import { ApiRequestError } from "../api/client";
import { type ChannelConnect, type ChannelMember, directApi, type SourceView, type TmuxSourceConfig } from "../api/direct";
import { api } from "../api/endpoints";
import { DirectTerminal } from "../components/DirectTerminal";
import { Badge, Button, Icon, Loading, StateBox } from "../components/ui";
import { relativeTime } from "../lib/format";

/*
 * Direct mode (the default): pick a native Claude Code session and type into it. No advisor, no
 * relay, no extra model call: Commander is only the terminal. Sessions already running in tmux
 * (for example orch and tl) are opened as they are, never restarted or duplicated.
 */

interface Open {
  source: string;
  session: string;
  label: string;
  watchOnly: boolean;
}

export function DirectPanel({ projectId }: { projectId: string }) {
  const [view, setView] = useState<{ sources: SourceView[]; paused: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const [showSources, setShowSources] = useState(false);
  const [members, setMembers] = useState<ChannelMember[]>([]);
  const [connecting, setConnecting] = useState<{ source: string; session: string } | null>(null);

  const reload = useCallback(() => {
    directApi.channel(projectId).then((c) => setMembers(c.members), () => setMembers([]));
    directApi.view(projectId).then(
      (v) => {
        setView(v);
        setError(null);
      },
      (e: unknown) => setError(e instanceof ApiRequestError ? e.message : String(e)),
    );
  }, [projectId]);
  useEffect(reload, [reload]);

  return (
    <div className="flex-1 min-h-0 flex lg:gap-gutter-lg">
      <aside className={`${open ? "hidden lg:flex" : "flex"} w-full lg:w-80 shrink-0 flex-col lg:rounded-md bg-surface-container-lowest min-h-0 overflow-y-auto`} aria-label="Native sessions">
        <div className="flex items-center justify-between gap-gutter-sm px-gutter-md py-gutter-sm border-b border-outline-variant">
          <h2 className="font-title text-title-sm">Claude Code sessions</h2>
          <div className="flex gap-1">
            <Button onClick={reload} className="py-1 px-gutter-sm" title="Refresh"><Icon name="sync" size={16} /></Button>
            <Button onClick={() => setShowSources((v) => !v)} className="py-1 px-gutter-sm" title="Where Commander looks for sessions"><Icon name="dns" size={16} /></Button>
          </div>
        </div>
        <p className="px-gutter-md pt-gutter-sm font-body text-body-sm text-on-surface-variant">
          Direct: what you type goes straight to the session, exactly as typed. Claude Code answers, asks and requests permissions in its own terminal.
        </p>
        {view?.paused && (
          <p role="status" className="mx-gutter-md mt-gutter-sm p-gutter-sm rounded bg-warning-container text-on-warning-container font-body text-body-sm">
            AI actions are paused (Backup &amp; Recovery): terminals open watch-only.
          </p>
        )}
        {error && <p role="alert" className="m-gutter-md font-body text-body-sm text-error">{error}</p>}
        {!view && !error && <Loading />}
        {showSources && <SourcesEditor projectId={projectId} onSaved={reload} />}
        {view?.sources.map((src) => (
          <section key={src.id} className="px-gutter-md py-gutter-sm flex flex-col gap-gutter-xs" aria-label={src.label}>
            <div className="flex items-center justify-between gap-gutter-xs">
              <h3 className="font-label text-label-md text-primary truncate">{src.label}</h3>
              <Badge tone={src.state === "ok" ? "neutral" : "error"}>{src.kind}</Badge>
            </div>
            {src.error && <p className="font-mono text-mono-sm text-error break-words">{src.error}</p>}
            {src.setup && src.state === "error" && (
              <details className="font-body text-body-sm" open>
                <summary className="cursor-pointer">allow this container (run once as root)</summary>
                <pre className="mt-1 p-gutter-xs rounded bg-surface-container-low font-mono text-mono-sm whitespace-pre-wrap break-all">{src.setup}</pre>
              </details>
            )}
            {src.sudoers && src.state === "error" && (
              <details className="font-body text-body-sm">
                <summary className="cursor-pointer">sudoers rule this source needs</summary>
                <pre className="mt-1 p-gutter-xs rounded bg-surface-container-low font-mono text-mono-sm whitespace-pre-wrap break-all">{src.sudoers}</pre>
              </details>
            )}
            {src.state === "ok" && src.sessions.length === 0 && <p className="font-body text-body-sm text-on-surface-variant">No sessions.</p>}
            {src.sessions.map((s) => {
              const label = s.direct ? s.direct.title : `${s.name}${src.kind === "commander" ? "" : ` · ${src.label}`}`;
              const member = members.find((m) => m.source === src.id && m.session === s.name);
              return (
                <article key={s.name} className="rounded bg-surface-container-low p-gutter-sm flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-gutter-xs">
                    <span className="font-title text-title-sm truncate">{label}</span>
                    {s.claude ? <Badge tone="primary">Claude Code</Badge> : <Badge>{s.command || "shell"}</Badge>}
                  </div>
                  <p className="font-mono text-mono-sm text-on-surface-variant truncate" title={s.path}>{s.name} · {s.path}</p>
                  {s.direct && (
                    <p className="font-body text-body-sm text-on-surface-variant">
                      {s.direct.account} · {s.direct.running ? "running" : "stopped, resumes natively when opened"}
                    </p>
                  )}
                  <p className="font-body text-body-sm text-on-surface-variant">
                    {member ? (
                      <>Agent channel: <span className="font-mono text-mono-sm">{member.name}</span></>
                    ) : src.kind === "commander" ? (
                      "Agent channel: connects the next time it starts"
                    ) : (
                      "Not connected to the agent channel"
                    )}
                  </p>
                  {s.attachedClients > 0 && <p className="font-body text-body-sm text-on-surface-variant">Also open in {s.attachedClients} other terminal{s.attachedClients > 1 ? "s" : ""}</p>}
                  {s.createdAt && <p className="font-body text-body-sm text-on-surface-variant">Started {relativeTime(s.createdAt)}</p>}
                  <div className="flex flex-wrap gap-gutter-xs pt-1">
                    <Button variant="primary" className="py-1" onClick={() => setOpen({ source: src.id, session: s.name, label, watchOnly: false })}>
                      <Icon name="terminal" size={16} /> Open
                    </Button>
                    <Button className="py-1" onClick={() => setOpen({ source: src.id, session: s.name, label, watchOnly: true })}>
                      <Icon name="lock" size={16} /> Watch
                    </Button>
                    {src.kind !== "commander" && !member && (
                      <Button className="py-1" onClick={() => setConnecting({ source: src.id, session: s.name })} title="Let this session talk to Commander and the other agents">
                        <Icon name="hub" size={16} /> Connect
                      </Button>
                    )}
                    {src.kind !== "commander" && member && (
                      <Button
                        className="py-1"
                        onClick={() => {
                          if (!window.confirm(`Disconnect "${member.name}" from the agent channel? Its token stops working.`)) return;
                          void directApi.disconnect(member.id).then(reload, (e: unknown) => setError(e instanceof ApiRequestError ? e.message : String(e)));
                        }}
                      >
                        Disconnect
                      </Button>
                    )}
                    {s.direct && (
                      <Button
                        className="py-1"
                        onClick={() => {
                          if (!window.confirm(`End "${label}"? Claude Code stops. Its conversation stays on disk.`)) return;
                          void directApi.end(s.direct!.id).then(reload, (e: unknown) => setError(e instanceof ApiRequestError ? e.message : String(e)));
                          if (open?.session === s.name) setOpen(null);
                        }}
                      >
                        End
                      </Button>
                    )}
                  </div>
                  {connecting?.source === src.id && connecting.session === s.name && (
                    <ConnectSession projectId={projectId} source={src.id} session={s.name} onDone={() => { setConnecting(null); reload(); }} />
                  )}
                </article>
              );
            })}
            {src.kind === "commander" && <StartSession projectId={projectId} disabled={!!view?.paused} onStarted={(name, title) => { reload(); setOpen({ source: "commander", session: name, label: title, watchOnly: false }); }} />}
          </section>
        ))}
      </aside>
      <section className={`${open ? "flex" : "hidden lg:flex"} flex-1 min-w-0 flex-col min-h-0 lg:rounded-md bg-surface-container-lowest overflow-hidden`} aria-label="Terminal">
        {open ? (
          <DirectTerminal
            key={`${open.source}/${open.session}/${open.watchOnly}`}
            projectId={projectId}
            source={open.source}
            session={open.session}
            label={open.label}
            watchOnly={open.watchOnly}
            onClose={() => {
              setOpen(null);
              reload();
            }}
          />
        ) : (
          <StateBox icon="terminal" title="Open a session">
            Pick a Claude Code session on the left, or start one in this project&apos;s folder. You talk to Claude Code itself: no advisor, no rewriting. Choose Advisor or Collaboration above only when you want them.
          </StateBox>
        )}
      </section>
    </div>
  );
}

/** Connects an existing session (orch, tl, ...) to the agent channel. The token is shown once. */
function ConnectSession({ projectId, source, session, onDone }: { projectId: string; source: string; session: string; onDone: () => void }) {
  const [name, setName] = useState(session);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ChannelConnect | null>(null);
  const [pick, setPick] = useState(0);
  if (result) {
    const cmd = result.commands[pick] ?? result.commands[0];
    return (
      <div className="mt-1 flex flex-col gap-gutter-xs font-body text-body-sm">
        <p>
          Run this once in <span className="font-mono text-mono-sm">{session}</span>&apos;s own folder, as the user that runs it (inside its container for a container session). The token is shown only now.
        </p>
        {result.commands.length > 1 && (
          <label className="flex flex-col gap-1">
            <span className="text-on-surface-variant">Address the session can reach</span>
            <select className="rounded border border-outline-variant bg-surface px-gutter-xs py-1" value={pick} onChange={(e) => setPick(Number(e.target.value))}>
              {result.commands.map((c, i) => (
                <option key={c.url} value={i}>{c.url}</option>
              ))}
            </select>
          </label>
        )}
        <pre className="p-gutter-xs rounded bg-surface-container font-mono text-mono-sm whitespace-pre-wrap break-all" aria-label="Command to connect">{cmd?.command}</pre>
        <p className="text-on-surface-variant">
          Claude Code loads MCP servers when it starts, so the tools appear after that session restarts (or in its next session). Commander does not restart it for you.
        </p>
        <div className="flex gap-gutter-xs">
          <Button className="py-1" onClick={() => void navigator.clipboard?.writeText(cmd?.command ?? "")}>Copy</Button>
          <Button variant="primary" className="py-1" onClick={onDone}>Done</Button>
        </div>
      </div>
    );
  }
  return (
    <form
      className="mt-1 flex flex-col gap-gutter-xs font-body text-body-sm"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        directApi.connect(projectId, { source, session, name: name.trim() }).then(setResult, (err: unknown) => setError(err instanceof ApiRequestError ? err.message : String(err))).finally(() => setBusy(false));
      }}
    >
      <label className="flex flex-col gap-1">
        <span className="text-on-surface-variant">Name other agents use for it</span>
        <input className="rounded border border-outline-variant bg-surface px-gutter-xs py-1 font-mono text-mono-sm" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} required pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" />
      </label>
      {error && <p role="alert" className="text-error">{error}</p>}
      <div className="flex gap-gutter-xs">
        <Button type="submit" variant="primary" className="py-1" disabled={busy}>Create token</Button>
        <Button className="py-1" onClick={onDone}>Cancel</Button>
      </div>
    </form>
  );
}

function StartSession({ projectId, disabled, onStarted }: { projectId: string; disabled: boolean; onStarted: (name: string, title: string) => void }) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [accountId, setAccountId] = useState("");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    api.accounts(ac.signal).then((o) => setAccounts((o.data?.accounts ?? []).filter((a) => a.kind === "claude-cli")), () => setAccounts([]));
    return () => ac.abort();
  }, []);
  return (
    <form
      className="mt-gutter-xs flex flex-col gap-gutter-xs rounded border border-dashed border-outline-variant p-gutter-sm"
      aria-label="Start a Claude Code session"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        const t = title.trim() || "Claude Code";
        directApi.start(projectId, { accountId: accountId || null, title: t }).then(
          (r) => {
            setBusy(false);
            setTitle("");
            onStarted(r.name, t);
          },
          (err: unknown) => {
            setBusy(false);
            setError(err instanceof ApiRequestError ? err.message : String(err));
          },
        );
      }}
    >
      <span className="font-label text-label-sm text-on-surface-variant">New Claude Code session in this project&apos;s folder</span>
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Name (optional)" maxLength={120} className="rounded bg-surface-container-low border border-outline-variant px-gutter-sm py-1 font-body text-body-sm" aria-label="Session name" />
      <select value={accountId} onChange={(e) => setAccountId(e.target.value)} className="rounded bg-surface-container-low border border-outline-variant px-gutter-sm py-1 font-body text-body-sm" aria-label="Claude account">
        <option value="">This server&apos;s default Claude sign-in</option>
        {(accounts ?? []).map((a) => (
          <option key={a.id} value={a.id}>{a.label}{a.status.identity ? ` (${a.status.identity})` : ""}</option>
        ))}
      </select>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      <Button type="submit" variant="primary" disabled={busy || disabled} className="py-1">
        <Icon name="add" size={16} /> Start
      </Button>
    </form>
  );
}

const blank: TmuxSourceConfig = { id: "", label: "", kind: "docker", helper: true };

function SourcesEditor({ projectId, onSaved }: { projectId: string; onSaved: () => void }) {
  const [list, setList] = useState<TmuxSourceConfig[] | null>(null);
  const [draft, setDraft] = useState<TmuxSourceConfig>(blank);
  const [onlyHere, setOnlyHere] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    directApi.sources().then(setList, (e: unknown) => setError(e instanceof ApiRequestError ? e.message : String(e)));
  }, []);
  const save = (next: TmuxSourceConfig[]) =>
    directApi.setSources(next).then(
      (l) => {
        setList(l);
        setError(null);
        onSaved();
      },
      (e: unknown) => setError(e instanceof ApiRequestError ? e.message : String(e)),
    );
  const clean = (d: TmuxSourceConfig): TmuxSourceConfig => {
    const out: TmuxSourceConfig = { id: d.id.trim().toLowerCase(), label: d.label.trim() || d.id.trim(), kind: d.kind };
    if (d.socket?.trim()) out.socket = d.socket.trim();
    if (d.kind === "docker") {
      if (d.container?.trim()) out.container = d.container.trim();
      if (d.user?.trim()) out.user = d.user.trim();
      if (d.helper) out.helper = true;
      else if (d.sudo) out.sudo = true;
    }
    if (onlyHere) out.projectId = projectId;
    return out;
  };
  const field = "rounded bg-surface-container-low border border-outline-variant px-gutter-sm py-1 font-body text-body-sm";
  return (
    <section className="mx-gutter-md my-gutter-sm p-gutter-sm rounded border border-outline-variant flex flex-col gap-gutter-xs" aria-label="Session sources">
      <h3 className="font-label text-label-md">Where to find existing sessions</h3>
      <p className="font-body text-body-sm text-on-surface-variant">A tmux server on this machine, or inside a container. Commander only lists and attaches; it never starts or restarts these sessions.</p>
      {list?.map((s) => (
        <div key={s.id} className="flex items-start justify-between gap-gutter-xs">
          <div className="min-w-0">
            <p className="font-title text-title-sm truncate">{s.label}</p>
            <p className="font-mono text-mono-sm text-on-surface-variant break-all">
              {s.kind === "docker" ? `${s.helper ? "(docker helper) " : s.sudo ? "sudo " : ""}docker exec ${s.user ? `-u ${s.user} ` : ""}${s.container} tmux` : "tmux"}{s.socket ? ` -L ${s.socket}` : ""}
            </p>
            {s.setup && (
              <details className="font-body text-body-sm">
                <summary className="cursor-pointer">allow it (run once as root)</summary>
                <pre className="mt-1 p-gutter-xs rounded bg-surface-container-low font-mono text-mono-sm whitespace-pre-wrap break-all">{s.setup}</pre>
              </details>
            )}
            {s.sudoers && (
              <details className="font-body text-body-sm">
                <summary className="cursor-pointer">sudoers rule (install as root)</summary>
                <pre className="mt-1 p-gutter-xs rounded bg-surface-container-low font-mono text-mono-sm whitespace-pre-wrap break-all">{s.sudoers}</pre>
              </details>
            )}
          </div>
          <Button className="py-0.5 px-gutter-sm" onClick={() => void save(list.filter((x) => x.id !== s.id))}>Remove</Button>
        </div>
      ))}
      <form
        className="flex flex-col gap-gutter-xs pt-gutter-xs border-t border-outline-variant"
        onSubmit={(e) => {
          e.preventDefault();
          if (!list) return;
          void save([...list, clean(draft)]).then(() => setDraft(blank));
        }}
      >
        <div className="grid grid-cols-2 gap-gutter-xs">
          <input className={field} value={draft.id} onChange={(e) => setDraft({ ...draft, id: e.target.value })} placeholder="id (lane1)" aria-label="Source id" required />
          <input className={field} value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} placeholder="Label" aria-label="Label" />
          <select className={field} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as "local" | "docker" })} aria-label="Kind">
            <option value="docker">In a container</option>
            <option value="local">On this machine</option>
          </select>
          <input className={field} value={draft.socket ?? ""} onChange={(e) => setDraft({ ...draft, socket: e.target.value })} placeholder="tmux -L socket (optional)" aria-label="Socket" />
          {draft.kind === "docker" && (
            <>
              <input className={field} value={draft.container ?? ""} onChange={(e) => setDraft({ ...draft, container: e.target.value })} placeholder="container (lane1)" aria-label="Container" required />
              <input className={field} value={draft.user ?? ""} onChange={(e) => setDraft({ ...draft, user: e.target.value })} placeholder="user in container (optional)" aria-label="User" />
            </>
          )}
        </div>
        {draft.kind === "docker" && (
          <label className="flex flex-col gap-1 font-body text-body-sm">
            <span className="text-on-surface-variant">How Commander reaches docker</span>
            <select
              className={field}
              aria-label="Docker access"
              value={draft.helper ? "helper" : draft.sudo ? "sudo" : "direct"}
              onChange={(e) => setDraft({ ...draft, helper: e.target.value === "helper", sudo: e.target.value === "sudo" })}
            >
              <option value="helper">Commander&apos;s docker helper (cPanel install; one root command allows it)</option>
              <option value="sudo">sudo (a sudoers rule allows only these docker commands)</option>
              <option value="direct">docker directly (Commander&apos;s user may run docker)</option>
            </select>
          </label>
        )}
        <label className="flex items-center gap-gutter-xs font-body text-body-sm">
          <input type="checkbox" checked={onlyHere} onChange={(e) => setOnlyHere(e.target.checked)} /> Only for this project
        </label>
        {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
        <Button type="submit" className="py-1" disabled={!list}>Add source</Button>
      </form>
    </section>
  );
}
