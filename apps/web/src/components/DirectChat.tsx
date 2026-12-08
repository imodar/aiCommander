import { useEffect, useRef, useState } from "react";
import { ApiRequestError } from "../api/client";
import { liveApi, type ChatMessage } from "../api/direct";

/**
 * The conversation of a Claude Code session as chat bubbles, read from the session's own screen
 * by the server (no model in between). Polled while shown; the raw screen stays in the other tab.
 */
export function DirectChat({ projectId, source, session, onAnswer }: { projectId: string; source: string; session: string; onAnswer?: (key: string) => void }) {
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ctl: AbortController | null = null;
    const tick = async () => {
      ctl = new AbortController();
      try {
        const r = await liveApi.chat(projectId, source, session, ctl.signal);
        if (stop) return;
        setMessages(r.messages);
        setError(null);
      } catch (e) {
        if (stop || (e instanceof DOMException && e.name === "AbortError")) return;
        setError(e instanceof ApiRequestError ? e.message : String(e));
      }
      if (!stop) timer = setTimeout(() => void tick(), document.visibilityState === "visible" ? 1500 : 10_000);
    };
    void tick();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      ctl?.abort();
    };
  }, [projectId, source, session]);

  const last = messages ? `${messages.length}:${messages[messages.length - 1]?.text.length ?? 0}` : "";
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [last]);

  return (
    <div
      ref={box}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      }}
      className="flex-1 min-h-0 overflow-auto p-gutter-md flex flex-col gap-gutter-sm bg-surface"
      aria-label="Conversation"
      aria-live="polite"
    >
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      {!messages && !error && <p className="font-body text-body-sm text-on-surface-variant">Loading…</p>}
      {messages && messages.length === 0 && <p className="font-body text-body-sm text-on-surface-variant">Nothing in this session yet. Write below; the reply shows here.</p>}
      {messages?.map((m, i) => <Bubble key={`${i}-${m.role}`} m={m} {...(onAnswer ? { onAnswer } : {})} />)}
    </div>
  );
}

function Bubble({ m, onAnswer }: { m: ChatMessage; onAnswer?: (key: string) => void }) {
  if (m.role === "you")
    return (
      <div className="self-end max-w-[88%] rounded-lg bg-primary text-on-primary px-gutter-sm py-gutter-xs font-body text-body-md whitespace-pre-wrap break-words" dir="auto">
        {m.text}
      </div>
    );
  if (m.role === "agent")
    return (
      <div className="self-start max-w-[92%] rounded-lg bg-surface-container-low px-gutter-sm py-gutter-xs font-body text-body-md whitespace-pre-wrap break-words flex flex-col gap-gutter-xs" dir="auto">
        {blocks(m.text).map((b, i) =>
          b.code ? (
            <pre key={i} dir="ltr" className="rounded bg-surface-container px-gutter-xs py-1 font-mono text-mono-sm whitespace-pre overflow-x-auto">
              {b.text}
            </pre>
          ) : (
            <span key={i}>{b.text}</span>
          ),
        )}
      </div>
    );
  if (m.role === "ask") {
    const options = [...m.text.matchAll(/^(?:❯\s*)?(\d)\.\s+(.+)$/gm)].map((x) => ({ key: x[1]!, label: x[2]! }));
    const question = m.text
      .split("\n")
      .filter((l) => !/^(?:❯\s*)?\d\.\s+/.test(l))
      .join("\n");
    return (
      <div className="self-start max-w-[92%] rounded-lg border border-warning bg-warning-container text-on-warning-container px-gutter-sm py-gutter-xs flex flex-col gap-gutter-xs" role="group" aria-label="Claude Code is waiting for you">
        <span className="font-label text-label-md font-semibold">Waiting for you</span>
        <span className="font-mono text-mono-sm whitespace-pre-wrap break-words" dir="auto">
          {question}
        </span>
        {options.length > 0 && (
          <div className="flex flex-wrap gap-gutter-xs">
            {options.map((o) => (
              <button
                key={o.key}
                type="button"
                disabled={!onAnswer}
                onClick={() => onAnswer?.(o.key)}
                className="press px-gutter-sm py-1 rounded bg-surface text-on-surface border border-outline-variant font-label text-label-md text-start disabled:opacity-60"
              >
                {o.key}. {o.label}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }
  // tool and note: small, folded to their first line.
  const [head, ...rest] = m.text.split("\n");
  const body = rest.join("\n").trim();
  const cls = "self-start max-w-[92%] font-mono text-mono-sm text-on-surface-variant";
  if (!body)
    return (
      <div className={`${cls} truncate`} title={head}>
        {m.role === "tool" ? "⚙ " : ""}
        {head}
      </div>
    );
  return (
    <details className={cls}>
      <summary className="cursor-pointer truncate">
        {m.role === "tool" ? "⚙ " : ""}
        {head}
      </summary>
      <pre className="whitespace-pre-wrap break-words pl-gutter-sm border-l border-outline-variant mt-1">{body}</pre>
    </details>
  );
}

/**
 * An agent reply split into prose and code: fenced blocks, and runs of table or box-drawing lines (they
 * only line up in a monospace font with their own horizontal scroll).
 */
function blocks(text: string): Array<{ code: boolean; text: string }> {
  const out: Array<{ code: boolean; text: string }> = [];
  const push = (code: boolean, line: string) => {
    const last = out[out.length - 1];
    if (last && last.code === code) last.text += `\n${line}`;
    else out.push({ code, text: line });
  };
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    push(fenced || /^\s*[│┃|┌┏├┣└┗─━╭╰]/.test(line), line);
  }
  return out.map((b) => ({ code: b.code, text: b.code ? b.text : b.text.trim() })).filter((b) => b.text.length > 0);
}
