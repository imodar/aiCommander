import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ApiRequestError } from "../api/client";
import { needsApi, type WaitingItem } from "../api/direct";
import { Drawer } from "./Drawer";
import { Button, Icon } from "./ui";

/**
 * "Needs you": every Claude Code session, in any project, whose screen shows a question or a permission
 * prompt now. A pill in the header with the count (and the app icon badge); a tap opens one question at a
 * time with its options as buttons and a reply box. The answer goes to that session as the owner's own keys,
 * only while the question is still on its screen. Nothing here reads or holds what the owner types elsewhere.
 */
export function NeedsYou() {
  const [items, setItems] = useState<WaitingItem[]>([]);
  const [open, setOpen] = useState(false);
  const [idx, setIdx] = useState(0);
  const location = useLocation();
  const navigate = useNavigate();
  const refresh = useRef<() => void>(() => undefined);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ctl: AbortController | null = null;
    const tick = async () => {
      if (timer) clearTimeout(timer);
      ctl?.abort();
      ctl = new AbortController();
      try {
        const r = await needsApi.waiting(ctl.signal);
        if (!stop) setItems(r.items);
      } catch {
        /* keep the last list; the next tick tries again */
      }
      if (!stop) timer = setTimeout(() => void tick(), document.visibilityState === "visible" ? 4000 : 20_000);
    };
    refresh.current = () => void tick();
    void tick();
    const onVis = () => document.visibilityState === "visible" && void tick();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      ctl?.abort();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  // The app icon shows the count (installed app, where the browser supports it).
  useEffect(() => {
    const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    try {
      if (items.length) void nav.setAppBadge?.(items.length).catch(() => undefined);
      else void nav.clearAppBadge?.().catch(() => undefined);
    } catch {
      /* not supported */
    }
  }, [items.length]);

  // A notification about a waiting session opens this window (…/work?needs=1).
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    if (q.get("needs") !== "1") return;
    setOpen(true);
    setIdx(0);
    q.delete("needs");
    navigate({ pathname: location.pathname, search: q.toString() ? `?${q}` : "" }, { replace: true });
  }, [location.search, location.pathname, navigate]);

  const close = useCallback(() => setOpen(false), []);
  const n = items.length;
  const cur = n ? items[Math.min(idx, n - 1)]! : null;

  return (
    <>
      {n > 0 && (
        <button
          type="button"
          onClick={() => {
            setIdx(0);
            setOpen(true);
          }}
          className="press flex items-center gap-1 h-8 px-gutter-sm rounded-full bg-warning-container text-on-warning-container font-label text-label-md"
          aria-label={`${n} ${n === 1 ? "session needs" : "sessions need"} your answer. Open them`}
          title={items.map((i) => `${i.projectName} · ${i.title}`).join("\n")}
        >
          <Icon name="pending_actions" size={16} />
          <span>{n}</span>
          <span className="hidden sm:inline">{n === 1 ? "needs you" : "need you"}</span>
        </button>
      )}
      {open && (
        <Drawer
          title={
            <span className="flex items-center gap-gutter-sm">
              Needs you
              <span className="font-label text-label-md text-on-surface-variant" aria-live="polite">
                {n ? `${Math.min(idx, n - 1) + 1} of ${n}` : "nothing waiting"}
              </span>
            </span>
          }
          onClose={close}
          actions={
            n > 1 ? (
              <span className="flex gap-gutter-xs">
                <Button variant="ghost" onClick={() => setIdx((i) => (i - 1 + n) % n)}>
                  ‹ Previous
                </Button>
                <Button variant="ghost" onClick={() => setIdx((i) => (i + 1) % n)}>
                  Next ›
                </Button>
              </span>
            ) : undefined
          }
        >
          {cur ? (
            <Question
              key={`${cur.projectId}|${cur.source}|${cur.session}|${cur.since}`}
              item={cur}
              onDone={() => {
                setItems((xs) => xs.filter((x) => x !== cur));
                refresh.current();
              }}
              onOpen={close}
            />
          ) : (
            <p className="font-body text-body-md text-on-surface-variant">No session waits for an answer right now.</p>
          )}
        </Drawer>
      )}
    </>
  );
}

function ago(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`;
}

function Question({ item, onDone, onOpen }: { item: WaitingItem; onDone: () => void; onOpen: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (a: { key?: string; text?: string }) => {
    setBusy(true);
    setError(null);
    try {
      await needsApi.answer(item.projectId, { source: item.source, session: item.session, ...a });
      onDone();
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 409) onDone(); // it moved on: nothing was typed
      setError(e instanceof ApiRequestError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-gutter-sm">
      <div className="flex flex-wrap items-center gap-gutter-xs font-label text-label-md text-on-surface-variant">
        <span className="font-semibold text-on-surface">{item.title}</span>
        <span>·</span>
        <span>{item.projectName}</span>
        <span>·</span>
        <span>{item.sourceLabel}</span>
        <span>·</span>
        <span>waiting {ago(item.since)}</span>
      </div>
      <pre className="rounded bg-warning-container text-on-warning-container p-gutter-sm font-mono text-mono-sm whitespace-pre-wrap break-words" dir="auto">
        {item.question ?? "Claude Code shows a question. Open its terminal to see it."}
      </pre>
      {item.options.length > 0 && (
        <div className="flex flex-col gap-gutter-xs" role="group" aria-label="Answers">
          {item.options.map((o) => (
            <button
              key={o.key}
              type="button"
              disabled={busy}
              onClick={() => void send({ key: o.key })}
              className="press text-start px-gutter-sm py-2 rounded border border-outline-variant bg-surface hover:bg-surface-container font-body text-body-md disabled:opacity-60"
            >
              <span className="font-mono me-gutter-xs">{o.key}.</span>
              {o.label}
            </button>
          ))}
        </div>
      )}
      <form
        className="flex gap-gutter-xs"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) void send({ text: text.trim() });
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={busy}
          dir="auto"
          placeholder={item.options.length ? "Or type a reply (sent with Enter)" : "Type your reply"}
          aria-label="Reply"
          className="flex-1 min-w-0 rounded border border-outline-variant bg-surface px-gutter-sm py-2 font-body text-body-md"
        />
        <Button type="submit" disabled={busy || !text.trim()}>
          Send
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => void send({ key: "Escape" })}>
          Esc
        </Button>
      </form>
      {error && (
        <p role="alert" className="font-body text-body-sm text-error">
          {error}
        </p>
      )}
      <details>
        <summary className="cursor-pointer font-label text-label-md text-on-surface-variant">Its screen</summary>
        <pre className="mt-gutter-xs rounded bg-surface-container-low p-gutter-sm font-mono text-mono-sm whitespace-pre-wrap break-words max-h-80 overflow-auto">{item.lines.join("\n")}</pre>
      </details>
      <Link to={`/p/${encodeURIComponent(item.projectId)}/work`} onClick={onOpen} className="font-label text-label-md text-primary underline self-start">
        Open the project's work screen
      </Link>
    </div>
  );
}
