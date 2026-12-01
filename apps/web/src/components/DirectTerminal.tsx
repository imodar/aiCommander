import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ApiRequestError } from "../api/client";
import { directApi } from "../api/direct";
import { DirectChat } from "./DirectChat";
import { Badge, Button, Icon } from "./ui";

/*
 * The native terminal of a Claude Code session (tmux), shown with xterm.js. What the owner types
 * goes to the session byte for byte; what the session prints comes back as it is printed.
 * Commander adds nothing in between. The composer below is for phones and long messages: it
 * types the message exactly as written, then Enter.
 */

type Status = "connecting" | "live" | "disconnected" | "ended";

const KEYS: Array<{ label: string; seq: string; title: string }> = [
  { label: "Esc", seq: "\x1b", title: "Escape (cancel, close a menu)" },
  { label: "Tab", seq: "\t", title: "Tab" },
  { label: "⇧Tab", seq: "\x1b[Z", title: "Shift+Tab (Claude Code: switch permission mode)" },
  { label: "↑", seq: "\x1b[A", title: "Up" },
  { label: "↓", seq: "\x1b[B", title: "Down" },
  { label: "←", seq: "\x1b[D", title: "Left" },
  { label: "→", seq: "\x1b[C", title: "Right" },
  { label: "Enter", seq: "\r", title: "Enter (confirm the highlighted choice)" },
  { label: "1", seq: "1", title: "1" },
  { label: "2", seq: "2", title: "2" },
  { label: "3", seq: "3", title: "3" },
  { label: "Ctrl+C", seq: "\x03", title: "Ctrl+C (interrupt)" },
];

const THEME = {
  background: "#16141c",
  foreground: "#e8e4f0",
  cursor: "#cbbdff",
  selectionBackground: "#4a4366",
  black: "#1f1d26", red: "#ff8a80", green: "#9be59b", yellow: "#ffd479", blue: "#8ab4ff", magenta: "#d7a8ff", cyan: "#7fe3e0", white: "#e8e4f0",
  brightBlack: "#6e6a7c", brightRed: "#ffb3ab", brightGreen: "#c2f5c2", brightYellow: "#ffe6a8", brightBlue: "#b8d0ff", brightMagenta: "#e9ccff", brightCyan: "#b0f2ef", brightWhite: "#ffffff",
};

function decode(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function DirectTerminal({
  projectId,
  source,
  session,
  label,
  watchOnly,
  bigComposer = false,
  onClose,
}: {
  projectId: string;
  source: string;
  session: string;
  label: string;
  watchOnly: boolean;
  /** The project screen: a larger message box, and Enter sends on a desktop (Shift+Enter = new line). */
  bigComposer?: boolean;
  onClose: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const bridge = useRef<{ id: string; es: EventSource } | null>(null);
  const queue = useRef<string>("");
  const flushing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [status, setStatus] = useState<Status>("connecting");
  const [readOnly, setReadOnly] = useState(watchOnly);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const retries = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveSince = useRef(0);
  const closedByUser = useRef(false);
  /** The project screen opens on the conversation; the session's own screen is the other tab. */
  const [tab, setTab] = useState<"chat" | "screen">(bigComposer ? "chat" : "screen");

  const flush = useCallback(async () => {
    if (flushing.current) return;
    flushing.current = true;
    try {
      while (queue.current && bridge.current) {
        const data = queue.current;
        queue.current = "";
        await directApi.input(bridge.current.id, data).catch((e: unknown) => setError(e instanceof ApiRequestError ? e.message : String(e)));
      }
    } finally {
      flushing.current = false;
    }
  }, []);

  /** Keystrokes are sent in order, a few milliseconds of typing per request. */
  const send = useCallback(
    (data: string) => {
      queue.current += data;
      if (timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        void flush();
      }, 12);
    },
    [flush],
  );

  const disconnect = useCallback(() => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
    const b = bridge.current;
    bridge.current = null;
    if (b) {
      b.es.close();
      void directApi.detach(b.id).catch(() => {});
    }
  }, []);

  const connect = useCallback(async () => {
    const t = term.current;
    if (!t) return;
    disconnect();
    setStatus("connecting");
    setError(null);
    try {
      fit.current?.fit();
      const r = await directApi.attach({ source, session, cols: t.cols, rows: t.rows, readOnly: watchOnly, projectId });
      setReadOnly(r.readOnly);
      setNote(r.note ?? null);
      t.reset();
      const es = new EventSource(directApi.streamUrl(r.id));
      bridge.current = { id: r.id, es };
      es.addEventListener("ready", () => {
        liveSince.current = Date.now();
        setStatus("live");
      });
      es.onmessage = (ev) => t.write(decode(ev.data as string));
      es.addEventListener("exit", (ev) => {
        const d = JSON.parse((ev as MessageEvent).data as string) as { code: number | null; detail?: string };
        es.close();
        if (bridge.current?.id === r.id) bridge.current = null;
        setStatus("ended");
        if (d.code !== 0 && d.detail) setError(d.detail);
      });
      es.onerror = () => {
        es.close();
        if (bridge.current?.id !== r.id) return;
        bridge.current = null;
        setStatus("disconnected");
        // The session itself keeps running in tmux: open it again a few times by ourselves.
        // The retry budget refills only after a connection that stayed up, so a stream that keeps
        // failing right after it opens does not attach again and again.
        if (Date.now() - liveSince.current > 10_000) retries.current = 0;
        if (!closedByUser.current && retries.current < 3) {
          retries.current++;
          retryTimer.current = setTimeout(() => void connect(), 1000 * retries.current);
        }
      };
    } catch (e) {
      setStatus("disconnected");
      setError(e instanceof ApiRequestError ? e.message : String(e));
    }
  }, [disconnect, projectId, session, source, watchOnly]);

  useEffect(() => {
    closedByUser.current = false;
    const el = host.current;
    if (!el) return;
    const small = window.matchMedia("(max-width: 640px)").matches;
    const t = new Terminal({
      fontFamily: '"JetBrains Mono", ui-monospace, monospace',
      fontSize: small ? 11 : 13,
      cursorBlink: true,
      scrollback: 3000,
      theme: THEME,
      allowProposedApi: false,
    });
    const f = new FitAddon();
    t.loadAddon(f);
    term.current = t;
    fit.current = f;
    let disposed = false;
    void document.fonts.load('13px "JetBrains Mono"').catch(() => {}).then(() => {
      if (disposed) return;
      t.open(el);
      // xterm's DOM renderer: crisp on every screen density (the canvas and WebGL renderers drew
      // at the wrong scale on high-density screens in testing). It needs inline styles; see PAGE_CSP.
      f.fit();
      void connect();
    });
    const sub = t.onData((d) => {
      if (bridge.current) send(d);
    });
    let rz: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(() => {
      if (rz) clearTimeout(rz);
      rz = setTimeout(() => {
        if (!el.isConnected || el.clientWidth < 50 || el.clientHeight < 50) return;
        f.fit();
        const b = bridge.current;
        if (b) void directApi.resize(b.id, t.cols, t.rows).catch(() => {});
      }, 120);
    });
    ro.observe(el);
    // A phone that slept: reattach to the same session when the page is shown again.
    const vis = () => {
      if (document.visibilityState === "visible" && !bridge.current && !closedByUser.current) {
        retries.current = 0;
        void connect();
      }
    };
    document.addEventListener("visibilitychange", vis);
    return () => {
      disposed = true;
      closedByUser.current = true;
      document.removeEventListener("visibilitychange", vis);
      ro.disconnect();
      sub.dispose();
      disconnect();
      t.dispose();
      term.current = null;
    };
  }, [connect, disconnect, send]);

  /** The composer types the message exactly as written. Several lines go as one paste, then Enter. */
  const sendMessage = async () => {
    const b = bridge.current;
    if (!b || !text) return;
    const msg = text;
    setText("");
    const body = msg.includes("\n") ? `\x1b[200~${msg}\x1b[201~` : msg;
    try {
      await flush();
      await directApi.input(b.id, body, msg);
      // Claude Code treats keys that arrive with pasted text as part of the paste: Enter goes separately.
      await new Promise((r) => setTimeout(r, 300));
      await directApi.input(b.id, "\r");
      if (tab === "screen") term.current?.focus();
    } catch (e) {
      setText(msg);
      setError(e instanceof ApiRequestError ? e.message : String(e));
    }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const desktopEnter = bigComposer && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia("(pointer: fine)").matches;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey || desktopEnter)) {
      e.preventDefault();
      void sendMessage();
    }
  };

  useEffect(() => {
    if (tab !== "screen") return;
    const t = term.current;
    const f = fit.current;
    if (!t || !f) return;
    f.fit();
    const b = bridge.current;
    if (b) void directApi.resize(b.id, t.cols, t.rows).catch(() => {});
  }, [tab]);

  const tone = status === "live" ? "success" : status === "connecting" ? "primary" : status === "ended" ? "neutral" : "warning";
  const statusText = { connecting: "Connecting…", live: "Live", disconnected: "Disconnected", ended: "Session closed" }[status];

  return (
    <div className="flex flex-col min-h-0 h-full" aria-label={`Terminal: ${label}`}>
      <div className="flex flex-wrap items-center justify-between gap-gutter-sm px-gutter-md py-gutter-xs border-b border-outline-variant">
        <div className="flex items-center gap-gutter-xs min-w-0">
          <Icon name="terminal" />
          <span className="font-title text-title-sm truncate">{label}</span>
          <Badge tone={tone} dot>{statusText}</Badge>
          {readOnly && <Badge tone="warning">Watch only</Badge>}
        </div>
        <div className="flex items-center gap-gutter-xs">
          {bigComposer && (
            <div className="flex rounded-full bg-surface-container-low p-0.5" role="tablist" aria-label="View">
              {(["chat", "screen"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={tab === k}
                  onClick={() => setTab(k)}
                  className={`px-gutter-sm py-0.5 rounded-full font-label text-label-md ${tab === k ? "bg-primary text-on-primary" : "text-on-surface-variant"}`}
                >
                  {k === "chat" ? "Chat" : "Screen"}
                </button>
              ))}
            </div>
          )}
          {(status === "disconnected" || status === "ended") && (
            <Button onClick={() => { retries.current = 0; closedByUser.current = false; void connect(); }} className="py-1">
              <Icon name="sync" size={16} /> Reconnect
            </Button>
          )}
          <Button onClick={() => { closedByUser.current = true; disconnect(); onClose(); }} className="py-1" title="Detach. The session keeps running.">
            <Icon name="link_off" size={16} /> Detach
          </Button>
        </div>
      </div>
      {note && <p role="status" className="px-gutter-md py-gutter-xs bg-warning-container text-on-warning-container font-body text-body-sm">{note}</p>}
      {error && <p role="alert" className="px-gutter-md py-gutter-xs bg-error-container text-on-error-container font-body text-body-sm whitespace-pre-wrap">{error}</p>}
      {/* The chat lies over the terminal, so the terminal keeps its real size (and the session's). */}
      <div className="relative flex-1 min-h-[240px] flex flex-col">
        <div ref={host} className="flex-1 min-h-0 bg-[#16141c] p-1 overflow-hidden" aria-hidden={tab === "chat"} />
        {tab === "chat" && (
          <div className="absolute inset-0 z-10 flex flex-col">
            <DirectChat projectId={projectId} source={source} session={session} {...(readOnly ? {} : { onAnswer: (k: string) => send(k) })} />
          </div>
        )}
      </div>
      {!readOnly && (
        <>
          <div className="flex gap-1 overflow-x-auto px-gutter-sm py-1 border-t border-outline-variant" role="toolbar" aria-label="Terminal keys">
            {KEYS.map((k) => (
              <button
                key={k.label}
                type="button"
                title={k.title}
                // Keep the soft keyboard and the terminal focus where they are.
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => send(k.seq)}
                disabled={status !== "live"}
                className="shrink-0 px-gutter-sm py-1 rounded bg-surface-container-low border border-outline-variant font-mono text-mono-sm disabled:opacity-50"
              >
                {k.label}
              </button>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage();
            }}
            className="flex items-end gap-gutter-sm p-gutter-sm border-t border-outline-variant"
            aria-label="Type into the session"
          >
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKey}
              rows={bigComposer ? 3 : 2}
              dir="auto"
              placeholder={bigComposer ? "Write to Claude Code. Sent exactly as typed (Enter sends, Shift+Enter new line)" : "Message for Claude Code, sent exactly as typed (Ctrl+Enter)"}
              className={`flex-1 min-w-0 resize-y rounded bg-surface-container-low border border-outline-variant px-gutter-sm py-1 font-body ${bigComposer ? "text-body-lg min-h-[5.5rem]" : "text-body-md"}`}
              aria-label="Message"
            />
            <Button variant="primary" type="submit" disabled={status !== "live" || !text}>
              <Icon name="send" size={16} /> Send
            </Button>
          </form>
        </>
      )}
    </div>
  );
}
