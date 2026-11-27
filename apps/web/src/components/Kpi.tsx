import { useEffect, useRef, useState, type ReactNode } from "react";
import type { IconName } from "../icons";
import { Icon } from "./ui";

/**
 * Lavender Telemetry Bento KPI card. Numbers count up when they change
 * (skipped under prefers-reduced-motion). `value: null` means the figure is
 * unknown and is shown as "Unknown", never as 0. Bars are drawn only from a
 * real series passed in; there is no decorative placeholder.
 */

function reducedMotion() {
  return typeof window === "undefined" || !window.matchMedia || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function useCountUp(target: number | null, ms = 700): number | null {
  const [shown, setShown] = useState<number | null>(() => (target === null || reducedMotion() ? target : 0));
  const last = useRef<number>(0);
  useEffect(() => {
    if (target === null || reducedMotion() || typeof requestAnimationFrame === "undefined") {
      setShown(target);
      if (target !== null) last.current = target;
      return;
    }
    const from = last.current;
    let raf = 0;
    const start = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - start) / ms);
      const v = Math.round(from + (target - from) * (1 - (1 - k) ** 3));
      last.current = v;
      setShown(v);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return shown;
}

export function MiniBars({ values, label }: { values: number[]; label: string }) {
  if (values.length === 0) return null;
  const max = Math.max(1, ...values);
  const w = 8;
  const gap = 5;
  const h = 40;
  return (
    <svg role="img" aria-label={label} width={values.length * (w + gap) - gap} height={h} className="shrink-0 flip-rtl">
      {values.map((v, i) => {
        const bh = Math.max(3, (v / max) * h);
        return <rect key={i} x={i * (w + gap)} y={h - bh} width={w} height={bh} rx={w / 2} className={i === values.length - 1 ? "fill-primary" : "fill-primary/35"} />;
      })}
    </svg>
  );
}

export function Kpi({
  label,
  icon,
  value,
  suffix,
  text,
  hint,
  aside,
}: {
  label: string;
  icon: IconName;
  /** A count. null = unknown. Omit when `text` is used instead. */
  value?: number | null;
  suffix?: string | undefined;
  /** Non-numeric value (for example a stream state). */
  text?: ReactNode;
  hint?: ReactNode;
  aside?: ReactNode;
}) {
  const numeric = value !== undefined;
  const shown = useCountUp(numeric ? value : null);
  return (
    <div className="rounded-md bg-surface-container-lowest p-gutter-lg flex items-center justify-between gap-gutter-md min-w-0">
      <div className="min-w-0">
        <p className="font-label text-label-md text-on-surface-variant truncate">{label}</p>
        <div className="mt-gutter-sm flex items-center gap-gutter-sm min-w-0">
          <span className="w-10 h-10 rounded-full bg-inverse-surface text-inverse-on-surface flex items-center justify-center shrink-0" aria-hidden="true">
            <Icon name={icon} size={20} />
          </span>
          {numeric ? (
            value === null ? (
              <span className="font-headline text-headline-lg text-on-surface-variant">Unknown</span>
            ) : (
              <span className="font-headline text-headline-lg tabular-nums" data-count-to={value}>
                {shown}
                {suffix && <span className="font-label text-label-md text-on-surface-variant ms-1">{suffix}</span>}
              </span>
            )
          ) : (
            <span className="font-headline text-headline-lg min-w-0 truncate">{text}</span>
          )}
        </div>
        {hint && <p className="mt-gutter-xs font-label text-label-sm text-on-surface-variant truncate">{hint}</p>}
      </div>
      {aside}
    </div>
  );
}

export function KpiStrip({ children, cols = 3 }: { children: ReactNode; cols?: 3 | 4 }) {
  return <div className={`grid gap-gutter-md sm:grid-cols-2 ${cols === 4 ? "xl:grid-cols-4" : "lg:grid-cols-3"}`}>{children}</div>;
}
