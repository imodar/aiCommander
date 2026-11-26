import type { ReactNode } from "react";
import { ApiRequestError } from "../api/client";
import { Card } from "./ui";

/* Small building blocks shared by the operations pages. Design tokens only. */

export function Panel({ title, actions, children, className = "" }: { title: string; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Card className={`p-gutter-lg flex flex-col gap-gutter-md min-w-0 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
        <h2 className="font-title text-title-md">{title}</h2>
        {actions && <div className="flex flex-wrap items-center gap-gutter-xs">{actions}</div>}
      </div>
      {children}
    </Card>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <Card className="p-gutter-md min-w-0">
      <p className="font-label text-label-sm text-on-surface-variant">{label}</p>
      <div className="font-headline text-headline-md tabular-nums mt-gutter-xs truncate">{value}</div>
      {hint && <p className="font-label text-label-sm text-on-surface-variant">{hint}</p>}
    </Card>
  );
}

export function KV({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-gutter-md gap-y-gutter-xs font-body text-body-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-on-surface-variant">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export const fieldClass = "px-gutter-sm py-1.5 rounded bg-surface border border-outline-variant font-body text-body-sm focus:outline-none focus:border-primary";

export function Field({ label, children, className = "" }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={`flex flex-col gap-gutter-xs min-w-0 ${className}`}>
      <span className="font-label text-label-sm text-on-surface-variant">{label}</span>
      {children}
    </label>
  );
}

export function errText(e: unknown): string {
  return e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : String(e);
}

export function when(iso: string | null | undefined): string {
  if (!iso) return "Unknown";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "Unknown" : d.toLocaleString();
}
