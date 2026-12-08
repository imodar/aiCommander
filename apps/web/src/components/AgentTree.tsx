import { useEffect, useState } from "react";
import { ApiRequestError } from "../api/client";
import { type AgentNode, type AgentTree as Tree, secretaryApi } from "../api/secretary";
import { Badge, Dot, Icon, type Tone } from "./ui";

/*
 * Every agent and subagent of the project, live: what each works on now and its last tool. Read by the
 * server from Claude Code's own transcript files (no hooks, nothing typed into any session).
 */

const STATE: Record<AgentNode["state"], { tone: Tone; label: string }> = {
  working: { tone: "primary", label: "working" },
  idle: { tone: "neutral", label: "idle" },
  done: { tone: "success", label: "done" },
  unknown: { tone: "warning", label: "unknown" },
};

function ago(s: number | null): string {
  if (s === null) return "";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 3600)} h`;
}

const shortModel = (m: string | null | undefined) => (m ? (/opus/.test(m) ? "opus" : /sonnet/.test(m) ? "sonnet" : /haiku/.test(m) ? "haiku" : m.replace(/^claude-/, "").slice(0, 16)) : null);

const fmt = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

/** How full the context window is: 200k tokens, or 1M once a session went past that (a 1M-context model). */
function contextShare(n: AgentNode): number | null {
  const c = n.usage?.context;
  if (!c) return null;
  const size = c > 200_000 || /\[1m\]/i.test(n.model ?? "") ? 1_000_000 : 200_000;
  return Math.min(100, Math.round((c / size) * 100));
}

function Usage({ n }: { n: AgentNode }) {
  const share = contextShare(n);
  const u = n.usage;
  const done = n.plan.filter((p) => p.status === "completed").length;
  if (!u && !n.plan.length) return null;
  const total = u ? u.input + u.output + u.cacheRead + u.cacheWrite : 0;
  return (
    <span className="flex items-center gap-gutter-xs font-mono text-mono-sm text-on-surface-variant flex-wrap">
      {n.plan.length > 0 && (
        <span title={n.plan.map((p) => `${p.status === "completed" ? "✓" : p.status === "in_progress" ? "▸" : "○"} ${p.text}`).join("\n")}>
          plan {done}/{n.plan.length}
        </span>
      )}
      {share !== null && (
        <span className="flex items-center gap-1" title={`${fmt(u!.context!)} tokens in its context window`}>
          ctx
          <span className="inline-block w-14 h-1.5 rounded-full bg-surface-container overflow-hidden" aria-hidden="true">
            <span className={`block h-full ${share >= 80 ? "bg-error" : share >= 60 ? "bg-warning" : "bg-primary"}`} style={{ width: `${share}%` }} />
          </span>
          {share}%
        </span>
      )}
      {u && total > 0 && (
        <span title={`input ${fmt(u.input)} · output ${fmt(u.output)} · cache read ${fmt(u.cacheRead)} · cache write ${fmt(u.cacheWrite)} (each message counted once)`}>
          {fmt(total)} tokens · {fmt(u.output)} out
        </span>
      )}
    </span>
  );
}

function count(n: AgentNode): number {
  return (n.state === "working" ? 1 : 0) + n.children.reduce((a, c) => a + count(c), 0);
}

function Node({ n, depth, onOpen }: { n: AgentNode; depth: number; onOpen?: (() => void) | undefined }) {
  const st = STATE[n.state];
  const model = shortModel(n.model);
  return (
    <li className="flex flex-col gap-0.5">
      <div className={`flex flex-col gap-0.5 rounded px-gutter-xs py-1 ${n.state === "working" ? "bg-primary-container/30" : ""}`}>
        <div className="flex items-center gap-gutter-xs min-w-0">
          <Dot tone={st.tone} label={st.label} />
          {onOpen ? (
            <button type="button" onClick={onOpen} className="font-label text-label-md font-semibold truncate hover:underline" title="Open its terminal">
              {n.name}
            </button>
          ) : (
            <span className={`font-label text-label-md truncate ${depth === 0 ? "font-semibold" : ""}`}>{n.kind === "subagent" ? `↳ ${n.name}` : n.name}</span>
          )}
          {model && <Badge tone="tertiary">{model}</Badge>}
          <span className="ms-auto font-mono text-mono-sm text-on-surface-variant shrink-0">
            {st.label}
            {n.idleSeconds !== null && n.state !== "working" ? ` · ${ago(n.idleSeconds)}` : ""}
          </span>
        </div>
        {n.title && (
          <span className="font-body text-body-sm text-on-surface line-clamp-2 break-words" dir="auto" title={n.lastPrompt ?? n.title}>
            {n.title}
          </span>
        )}
        {n.currentStep && (
          <span className="font-body text-body-sm text-on-surface-variant truncate" dir="auto">
            ▸ {n.currentStep}
          </span>
        )}
        <Usage n={n} />
        {n.lastTool && (
          <span className="font-mono text-mono-sm text-on-surface-variant truncate" title={n.lastTool.detail ?? n.lastTool.name}>
            ⚙ {n.lastTool.name}
            {n.lastTool.detail ? `: ${n.lastTool.detail}` : ""}
          </span>
        )}
      </div>
      {n.children.length > 0 && (
        <ul className="ms-gutter-sm ps-gutter-xs border-s border-outline-variant flex flex-col gap-0.5" aria-label={`${n.name}'s subagents`}>
          {n.children.map((c) => (
            <Node key={c.id} n={c} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function AgentTreePanel({ projectId, onOpen }: { projectId: string; onOpen?: (source: string, session: string) => void }) {
  const [tree, setTree] = useState<Tree | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ctl: AbortController | null = null;
    const tick = async () => {
      ctl = new AbortController();
      try {
        const t = await secretaryApi.tree(projectId, ctl.signal);
        if (stop) return;
        setTree(t);
        setError(null);
      } catch (e) {
        if (stop || (e instanceof DOMException && e.name === "AbortError")) return;
        setError(e instanceof ApiRequestError ? e.message : String(e));
      }
      if (!stop) timer = setTimeout(() => void tick(), document.visibilityState === "visible" ? 5000 : 30_000);
    };
    void tick();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      ctl?.abort();
    };
  }, [projectId]);

  const rows = tree?.sources.flatMap((s) => s.sessions.map((r) => ({ ...r, source: s.id }))) ?? [];
  const working = rows.reduce((n, r) => n + count(r.node), 0);
  const broken = tree?.sources.filter((s) => s.error) ?? [];
  return (
    <section className="rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-sm" aria-label="Who is doing what">
      <h2 className="flex items-center gap-gutter-xs font-title text-title-sm">
        <Icon name="account_tree" size={18} /> Who is doing what
        {working > 0 && (
          <Badge tone="primary" dot>
            {working} working
          </Badge>
        )}
      </h2>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      {!tree && !error && <p className="font-body text-body-sm text-on-surface-variant">Reading the sessions…</p>}
      {tree && rows.length === 0 && !broken.length && <p className="font-body text-body-sm text-on-surface-variant">No Claude Code session is running in this project.</p>}
      {rows.length > 0 && (
        <ul className="flex flex-col gap-gutter-xs">
          {rows.map((r) => (
            <Node
              key={`${r.source}/${r.node.id}`}
              n={{ ...r.node, name: r.label && r.label !== r.node.name ? `${r.node.name} · ${r.label}` : r.node.name }}
              depth={0}
              onOpen={onOpen && r.tmuxSession ? () => onOpen(r.source, r.tmuxSession!) : undefined}
            />
          ))}
        </ul>
      )}
      {broken.map((s) => (
        <p key={s.id} className="font-body text-body-sm text-on-surface-variant break-words">
          {s.label}: {s.error}
        </p>
      ))}
    </section>
  );
}
