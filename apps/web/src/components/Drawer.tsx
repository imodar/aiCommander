import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "./ui";

/**
 * Accessible side drawer: a modal dialog on the inline-end edge. Focus moves into it when it opens and goes
 * back to what had it when it closes; Escape and a click on the backdrop close it.
 */
export function Drawer({
  title,
  onClose,
  children,
  actions,
  wide,
}: {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  actions?: ReactNode;
  wide?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const titleId = useRef(`drawer-${Math.random().toString(36).slice(2)}`).current;

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close.current();
      }
      if (e.key === "Tab" && panel.current) {
        // Keep focus inside the dialog.
        const f = panel.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
        if (f.length === 0) return;
        const first = f[0]!;
        const last = f[f.length - 1]!;
        if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (before && document.contains(before)) before.focus();
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex justify-end" style={{ background: "rgb(0 0 0 / 0.35)" }} onClick={() => close.current()} data-testid="drawer-backdrop">
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className={`h-full w-full ${wide ? "max-w-4xl" : "max-w-2xl"} overflow-y-auto bg-surface border-s border-outline-variant shadow-lg flex flex-col outline-none`}
      >
        <div className="sticky top-0 z-10 bg-surface border-b border-outline-variant px-gutter-lg py-gutter-sm flex items-center justify-between gap-gutter-sm">
          <h2 id={titleId} className="font-title text-title-md min-w-0 truncate">
            {title}
          </h2>
          <div className="flex items-center gap-gutter-xs shrink-0">
            {actions}
            <Button variant="ghost" className="py-1" onClick={() => close.current()} aria-label="Close">
              Close
            </Button>
          </div>
        </div>
        <div className="p-gutter-lg flex flex-col gap-gutter-md font-body text-body-sm min-w-0">{children}</div>
      </div>
    </div>
  );
}
