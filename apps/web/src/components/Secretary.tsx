import { useEffect, useRef, useState } from "react";
import { ApiRequestError } from "../api/client";
import { newKey } from "../api/comms";
import { api } from "../api/endpoints";
import { type Model, type Route, type SecretaryRequest, type SecretarySettings, secretaryApi } from "../api/secretary";
import { relativeTime } from "../lib/format";
import { Badge, Button, Icon, type Tone } from "./ui";

/*
 * "Ask Commander": the owner's requests to the team, sorted at once by the secretary (a small model).
 * A status question is answered from the live state; a question about the code runs read-only beside
 * the others; new work gets its own Claude Code session; a request for a named agent goes to it. Only
 * what is written here goes through the secretary: the terminal and its composer stay plain Claude Code.
 */

const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : String(e));

const ROUTE_LABEL: Record<Route, string> = {
  answer: "Answered from the live state",
  research: "Read-only question about the code",
  new_session: "New parallel session",
  to_agent: "Sent to an agent",
};

function status(r: SecretaryRequest, busy: number | null, max: number): { tone: Tone; label: string } {
  switch (r.status) {
    case "triaging":
      return { tone: "primary", label: "Sorting…" };
    case "answered":
      return { tone: "success", label: "Answered" };
    case "researching":
      return { tone: "primary", label: `Reading the code (${r.decision?.model ?? "?"})` };
    case "waiting_slot":
      return { tone: "warning", label: `Waiting for a free slot${busy !== null ? ` (${busy}/${max} busy)` : ""}` };
    case "started":
      return { tone: "primary", label: `Own session ${r.session?.name ?? ""} (${r.decision?.model ?? "?"})` };
    case "sent":
      return { tone: r.delivery === "replied" ? "success" : r.delivery === "queued" ? "warning" : "primary", label: `To ${r.decision?.agent ?? "agent"}: ${r.delivery === "queued" ? "it is busy, delivered when its turn ends" : (r.delivery ?? "sent")}` };
    case "failed":
      return { tone: "error", label: "Failed" };
  }
}

export function SecretaryPanel({ projectId, agents, onOpenSession }: { projectId: string; agents: string[]; onOpenSession?: (name: string) => void }) {
  const [data, setData] = useState<{ requests: SecretaryRequest[]; settings: SecretarySettings; busy: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [route, setRoute] = useState<"" | Route>("");
  const [model, setModel] = useState<Model>("sonnet");
  const [agent, setAgent] = useState("");
  const [busy, setBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const key = useRef(newKey("ask"));
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const d = await secretaryApi.list(projectId);
        if (stop) return;
        setData(d);
        setError(null);
        const active = d.requests.some((r) => r.status === "triaging" || r.status === "researching" || r.status === "waiting_slot");
        timer = setTimeout(() => void load(), active ? 1500 : 5000);
      } catch (e) {
        if (stop) return;
        setError(errText(e));
        timer = setTimeout(() => void load(), 10_000);
      }
    };
    void load();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [projectId, tick]);

  const send = () => {
    if (!text.trim() || busy) return;
    if (route === "to_agent" && !(agent || agents[0])) return;
    setBusy(true);
    setError(null);
    secretaryApi
      .ask(projectId, { text, idempotencyKey: key.current, ...(route ? { route, ...(route === "research" || route === "new_session" ? { model } : {}), ...(route === "to_agent" ? { agent: agent || agents[0]! } : {}) } : {}) })
      .then(
        () => {
          setText("");
          key.current = newKey("ask");
          setTick((t) => t + 1);
        },
        (e: unknown) => setError(errText(e)),
      )
      .finally(() => setBusy(false));
  };

  const redo = (r: SecretaryRequest, body: { route?: Route; model?: Model; agent?: string }) => {
    secretaryApi.redo(projectId, r.id, body).then(
      () => setTick((t) => t + 1),
      (e: unknown) => setError(errText(e)),
    );
  };

  const list = [...(data?.requests ?? [])].reverse().slice(0, 12);
  const max = data?.settings.maxParallel ?? 2;
  return (
    <section className="rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-sm" aria-label="Ask Commander">
      <h2 className="flex items-center gap-gutter-xs font-title text-title-sm">
        <Icon name="alt_route" size={18} /> Ask Commander
        {data && (
          <span className="ms-auto font-label text-label-sm text-on-surface-variant">
            {data.settings.model} sorts · {data.busy ?? "?"}/{max} parallel
          </span>
        )}
        <button type="button" onClick={() => setShowSettings((s) => !s)} className="press p-1 rounded hover:bg-surface-container" aria-label="Secretary settings" aria-expanded={showSettings}>
          <Icon name="rule" size={16} />
        </button>
      </h2>
      <p className="font-body text-body-sm text-on-surface-variant">
        Answered at once, never queued behind a busy agent: a status question gets its answer here, a question about the code runs read-only beside the others, new work gets its own session, and a request for a named agent goes to it. Typing in a terminal stays direct.
      </p>
      {showSettings && data && <Settings initial={data.settings} onSaved={() => setTick((t) => t + 1)} />}
      <form
        className="flex flex-col gap-gutter-xs"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              send();
            }
          }}
          rows={3}
          dir="auto"
          placeholder="What do you need? (Ctrl+Enter sends)"
          className="resize-y rounded bg-surface-container-low border border-outline-variant px-gutter-sm py-1 font-body text-body-md"
          aria-label="Request for Commander"
        />
        <div className="flex flex-wrap items-center gap-gutter-xs font-body text-body-sm">
          <select value={route} onChange={(e) => setRoute(e.target.value as "" | Route)} className="px-gutter-xs py-1 rounded border border-outline-variant bg-surface" aria-label="Where it goes">
            <option value="">The secretary decides</option>
            <option value="answer">Answer from the live state</option>
            <option value="research">Read-only question about the code</option>
            <option value="new_session">New parallel session</option>
            <option value="to_agent">Send to an agent</option>
          </select>
          {(route === "research" || route === "new_session") && (
            <select value={model} onChange={(e) => setModel(e.target.value as Model)} className="px-gutter-xs py-1 rounded border border-outline-variant bg-surface" aria-label="Model">
              <option value="haiku">haiku</option>
              <option value="sonnet">sonnet</option>
              <option value="opus">opus</option>
            </select>
          )}
          {route === "to_agent" && (
            <select value={agent || agents[0] || ""} onChange={(e) => setAgent(e.target.value)} className="px-gutter-xs py-1 rounded border border-outline-variant bg-surface" aria-label="Agent">
              {agents.length === 0 && <option value="">no agent can receive messages yet</option>}
              {agents.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          )}
          <Button type="submit" variant="primary" disabled={busy || !text.trim()} className="ms-auto">
            <Icon name="send" size={16} /> {busy ? "Sending…" : "Send"}
          </Button>
        </div>
      </form>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      {list.length > 0 && (
        <ul className="flex flex-col gap-gutter-sm">
          {list.map((r) => {
            const s = status(r, data?.busy ?? null, max);
            return (
              <li key={r.id} className="flex flex-col gap-gutter-xs rounded bg-surface-container-low p-gutter-sm">
                <div className="flex items-start gap-gutter-xs">
                  <span className="font-body text-body-md whitespace-pre-wrap break-words line-clamp-3 flex-1" dir="auto">
                    {r.text}
                  </span>
                  <span className="font-mono text-mono-sm text-on-surface-variant shrink-0">{relativeTime(r.at)}</span>
                </div>
                <div className="flex flex-wrap items-center gap-gutter-xs">
                  <Badge tone={s.tone} dot>
                    {s.label}
                  </Badge>
                  {r.decision && (
                    <span className="font-label text-label-sm text-on-surface-variant" title={r.decision.reason} dir="auto">
                      {ROUTE_LABEL[r.decision.route]}
                      {r.decision.route === "research" || r.decision.route === "new_session" ? ` · ${r.decision.model}` : ""}
                      {r.forced ? " · your choice" : r.decision.reason ? ` · ${r.decision.reason}` : ""}
                    </span>
                  )}
                </div>
                {r.answer && (
                  <div className={`font-body text-body-md whitespace-pre-wrap break-words ${r.status === "answered" ? "" : "text-on-surface-variant"}`} dir="auto">
                    {r.answer}
                  </div>
                )}
                {r.error && <p className="font-body text-body-sm text-error break-words">{r.error}</p>}
                <div className="flex flex-wrap gap-gutter-xs">
                  {r.session && onOpenSession && (
                    <Button variant="secondary" onClick={() => onOpenSession(r.session!.name)}>
                      <Icon name="terminal" size={16} /> Open its session
                    </Button>
                  )}
                  {(r.status === "failed" || r.status === "waiting_slot") && (
                    <>
                      {r.status === "failed" && (
                        <Button variant="ghost" onClick={() => redo(r, {})}>
                          <Icon name="sync" size={16} /> Again
                        </Button>
                      )}
                      <Button variant="ghost" onClick={() => redo(r, { route: "new_session", model: r.decision?.model && r.decision.model !== "haiku" ? r.decision.model : "sonnet" })} disabled={r.status === "waiting_slot"}>
                        Own session
                      </Button>
                      {agents[0] && (
                        <Button variant="ghost" onClick={() => redo(r, { route: "to_agent", agent: agents[0]! })}>
                          Send to {agents[0]}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Settings({ initial, onSaved }: { initial: SecretarySettings; onSaved: () => void }) {
  const [model, setModel] = useState(initial.model);
  const [maxParallel, setMax] = useState(initial.maxParallel);
  const [accountId, setAccount] = useState<string | null>(initial.accountId);
  const [accounts, setAccounts] = useState<Array<{ id: string; label: string }>>([]);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    api.accounts().then(
      (o) => setAccounts((o.data?.accounts ?? []).filter((a) => a.kind === "claude-cli").map((a) => ({ id: a.id, label: a.label }))),
      () => setAccounts([]),
    );
  }, []);
  return (
    <div className="flex flex-col gap-gutter-xs rounded border border-outline-variant p-gutter-sm font-body text-body-sm">
      <label className="flex items-center gap-gutter-xs">
        Sorts requests
        <select value={model} onChange={(e) => setModel(e.target.value as "haiku" | "sonnet")} className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface">
          <option value="haiku">haiku (fast, light)</option>
          <option value="sonnet">sonnet</option>
        </select>
      </label>
      <label className="flex items-center gap-gutter-xs">
        Parallel runs at most
        <input type="number" min={0} max={8} value={maxParallel} onChange={(e) => setMax(Math.max(0, Math.min(8, Number(e.target.value) || 0)))} className="w-16 px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface" />
      </label>
      <label className="flex items-center gap-gutter-xs">
        Claude account
        <select value={accountId ?? ""} onChange={(e) => setAccount(e.target.value || null)} className="px-gutter-xs py-0.5 rounded border border-outline-variant bg-surface">
          <option value="">this server's default sign-in</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
      </label>
      <p className="text-on-surface-variant">Parallel sessions use the same subscription limits as everything else. Every run goes through the signed-in Claude Code CLI; nothing is billed separately.</p>
      <div className="flex items-center gap-gutter-xs">
        <Button
          variant="primary"
          onClick={() =>
            secretaryApi.saveSettings({ model, maxParallel, accountId }).then(
              () => {
                setMsg("Saved");
                onSaved();
              },
              (e: unknown) => setMsg(errText(e)),
            )
          }
        >
          Save
        </Button>
        {msg && <span>{msg}</span>}
      </div>
    </div>
  );
}
