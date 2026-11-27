import {
  newId,
  nowTimestamp,
  SCHEMA_VERSION,
  streams,
  type ActorRef,
  type Message,
  type MessageKind,
  type ProjectId,
  type Session,
  type SessionId,
} from "@aicommander/contracts";
import { useCallback, useEffect, useReducer, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { useActor } from "../auth/AuthContext";
import { Kpi, KpiStrip } from "../components/Kpi";
import { streamLabel, streamTone } from "../components/Shell";
import { Badge, Button, Card, Dot, ErrorState, Icon, Loading, ObservedMeta, StateBox, type Tone } from "../components/ui";
import { chatReducer, deliveryLabel, initialChat, type ChatItem } from "../lib/chat";
import { bytes, clockTime, relativeTime } from "../lib/format";
import { useObserved, useProjectEvents } from "../lib/hooks";
import { DirectPanel } from "./DirectPanel";

/**
 * How the owner talks to AI in this room. Direct (default) = typing into a native Claude Code
 * session, nothing in between. Advisor = the advisor alone. Collaboration = the advisor and the
 * orchestrator together. Only the owner switches modes; nothing switches silently.
 */
type Mode = "direct" | "advisor" | "collaboration";
const ADVISOR: ActorRef = { kind: "agent", id: "openai:advisor", displayName: "Advisor" };
const ORCHESTRATOR: ActorRef = { kind: "agent", id: "claude-code:orchestrator", displayName: "Claude Code (local session)" };
const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: "direct", label: "Direct", hint: "Type into a native Claude Code session. No advisor, no relay." },
  { id: "advisor", label: "Advisor", hint: "Ask the independent advisor only. The orchestrator is not contacted." },
  { id: "collaboration", label: "Collaboration", hint: "The advisor and the orchestrator work on your request together." },
];
const modeKey = (pid: string) => `aic.mode.${pid}`;
function savedMode(pid: string): Mode {
  try {
    const v = localStorage.getItem(modeKey(pid));
    return v === "advisor" || v === "collaboration" ? v : "direct";
  } catch {
    return "direct";
  }
}

type Tab = "chat" | "sessions" | "context";

export function CommandRoom() {
  const { projectId = "", sessionId } = useParams();
  const nav = useNavigate();
  const [tab, setTab] = useState<Tab>("chat");
  const [mode, setModeState] = useState<Mode>(() => savedMode(projectId));
  useEffect(() => setModeState(savedMode(projectId)), [projectId]);
  const setMode = (m: Mode) => {
    setModeState(m);
    try {
      localStorage.setItem(modeKey(projectId), m);
    } catch {
      /* the choice just is not remembered */
    }
  };
  const [sessions, reloadSessions] = useObserved((s) => api.sessions(projectId, s), [projectId]);
  // Keep the last good list through a failed refresh, so a transient error does not
  // unmount the conversation (and lose the composer text or failed local sends).
  const lastGood = useRef<{ projectId: string; data: Session[] } | null>(null);
  if (sessions.state === "ready") lastGood.current = { projectId, data: sessions.data ?? [] };
  const kept = lastGood.current?.projectId === projectId ? lastGood.current.data : null;
  const refreshFailed = sessions.state === "error" && kept !== null;
  const list = sessions.state === "ready" ? sortSessions(sessions.data ?? []) : refreshFailed ? sortSessions(kept) : [];
  const listReady = sessions.state === "ready" || refreshFailed;
  const active = list.find((s) => s.id === sessionId) ?? null;

  // No session in the URL: open the most recent one.
  useEffect(() => {
    if (!sessionId && list[0]) nav(`/p/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(list[0].id)}`, { replace: true });
  }, [sessionId, list, nav, projectId]);

  // Message counts and ordering in the list come from the server; coalesce bursts into one refetch.
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (pending.current) clearTimeout(pending.current); }, []);
  const stream = useProjectEvents(projectId, {
    onItem: (i) => {
      if (i.kind !== "platform") return;
      const t = i.event.type;
      if (t === "session.opened" || t === "session.status_changed" || t === "session.closed" || t === "session.runtime_bound") reloadSessions();
      else if (t === "message.appended" && !pending.current)
        pending.current = setTimeout(() => {
          pending.current = null;
          reloadSessions();
        }, 400);
    },
    onResync: reloadSessions,
  });

  const tabs: { id: Tab; label: string }[] = [
    { id: "chat", label: "Conversation" },
    { id: "sessions", label: `Sessions${list.length ? ` (${list.length})` : ""}` },
    { id: "context", label: "Context" },
  ];

  const modeBar = (
    <div className="flex flex-wrap items-center gap-gutter-sm m-gutter-sm lg:m-0">
      <div role="radiogroup" aria-label="Communication mode" className="grid grid-cols-3 gap-1 p-1 rounded-full bg-surface-container-lowest">
        {MODES.map((m) => (
          <button
            key={m.id}
            role="radio"
            type="button"
            aria-checked={mode === m.id}
            title={m.hint}
            onClick={() => setMode(m.id)}
            className={`px-gutter-md py-1.5 rounded-full font-label text-label-md ${mode === m.id ? "bg-primary text-on-primary" : "text-on-surface-variant"}`}
          >
            {m.label}
          </button>
        ))}
      </div>
      <span className="font-body text-body-sm text-on-surface-variant">{MODES.find((m) => m.id === mode)!.hint}</span>
    </div>
  );

  if (mode === "direct") {
    return (
      <div className="-m-page-margin lg:m-0 room-h flex flex-col lg:gap-gutter-lg">
        {modeBar}
        <DirectPanel projectId={projectId} />
      </div>
    );
  }

  return (
    <div className="-m-page-margin lg:m-0 room-h flex flex-col lg:gap-gutter-lg">
      {modeBar}
      <div className="hidden lg:block">
        <KpiStrip>
          <Kpi label="Open sessions" icon="forum" value={sessions.state === "ready" ? list.filter((s) => s.status === "open").length : null} hint={sessions.state === "ready" ? `${list.length} in this project` : "loading"} />
          <Kpi label="Messages in this session" icon="chat" value={active ? active.messageCount : null} hint={active ? active.title : "no session selected"} />
          <Kpi label="Live events" icon="sensors" text={<span className="flex items-center gap-gutter-xs"><Dot tone={streamTone[stream]} label={streamLabel[stream]} />{stream}</span>} hint={streamLabel[stream]} />
        </KpiStrip>
      </div>
      <div role="tablist" aria-label="Command Room views" className="lg:hidden grid grid-cols-3 gap-1 m-gutter-sm p-1 rounded-full bg-surface-container-lowest">
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            type="button"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`py-1.5 rounded-full font-label text-label-md ${tab === t.id ? "bg-primary text-on-primary" : "text-on-surface-variant"}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="flex-1 min-h-0 flex lg:gap-gutter-lg">
        <aside className={`${tab === "sessions" ? "flex" : "hidden"} lg:flex w-full lg:w-72 shrink-0 flex-col lg:rounded-md bg-surface-container-lowest min-h-0 overflow-hidden`}>
          <SessionList
            projectId={projectId}
            load={sessions}
            list={list}
            activeId={sessionId}
            reload={reloadSessions}
            onPick={() => setTab("chat")}
          />
        </aside>
        <section className={`${tab === "chat" ? "flex" : "hidden"} lg:flex flex-1 min-w-0 flex-col min-h-0 lg:rounded-md bg-surface-container-lowest overflow-hidden`} aria-label="Conversation">
          {sessions.state === "loading" && <Loading />}
          {sessions.state === "error" && !refreshFailed && <ErrorState error={sessions.error} onRetry={reloadSessions} what="sessions" />}
          {refreshFailed && (
            <p role="status" className="flex items-center justify-between gap-gutter-sm px-gutter-md py-gutter-xs bg-warning-container text-on-warning-container font-body text-body-sm">
              <span>Could not refresh sessions. Showing the last list.</span>
              <Button onClick={reloadSessions} className="py-0.5">Retry</Button>
            </p>
          )}
          {listReady && !active && !list.length && (
            <StateBox icon="forum" title="No sessions yet" action={<Button variant="primary" onClick={() => setTab("sessions")} className="lg:hidden">Open a session</Button>}>
              Open a session to start a durable conversation. Messages are saved before they are acknowledged.
            </StateBox>
          )}
          {listReady && sessionId && !active && list.length > 0 && (
            <StateBox icon="search_off" title="Session not found">It may belong to another project.</StateBox>
          )}
          {active && <Conversation key={active.id} projectId={projectId as ProjectId} session={active} mode={mode} />}
        </section>
        <aside className={`${tab === "context" ? "flex" : "hidden"} xl:flex w-full xl:w-80 shrink-0 flex-col xl:rounded-md bg-surface-container-lowest overflow-y-auto`} aria-label="Session context">
          {active ? <SessionContext session={active} /> : <StateBox icon="info" title="No session selected" />}
        </aside>
      </div>
    </div>
  );
}

function sortSessions(s: Session[]) {
  return [...s].sort((a, b) => (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt));
}

function SessionList({
  projectId,
  load,
  list,
  activeId,
  reload,
  onPick,
}: {
  projectId: string;
  load: ReturnType<typeof useObserved<Session[]>>[0];
  list: Session[];
  activeId: string | undefined;
  reload: () => void;
  onPick: () => void;
}) {
  const nav = useNavigate();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const s = await api.openSession(projectId, { title: title.trim() });
      setTitle("");
      reload();
      onPick();
      nav(`/p/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(s.id)}`);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form onSubmit={create} className="p-gutter-md flex flex-col gap-gutter-xs border-b border-outline-variant">
        <label htmlFor="new-session" className="font-label text-label-sm text-on-surface-variant">New session</label>
        <div className="flex gap-gutter-xs">
          <input
            id="new-session"
            placeholder="Session title"
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="flex-1 min-w-0 px-gutter-sm py-1.5 rounded bg-surface-container-lowest border border-outline-variant font-body text-body-sm focus:outline-none focus:border-primary"
          />
          <Button type="submit" variant="primary" disabled={busy || !title.trim()} aria-label="Open session">
            <Icon name="add" />
          </Button>
        </div>
        {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      </form>
      <div className="flex-1 overflow-y-auto p-gutter-sm flex flex-col gap-gutter-xs">
        {load.state === "ready" && <div className="px-gutter-xs pb-gutter-xs"><ObservedMeta o={load.observed} /></div>}
        {list.map((s) => (
          <Link
            key={s.id}
            to={`/p/${encodeURIComponent(projectId)}/chat/${encodeURIComponent(s.id)}`}
            onClick={onPick}
            aria-current={s.id === activeId ? "page" : undefined}
            className={`rounded p-gutter-sm border ${s.id === activeId ? "border-primary bg-surface-container-lowest" : "border-transparent hover:bg-surface-container"}`}
          >
            <div className="flex items-center justify-between gap-gutter-xs">
              <span className="font-title text-title-sm truncate">{s.title}</span>
              <Badge tone={sessionTone[s.status]}>{sessionLabel[s.status]}</Badge>
            </div>
            <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
              {s.messageCount} msg · {relativeTime(s.lastMessageAt ?? s.updatedAt)}
            </span>
          </Link>
        ))}
      </div>
    </>
  );
}

const sessionTone: Record<Session["status"], Tone> = { open: "success", paused: "warning", archived: "neutral", closed: "neutral" };
const sessionLabel: Record<Session["status"], string> = { open: "Open", paused: "Paused", archived: "Archived", closed: "Closed" };

const actorTone: Record<ActorRef["kind"], Tone> = { owner: "primary", agent: "tertiary", service: "neutral", external: "warning" };
const deliveryTone: Record<Message["deliveryState"], Tone> = { persisted: "neutral", dispatched: "primary", delivered: "success", failed: "error", unknown: "warning" };

function actorName(a: ActorRef) {
  return a.displayName ?? a.id;
}

function Conversation({ projectId, session, mode }: { projectId: ProjectId; session: Session; mode: Exclude<Mode, "direct"> }) {
  const me = useActor();
  const [chat, dispatch] = useReducer(chatReducer, initialChat);
  const items = chat.items;
  // Counts live delivery events as they arrive (in handlers, never in reducers),
  // so a snapshot knows which events it may predate.
  const rx = useRef(0);
  const [snap, reloadSnap] = useObserved(
    (s) => {
      const startedRx = rx.current;
      return api.messages(projectId, session.id, s).then((o) => ({ ...o, data: { messages: o.data ?? [], startedRx } }));
    },
    [projectId, session.id],
  );
  const bottom = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (snap.state === "ready" && snap.data) dispatch({ type: "snapshot", messages: snap.data.messages, startedRx: snap.data.startedRx });
  }, [snap]);

  const msgStream = streams.sessionMessages(session.id);
  useProjectEvents(projectId, {
    onItem: (i) => {
      if (i.kind !== "platform" || i.event.stream !== msgStream) return;
      const ev = i.event;
      if (ev.type === "message.appended") dispatch({ type: "appended", message: ev.payload.message, seq: ev.seq, rx: ++rx.current });
      else if (ev.type === "message.delivery_changed")
        dispatch({ type: "delivery", event: { id: ev.payload.messageId, to: ev.payload.to, seq: ev.seq, rx: ++rx.current } });
    },
    onResync: reloadSnap,
  });

  useEffect(() => {
    if (stickToBottom.current) bottom.current?.scrollIntoView({ block: "end" });
  }, [items.length]);

  const send = useCallback(
    async (text: string, kind: MessageKind, recipients: ActorRef[], existing?: Message) => {
      const message: Message = existing ?? {
        schemaVersion: SCHEMA_VERSION,
        id: newId("message"),
        projectId,
        platformSessionId: session.id as SessionId,
        sender: me,
        recipients,
        kind,
        content: { type: "text", text },
        timestamp: nowTimestamp(),
        taskRefs: [],
        resourceRefs: [],
        deliveryState: "persisted",
      };
      stickToBottom.current = true;
      dispatch({ type: "local", item: { local: true, status: "sending", message } });
      const startedRx = rx.current;
      try {
        // Same id on retry: the server returns the stored copy instead of writing a duplicate.
        const saved = await api.appendMessage(projectId, session.id, {
          id: message.id,
          recipients: message.recipients,
          kind: message.kind,
          content: message.content,
        });
        dispatch({ type: "snapshot", messages: [saved], startedRx });
      } catch (err) {
        const msg = err instanceof ApiRequestError ? err.message : String(err);
        dispatch({ type: "local", item: { local: true, status: "failed", error: msg, message } });
      }
    },
    [me, projectId, session.id],
  );

  const participants = session.participants.filter((p) => !(p.kind === me.kind && p.id === me.id));

  return (
    <>
      <div className="flex items-center justify-between gap-gutter-sm px-gutter-md py-gutter-sm border-b border-outline-variant bg-surface-container-lowest">
        <div className="min-w-0">
          <h1 className="font-title text-title-md truncate">{session.title}</h1>
          <p className="font-mono text-mono-sm text-on-surface-variant truncate">{session.id}</p>
        </div>
        <Badge tone={sessionTone[session.status]} dot>{sessionLabel[session.status]}</Badge>
      </div>
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        className="flex-1 min-h-0 overflow-y-auto p-gutter-md flex flex-col gap-gutter-md"
        aria-live="polite"
        aria-relevant="additions"
      >
        {snap.state === "loading" && <Loading label="Loading messages…" />}
        {snap.state === "error" && <ErrorState error={snap.error} onRetry={reloadSnap} what="messages" />}
        {snap.state === "ready" && <ObservedMeta o={snap.observed} />}
        {snap.state === "ready" && items.length === 0 && (
          <StateBox icon="chat" title="No messages yet">Send the first instruction below.</StateBox>
        )}
        {items.map((it) => (
          <MessageCard key={it.message.id} item={it} mine={it.message.sender.id === me.id && it.message.sender.kind === me.kind} onRetry={() => void send("", it.message.kind, it.message.recipients, it.message)} />
        ))}
        <div ref={bottom} />
      </div>
      {session.status === "paused" && (
        <p role="status" className="px-gutter-md py-gutter-xs border-t border-outline-variant bg-warning-container text-on-warning-container font-body text-body-sm">
          Paused: messages are saved, but no new work is dispatched to agents until the session is resumed.
        </p>
      )}
      {session.status === "open" || session.status === "paused" ? (
        <Composer participants={participants} onSend={send} mode={mode} />
      ) : (
        <p className="p-gutter-md border-t border-outline-variant font-body text-body-sm text-on-surface-variant">
          This session is {session.status}. New messages are not accepted; earlier results and audit events are still recorded.
        </p>
      )}
    </>
  );
}

function MessageCard({ item, mine, onRetry }: { item: ChatItem; mine: boolean; onRetry: () => void }) {
  const m = item.message;
  return (
    <article className={`enter-up rounded bg-surface-container-low p-gutter-lg flex flex-col gap-gutter-xs ${mine ? "lg:ms-16" : "lg:me-16"} ${item.local && item.status === "failed" ? "ring-2 ring-error" : ""}`}>
      <header className="flex flex-wrap items-center justify-between gap-gutter-xs">
        <div className="flex items-center gap-gutter-xs min-w-0">
          <span className="font-title text-title-sm truncate">{actorName(m.sender)}</span>
          <Badge tone={actorTone[m.sender.kind]}>{m.sender.kind}</Badge>
          {m.kind !== "chat" && <Badge>{m.kind}</Badge>}
          {m.recipients.length > 0 && (
            <span className="font-label text-label-sm text-on-surface-variant truncate">to {m.recipients.map(actorName).join(", ")}</span>
          )}
        </div>
        <time dateTime={m.timestamp} className="font-mono text-mono-sm text-on-surface-variant tabular-nums">{clockTime(m.timestamp)}</time>
      </header>
      {m.content.type === "text" ? (
        <p className="font-body text-body-md whitespace-pre-wrap break-words text-pretty">{m.content.text}</p>
      ) : (
        <div className="flex items-center gap-gutter-sm font-mono text-mono-sm">
          <Icon name="attach_file" />
          <span>{m.content.attachment.name}</span>
          <span className="text-on-surface-variant">{bytes(m.content.attachment.bytes)} · sha256 {m.content.attachment.sha256.slice(0, 12)}…</span>
        </div>
      )}
      <footer className="flex items-center justify-end gap-gutter-xs">
        {item.local ? (
          item.status === "sending" ? (
            <Badge>Sending…</Badge>
          ) : (
            <>
              <span role="alert" className="font-body text-body-sm text-error">Not saved: {item.error}</span>
              <Button onClick={onRetry} className="py-0.5">Retry</Button>
            </>
          )
        ) : (
          <Badge tone={deliveryTone[m.deliveryState]} dot>{deliveryLabel[m.deliveryState]}</Badge>
        )}
      </footer>
    </article>
  );
}

function Composer({ participants, onSend, mode }: { participants: ActorRef[]; onSend: (text: string, kind: MessageKind, to: ActorRef[]) => Promise<void>; mode: Exclude<Mode, "direct"> }) {
  const [text, setText] = useState("");
  const [kind, setKind] = useState<MessageKind>("chat");
  const [to, setTo] = useState<string>("");
  // The mode decides who gets an owner chat message; another recipient only stores the message.
  const others = participants.filter((p) => p.id !== ADVISOR.id && p.id !== ORCHESTRATOR.id);
  const modeRecipients = mode === "advisor" ? [ADVISOR] : [ADVISOR, ORCHESTRATOR];
  const recipients = to ? others.filter((p) => `${p.kind}:${p.id}` === to) : modeRecipients;
  const bytesLeft = 64 * 1024 - new TextEncoder().encode(text).byteLength;

  function submit(e?: FormEvent) {
    e?.preventDefault();
    const t = text.trim();
    if (!t || bytesLeft < 0) return;
    setText("");
    void onSend(t, kind, recipients);
  }
  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
  }

  return (
    <form onSubmit={submit} className="p-gutter-md flex flex-col gap-gutter-sm" aria-label="Send message">
      <div className="flex flex-wrap items-center gap-gutter-sm">
        <label className="flex items-center gap-gutter-xs font-label text-label-sm text-primary">
          To
          <select value={to} onChange={(e) => setTo(e.target.value)} className="px-gutter-sm py-1 rounded-full bg-surface-container-low border border-outline-variant font-label text-label-sm text-on-surface">
            <option value="">{mode === "advisor" ? "Advisor only" : "Advisor + orchestrator"}</option>
            {others.map((p) => (
              <option key={`${p.kind}:${p.id}`} value={`${p.kind}:${p.id}`}>{actorName(p)}</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-gutter-xs font-label text-label-sm text-on-surface-variant">
          Kind
          <select value={kind} onChange={(e) => setKind(e.target.value as MessageKind)} className="px-gutter-sm py-1 rounded-full bg-surface-container-low border border-outline-variant font-label text-label-sm text-on-surface">
            <option value="chat">Chat</option>
            <option value="instruction">Instruction</option>
          </select>
        </label>
        {bytesLeft < 2048 && <span className={`font-mono text-mono-sm ${bytesLeft < 0 ? "text-error" : "text-on-surface-variant"}`}>{bytesLeft} bytes left</span>}
      </div>
      <div className="flex items-end gap-gutter-sm">
        <textarea
          aria-label="Message"
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
          placeholder="Send instruction…"
          title="Ctrl+Enter sends"
          className="flex-1 min-w-0 resize-y max-h-60 px-gutter-lg py-2.5 rounded-[24px] bg-surface-container-low border border-outline-variant font-body text-body-md placeholder:text-on-surface-variant focus:outline-none focus:border-primary"
        />
        <button type="submit" aria-label="Send" disabled={!text.trim() || bytesLeft < 0} className="w-11 h-11 rounded-full bg-primary text-on-primary flex items-center justify-center shrink-0 disabled:opacity-50">
          <Icon name="send" className="flip-rtl" />
        </button>
      </div>
    </form>
  );
}

function SessionContext({ session }: { session: Session }) {
  const row = "flex items-center justify-between gap-gutter-sm py-gutter-xs border-b border-outline-variant last:border-0";
  return (
    <div className="p-gutter-md flex flex-col gap-gutter-lg">
      <section>
        <h2 className="font-title text-title-sm mb-gutter-xs">Session</h2>
        <dl className="font-body text-body-sm">
          <div className={row}><dt className="text-on-surface-variant">Created</dt><dd>{relativeTime(session.createdAt)}</dd></div>
          <div className={row}><dt className="text-on-surface-variant">Created by</dt><dd>{actorName(session.createdBy)}</dd></div>
          <div className={row}><dt className="text-on-surface-variant">Messages</dt><dd className="tabular-nums">{session.messageCount}</dd></div>
          <div className={row}><dt className="text-on-surface-variant">Last message</dt><dd>{relativeTime(session.lastMessageAt)}</dd></div>
        </dl>
      </section>
      <section>
        <h2 className="font-title text-title-sm mb-gutter-xs">Participants</h2>
        {session.participants.length === 0 ? (
          <p className="font-body text-body-sm text-on-surface-variant">Only the creator.</p>
        ) : (
          <ul className="flex flex-col gap-gutter-xs">
            {session.participants.map((p) => (
              <li key={`${p.kind}:${p.id}`} className="flex items-center justify-between gap-gutter-xs font-body text-body-sm">
                <span className="truncate">{actorName(p)}</span>
                <Badge tone={actorTone[p.kind]}>{p.kind}</Badge>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section>
        <h2 className="font-title text-title-sm mb-gutter-xs">Runtime bindings</h2>
        {session.runtimeBindings.length === 0 ? (
          <p className="font-body text-body-sm text-on-surface-variant">No runtime attached. Messages are saved, but no agent receives them until a runtime adapter binds to this session.</p>
        ) : (
          <ul className="flex flex-col gap-gutter-sm">
            {session.runtimeBindings.map((b) => (
              <li key={`${b.runtime}:${b.nativeSessionId}`} className="rounded bg-surface-container-low p-gutter-sm">
                <div className="flex items-center justify-between gap-gutter-xs">
                  <span className="font-title text-title-sm">{b.runtime}</span>
                  <Badge tone={b.state === "active" ? "success" : b.state === "detached" ? "neutral" : "warning"} dot>{b.state}</Badge>
                </div>
                <p className="font-mono text-mono-sm text-on-surface-variant break-all">{b.nativeSessionId}</p>
                <p className="font-label text-label-sm text-on-surface-variant">bound {relativeTime(b.boundAt)}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
