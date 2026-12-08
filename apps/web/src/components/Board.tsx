import { useEffect, useRef, useState } from "react";
import { ApiRequestError } from "../api/client";
import { needsApi, type BoardCard, type BoardColumn, type BoardView } from "../api/direct";
import { Drawer } from "./Drawer";
import { Badge, Button, type Tone } from "./ui";

/**
 * The project board: Claude Code's own plan steps, worktrees and branches, pull requests and issues, open
 * problems and sessions waiting on the owner, as one kanban. Read-only: it shows where work stands and
 * dispatches nothing (orch and the agents keep doing that).
 */

const COLUMN: Record<BoardColumn, { label: string; hint: string; tone: Tone }> = {
  todo: { label: "Plan", hint: "steps not started, open issues", tone: "neutral" },
  doing: { label: "Working", hint: "steps in progress, active worktrees and branches", tone: "primary" },
  needs: { label: "Needs you", hint: "questions on a screen, open problems", tone: "warning" },
  review: { label: "Review", hint: "open pull requests, branches with no PR", tone: "tertiary" },
  done: { label: "Done", hint: "finished steps, recently merged", tone: "success" },
};

const KIND: Record<BoardCard["kind"], string> = { step: "step", worktree: "worktree", branch: "branch", pr: "PR", issue: "issue", problem: "problem", waiting: "question" };

export function Board({ projectId, onOpenSession }: { projectId: string; onOpenSession: (name: string) => boolean }) {
  const [view, setView] = useState<BoardView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<BoardCard | null>(null);
  const [filter, setFilter] = useState<string>("");
  const ctl = useRef<AbortController | null>(null);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      ctl.current?.abort();
      ctl.current = new AbortController();
      try {
        const v = await needsApi.board(projectId, ctl.current.signal);
        if (stop) return;
        setView(v);
        setError(null);
      } catch (e) {
        if (stop || (e instanceof DOMException && e.name === "AbortError")) return;
        setError(e instanceof ApiRequestError ? e.message : String(e));
      }
      if (!stop) timer = setTimeout(() => void tick(), document.visibilityState === "visible" ? 10_000 : 60_000);
    };
    void tick();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      ctl.current?.abort();
    };
  }, [projectId]);

  if (!view) return <p className="p-gutter-md font-body text-body-md text-on-surface-variant">{error ?? "Reading the plan, branches and pull requests…"}</p>;

  const people = [...new Set(view.cards.map((c) => c.who?.split(" › ")[0]).filter((x): x is string => !!x))].sort();
  const cards = filter ? view.cards.filter((c) => (c.who ?? "").startsWith(filter)) : view.cards;
  const notes = [
    !view.sources.plan ? "Claude Code's plan could not be read" : null,
    !view.sources.git ? "no work folder on this server (worktrees and branches not shown)" : null,
    view.sources.githubError ? `GitHub: ${view.sources.githubError}` : !view.sources.github ? "no GitHub repository for this project" : null,
  ].filter((x): x is string => !!x);

  return (
    <div className="flex flex-col gap-gutter-sm min-h-0 h-full p-gutter-sm">
      <div className="flex flex-wrap items-center gap-gutter-xs">
        <span className="font-title text-title-sm">Board</span>
        <span className="font-label text-label-sm text-on-surface-variant">read-only · updated {new Date(view.at).toLocaleTimeString()}</span>
        {people.length > 1 && (
          <select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Show the cards of" className="ms-auto rounded border border-outline-variant bg-surface px-gutter-xs py-1 font-label text-label-md">
            <option value="">Everyone</option>
            {people.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        )}
      </div>
      {notes.length > 0 && <p className="font-label text-label-sm text-on-surface-variant">{notes.join(" · ")}</p>}
      <div className="flex-1 min-h-0 flex gap-gutter-sm overflow-x-auto pb-gutter-xs" role="list" aria-label="Board columns">
        {view.columns.map((col) => {
          const mine = cards.filter((c) => c.column === col);
          return (
            <section key={col} role="listitem" aria-label={`${COLUMN[col].label}: ${mine.length}`} className="w-56 shrink-0 lg:w-auto lg:min-w-[11rem] lg:flex-1 lg:shrink flex flex-col gap-gutter-xs rounded-md bg-surface-container-low p-gutter-xs min-h-0">
              <header className="flex items-center gap-gutter-xs px-1" title={COLUMN[col].hint}>
                <Badge tone={COLUMN[col].tone} dot>
                  {COLUMN[col].label}
                </Badge>
                <span className="font-label text-label-sm text-on-surface-variant">{mine.length}</span>
              </header>
              <div className="flex flex-col gap-gutter-xs overflow-y-auto min-h-0">
                {mine.map((c) => (
                  <button key={c.id} type="button" onClick={() => setOpen(c)} className="press text-start rounded bg-surface border border-outline-variant p-gutter-xs flex flex-col gap-1 hover:bg-surface-container">
                    <span className="font-body text-body-sm text-on-surface break-words" dir="auto">
                      {c.title}
                    </span>
                    <span className="flex flex-wrap gap-1 items-center font-label text-label-sm text-on-surface-variant">
                      <span className="px-1.5 rounded bg-surface-container text-[11px]">{KIND[c.kind]}</span>
                      {c.who && <span className="truncate max-w-[10rem]">{c.who}</span>}
                      {c.meta.slice(0, 2).map((m) => (
                        <span key={m} className="truncate max-w-[12rem]">
                          · {m}
                        </span>
                      ))}
                    </span>
                  </button>
                ))}
                {!mine.length && <span className="px-1 font-label text-label-sm text-on-surface-variant">nothing</span>}
              </div>
            </section>
          );
        })}
      </div>
      {open && (
        <Drawer
          title={open.title}
          onClose={() => setOpen(null)}
          actions={
            <span className="flex gap-gutter-xs">
              {open.url && (
                <a href={open.url} target="_blank" rel="noreferrer" className="press inline-flex items-center px-gutter-lg py-2 rounded-full bg-surface-container-low border border-outline-variant font-label text-label-md">
                  Open on GitHub
                </a>
              )}
              {open.who && (open.kind === "step" || open.kind === "waiting") && (
                <Button
                  onClick={() => {
                    if (onOpenSession(open.who!.split(" › ")[0]!)) setOpen(null);
                  }}
                >
                  Open its terminal
                </Button>
              )}
            </span>
          }
        >
          <dl className="grid grid-cols-[auto_1fr] gap-x-gutter-sm gap-y-1 font-body text-body-sm">
            <dt className="text-on-surface-variant">Column</dt>
            <dd>{COLUMN[open.column].label}</dd>
            <dt className="text-on-surface-variant">Kind</dt>
            <dd>{KIND[open.kind]}</dd>
            {open.who && (
              <>
                <dt className="text-on-surface-variant">Who</dt>
                <dd>{open.who}</dd>
              </>
            )}
            {open.meta.length > 0 && (
              <>
                <dt className="text-on-surface-variant">Facts</dt>
                <dd>{open.meta.join(" · ")}</dd>
              </>
            )}
            {open.at && (
              <>
                <dt className="text-on-surface-variant">When</dt>
                <dd>{new Date(open.at).toLocaleString()}</dd>
              </>
            )}
          </dl>
          {open.detail && (
            <pre className="mt-gutter-sm rounded bg-surface-container-low p-gutter-sm font-mono text-mono-sm whitespace-pre-wrap break-words" dir="auto">
              {open.detail}
            </pre>
          )}
          {open.kind === "waiting" && <p className="mt-gutter-sm font-body text-body-sm text-on-surface-variant">Answer it from the “needs you” button at the top of the page.</p>}
        </Drawer>
      )}
    </div>
  );
}
