import type { DurationCategory, Sourced, TaskBoardState, TowerConfidence, TowerFreshness, TowerPullState, TowerSection } from "@aicommander/contracts";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ApiRequestError } from "../../api/client";
import { relativeTime } from "../../lib/format";
import { renderMarkdown as renderMd } from "../../lib/markdown";
import { Badge, type Tone } from "../ui";

/* Shared pieces of the Factory Control Tower page. Unknown is always shown as "Unknown", never as zero. */

export type PlainLoad<T> =
  | { state: "loading"; data?: undefined; error?: undefined }
  | { state: "ready"; data: T; error?: undefined }
  | { state: "error"; data?: T | undefined; error: ApiRequestError };

/**
 * Fetch plain JSON keyed by `deps`: when they change (another project), the previous resource's data is
 * never returned, and its request is aborted. `reload()` refetches and keeps the current data meanwhile
 * (a failed reload keeps the data too, with the error). `fetcher: null` pauses loading.
 */
export function usePlainLoad<T>(fetcher: ((signal: AbortSignal) => Promise<T>) | null, deps: unknown[]) {
  const key = JSON.stringify(deps);
  const [entry, setEntry] = useState<{ key: string; load: PlainLoad<T> }>({ key, load: { state: "loading" } });
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const enabled = fetcher !== null;
  useEffect(() => {
    if (!fetcher) return;
    const ac = new AbortController();
    fetcher(ac.signal).then(
      (data) => {
        if (!ac.signal.aborted) setEntry({ key, load: { state: "ready", data } });
      },
      (e: unknown) => {
        if (ac.signal.aborted) return;
        const error = e instanceof ApiRequestError ? e : new ApiRequestError(0, { code: "internal", message: String(e), retryable: true });
        setEntry((prev) => ({ key, load: { state: "error", error, data: prev.key === key ? prev.load.data : undefined } }));
      },
    );
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce, enabled]);
  const load: PlainLoad<T> = entry.key === key ? entry.load : { state: "loading" };
  return [load, reload] as const;
}

/** Calls `fn` every `ms` while the page is visible, and when it becomes visible again. */
export function useVisibleInterval(fn: () => void, ms: number) {
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && fn(), ms);
    const onVis = () => document.visibilityState === "visible" && fn();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [fn, ms]);
}

export const errMessage = (e: unknown) => (e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : String(e));

// ---- formatting ------------------------------------------------------------------------------

/** A span of time, compact: 45s, 12m, 5h 3m, 3d 4h. */
export function age(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export const rel = (iso: string | null | undefined, now: number) => (iso ? relativeTime(iso, now) : "Unknown");
export const dateOnly = (iso: string | null | undefined) => {
  if (!iso) return "Unknown";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString();
};
export const dateTime = (iso: string | null | undefined) => {
  if (!iso) return "Unknown";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};
export const n = (v: number | null | undefined) => (v === null || v === undefined ? "Unknown" : String(v));

/** Hover text for a sourced value: where it comes from, how sure, when. */
export function provenance(s: Pick<Sourced<unknown>, "source" | "confidence" | "observedAt" | "note">): string {
  return [`source: ${s.source}`, `confidence: ${s.confidence}`, `observed: ${s.observedAt ? dateTime(s.observedAt) : "Unknown"}`, s.note ? `note: ${s.note}` : null]
    .filter(Boolean)
    .join("\n");
}

export function sectionTitle(name: string, s: TowerSection | undefined): string {
  if (!s) return `source: ${name}`;
  return [`source: ${name}`, `freshness: ${s.freshness}`, `observed: ${s.observedAt ? dateTime(s.observedAt) : "Unknown"}`, s.error ? `error: ${s.error}` : null].filter(Boolean).join("\n");
}

/** A Sourced value: its value (or Unknown) with its provenance on hover. */
export function SourcedText({ s, fmt, className = "" }: { s: Sourced<string> | Sourced<number>; fmt?: (v: string | number) => string; className?: string }) {
  const v = s.value;
  return (
    <span title={provenance(s)} className={`${v === null ? "text-on-surface-variant" : ""} ${className}`}>
      {v === null ? "Unknown" : fmt ? fmt(v) : String(v)}
    </span>
  );
}

// ---- tones (always shown with their text label) -----------------------------------------------

export const taskTone: Record<TaskBoardState, Tone> = {
  backlog: "neutral",
  "spec-required": "neutral",
  ready: "neutral",
  assigned: "primary",
  building: "primary",
  "review-pending": "primary",
  reviewing: "primary",
  "changes-required": "tertiary",
  "ci-running": "primary",
  "integration-pending": "primary",
  "merge-ready": "tertiary",
  blocked: "error",
  merged: "success",
  accepted: "success",
  unknown: "warning",
};

export const pullTone: Record<TowerPullState, Tone> = {
  draft: "neutral",
  "ci-running": "primary",
  "ci-failed": "error",
  "changes-requested": "tertiary",
  "review-pending": "primary",
  "gate-failed": "error",
  conflict: "error",
  "merge-blocked": "error",
  "merge-ready": "tertiary",
  merged: "success",
  closed: "neutral",
  unknown: "warning",
};

export const freshnessTone: Record<TowerFreshness, Tone> = { live: "primary", stale: "warning", unknown: "warning" };
export const confidenceTone: Record<TowerConfidence, Tone> = { verified: "success", reported: "neutral", inferred: "tertiary", unknown: "warning" };

/** Free-text runtime states (agents, lane rounds, checks) to a tone. */
export function stateTone(state: string | null | undefined): Tone {
  const s = (state ?? "").toLowerCase();
  if (!s || /unknown|stale|lost/.test(s)) return "warning";
  if (/block|error|fail|stuck|dead|crash|denied|rate/.test(s)) return "error";
  if (/done|complete|merged|success|accepted|exited|finished|passed/.test(s)) return "success";
  if (/idle|stopped|paused|ended|closed|offline/.test(s)) return "neutral";
  if (/wait|queue|pending|permission/.test(s)) return "tertiary";
  return "primary";
}

export function TaskStateBadge({ state, source, confidence, since }: { state: TaskBoardState; source?: string; confidence?: TowerConfidence; since?: string | null }) {
  const title = source ? `source: ${source}\nconfidence: ${confidence ?? "unknown"}${since !== undefined ? `\nsince: ${since ? dateTime(since) : "before Commander watched"}` : ""}` : undefined;
  return (
    <Badge tone={taskTone[state]} dot {...(title ? { title } : {})}>
      {state}
    </Badge>
  );
}

export function PullStateBadge({ state }: { state: TowerPullState }) {
  return (
    <Badge tone={pullTone[state]} dot>
      {state}
    </Badge>
  );
}

export function FreshBadge({ f, title }: { f: TowerFreshness; title?: string }) {
  return (
    <Badge tone={freshnessTone[f]} dot {...(title ? { title } : {})}>
      {f === "live" ? "LIVE" : f === "stale" ? "STALE" : "UNKNOWN"}
    </Badge>
  );
}

// ---- durations --------------------------------------------------------------------------------

export const DURATION_CATEGORIES: DurationCategory[] = ["execution", "waiting-review", "waiting-author", "waiting-merge", "waiting-owner", "unknown"];
export const durationColor: Record<DurationCategory, string> = {
  execution: "bg-primary",
  "waiting-review": "bg-tertiary",
  "waiting-author": "bg-warning",
  "waiting-merge": "bg-success",
  "waiting-owner": "bg-error",
  unknown: "bg-outline-variant",
};

export function DurationLegend() {
  return (
    <div className="flex flex-wrap gap-gutter-sm" aria-label="Duration categories">
      {DURATION_CATEGORIES.map((c) => (
        <span key={c} className="flex items-center gap-gutter-xs font-label text-label-sm text-on-surface-variant">
          <span className={`w-2.5 h-2.5 rounded-sm ${durationColor[c]}`} aria-hidden="true" />
          {c}
        </span>
      ))}
    </div>
  );
}

export function DurationBar({ durations, watchedSince }: { durations: Array<{ category: DurationCategory; ms: number }>; watchedSince: string | null }) {
  const by = new Map<DurationCategory, number>();
  for (const d of durations) by.set(d.category, (by.get(d.category) ?? 0) + Math.max(0, d.ms));
  const total = [...by.values()].reduce((a, b) => a + b, 0);
  if (total === 0) return <span className="text-on-surface-variant">Unknown</span>;
  const label = DURATION_CATEGORIES.filter((c) => by.get(c)).map((c) => `${c} ${age(by.get(c)!)}`).join(", ");
  const caveat = watchedSince ? `Watched since ${dateTime(watchedSince)}; earlier time is unknown, not counted.` : "Watch start unknown.";
  return (
    <div className="flex flex-col gap-0.5 min-w-32" title={`${label}\n${caveat}`}>
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-surface-container" role="img" aria-label={`${label}. ${caveat}`}>
        {DURATION_CATEGORIES.map((c) =>
          by.get(c) ? <span key={c} className={durationColor[c]} style={{ width: `${(by.get(c)! / total) * 100}%` }} /> : null,
        )}
      </div>
      <span className="font-label text-label-sm text-on-surface-variant">{age(total)} watched</span>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="font-body text-body-sm text-on-surface-variant py-gutter-sm">{children}</p>;
}

export const thClass = "text-start font-label text-label-sm text-on-surface-variant py-1.5 pe-gutter-sm whitespace-nowrap";
export const tdClass = "py-1.5 pe-gutter-sm align-top";
export const linkBtn = "text-primary hover:underline font-label text-label-md text-start";
export const selectClass = "px-gutter-sm py-1 rounded bg-surface border border-outline-variant font-body text-body-sm focus:outline-none focus:border-primary";

export function Markdown({ src }: { src: string }) {
  return <article className="prose-ac" data-testid="tower-markdown" dangerouslySetInnerHTML={{ __html: renderMd(src) }} />;
}
