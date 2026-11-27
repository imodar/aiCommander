import type { Observed } from "@aicommander/contracts";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import type { ApiRequestError } from "../api/client";
import type { IconName } from "../icons";

export function Icon({ name, filled, className = "", size = 18 }: { name: IconName; filled?: boolean; className?: string; size?: number }) {
  return (
    <span className={`material-symbols-outlined ${filled ? "filled" : ""} ${className}`} style={{ fontSize: size }} aria-hidden="true">
      {name}
    </span>
  );
}

export type Tone = "neutral" | "primary" | "success" | "warning" | "error" | "tertiary";

const toneBadge: Record<Tone, string> = {
  neutral: "bg-surface-container text-on-surface-variant",
  primary: "bg-primary-container text-on-primary-container",
  success: "bg-success-container text-on-success-container",
  warning: "bg-warning-container text-on-warning-container",
  error: "bg-error-container text-on-error-container",
  tertiary: "bg-tertiary-container text-on-tertiary-container",
};
const toneDot: Record<Tone, string> = {
  neutral: "bg-outline",
  primary: "bg-primary",
  success: "bg-success",
  warning: "bg-warning",
  error: "bg-error",
  tertiary: "bg-tertiary",
};

export function Badge({ tone = "neutral", dot, children, title }: { tone?: Tone; dot?: boolean; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-gutter-xs px-2.5 py-0.5 rounded-full font-label text-label-sm whitespace-nowrap ${toneBadge[tone]}`}
    >
      {dot && <span className={`w-1.5 h-1.5 rounded-full ${toneDot[tone]}`} aria-hidden="true" />}
      {children}
    </span>
  );
}

export function Dot({ tone, label }: { tone: Tone; label: string }) {
  return <span role="img" aria-label={label} title={label} className={`inline-block w-2 h-2 rounded-full shrink-0 ${toneDot[tone]}`} />;
}

type BtnVariant = "primary" | "secondary" | "ghost" | "danger";
const btn: Record<BtnVariant, string> = {
  primary: "lift bg-primary text-on-primary hover:bg-on-primary-container dark:hover:bg-inverse-primary dark:hover:text-on-surface",
  secondary: "bg-surface-container-low border border-outline-variant text-on-surface hover:bg-surface-container",
  ghost: "text-on-surface-variant hover:bg-surface-container",
  danger: "lift bg-error text-on-error hover:opacity-90",
};
export function Button({
  variant = "secondary",
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant }) {
  return (
    <button
      type="button"
      {...rest}
      className={`inline-flex items-center justify-center gap-gutter-xs px-gutter-lg py-2 rounded-full font-label text-label-md transition-colors duration-100 ease-state-change disabled:opacity-50 disabled:cursor-not-allowed ${btn[variant]} ${className}`}
    />
  );
}

export function Card({ children, className = "", as: As = "section", "aria-label": label }: { children: ReactNode; className?: string; as?: "section" | "article" | "div"; "aria-label"?: string }) {
  return <As className={`rounded-md bg-surface-container-lowest ${className}`} {...(label ? { "aria-label": label } : {})}>{children}</As>;
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-gutter-md mb-gutter-lg">
      <div className="min-w-0">
        <h1 className="font-headline text-headline-lg text-on-surface">{title}</h1>
        {subtitle && <p className="font-body text-body-md text-on-surface-variant mt-gutter-xs">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-gutter-sm">{actions}</div>}
    </header>
  );
}

/* ---- states (Stitch: required_ui_error_states) ---------------------------- */

export function StateBox({
  icon,
  title,
  children,
  tone = "neutral",
  action,
}: {
  icon: IconName;
  title: string;
  children?: ReactNode;
  tone?: Tone;
  action?: ReactNode;
}) {
  const color = tone === "error" ? "text-error" : tone === "warning" ? "text-warning" : "text-on-surface-variant";
  return (
    <div role={tone === "error" ? "alert" : "status"} className="flex flex-col items-center text-center gap-gutter-sm px-gutter-lg py-section">
      <Icon name={icon} size={32} className={color} />
      <h2 className="font-title text-title-md text-on-surface">{title}</h2>
      {children && <div className="bidi-plain font-body text-body-sm text-on-surface-variant max-w-md text-pretty">{children}</div>}
      {action}
    </div>
  );
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" className="flex items-center justify-center gap-gutter-sm py-section text-on-surface-variant">
      <span className="w-4 h-4 rounded-full border-2 border-outline-variant border-t-primary animate-spin" aria-hidden="true" />
      <span className="font-label text-label-md">{label}</span>
    </div>
  );
}

export function ErrorState({ error, onRetry, what }: { error: ApiRequestError; onRetry?: () => void; what: string }) {
  const disconnected = error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504;
  if (error.status === 404 && error.code === "not_found" && what.startsWith("endpoint:")) {
    return <NotConnected what={what.slice(9)} />;
  }
  return (
    <StateBox
      icon={disconnected ? "cloud_off" : error.status === 403 ? "lock" : "error"}
      tone={disconnected ? "warning" : "error"}
      title={disconnected ? "Control plane disconnected" : error.status === 403 ? "Permission denied" : `Could not load ${what}`}
      action={onRetry && error.error.retryable ? <Button onClick={onRetry}>Retry</Button> : undefined}
    >
      {error.message}
    </StateBox>
  );
}

export function NotConnected({ what }: { what: string }) {
  return (
    <StateBox icon="link_off" title={`${what} not connected`}>
      The backend does not expose this yet. Nothing is shown here until real data is available.
    </StateBox>
  );
}

/** Provenance line required for every Observed<T> response. */
export function ObservedMeta({ o }: { o: Pick<Observed<unknown>, "source" | "observedAt" | "freshness" | "confidence" | "capability" | "errors"> }) {
  const tone: Tone =
    o.freshness === "live" || o.freshness === "fresh" ? "success" : o.freshness === "stale" ? "warning" : "neutral";
  return (
    <div className="flex flex-wrap items-center gap-gutter-xs font-mono text-mono-sm text-on-surface-variant">
      <Badge tone={tone} dot>
        {o.freshness}
      </Badge>
      <span>source {o.source}</span>
      <span aria-hidden="true">·</span>
      <span>{o.confidence}</span>
      <span aria-hidden="true">·</span>
      <time dir="ltr" dateTime={o.observedAt}>{new Date(o.observedAt).toLocaleTimeString()}</time>
      {o.source === "fixture" && <Badge tone="warning">Fixture data</Badge>}
      {o.capability !== "supported" && <Badge tone="warning">capability {o.capability}</Badge>}
      {o.errors.map((e, i) => (
        <Badge key={i} tone="error" title={e.message}>
          {e.code}
        </Badge>
      ))}
    </div>
  );
}
