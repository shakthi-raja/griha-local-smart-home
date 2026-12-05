"use client";

import { useEffect, useId, useRef } from "react";
import type { ReactNode } from "react";
import { Check, LoaderCircle, X } from "lucide-react";
import type { Source } from "@/lib/api";
import { cn } from "@/lib/format";
import { useNow } from "@/lib/use-api";
import { formatRelative } from "@/lib/format";

export type Tone = "neutral" | "lamp" | "sage" | "clay" | "iris" | "sky" | "straw";

export const TONE_VAR: Record<Tone, string> = {
  neutral: "var(--subtle)",
  lamp: "var(--lamp)",
  sage: "var(--sage)",
  clay: "var(--clay)",
  iris: "var(--iris)",
  sky: "var(--sky)",
  straw: "var(--straw)",
};

/* ---------------------------------------------------------------- status */

export function StatusDot({ tone = "sage", pulse = false, className }: { tone?: Tone; pulse?: boolean; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block h-2 w-2 shrink-0 rounded-full", pulse && "animate-pulse-dot", className)}
      style={{ backgroundColor: TONE_VAR[tone] }}
    />
  );
}

export function Badge({ tone = "neutral", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-2xs font-semibold", className)}
      style={{
        color: TONE_VAR[tone],
        borderColor: `color-mix(in srgb, ${TONE_VAR[tone]} 38%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${TONE_VAR[tone]} 11%, transparent)`,
      }}
    >
      {children}
    </span>
  );
}

export function SourceBadge({ source, className }: { source: Source | undefined; className?: string }) {
  if (!source) {
    return (
      <span className={cn("inline-flex items-center gap-1.5 text-2xs font-medium text-subtle", className)}>
        <StatusDot tone="neutral" />
        checking
      </span>
    );
  }
  const live = source === "live";
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 text-2xs font-medium", className)}
      title={
        live
          ? "Connected to the local backend on this machine"
          : "The local backend is not reachable — showing synthetic demo fixtures"
      }
    >
      <StatusDot tone={live ? "sage" : "straw"} pulse={live} />
      {live ? "Live · local server" : "Demo data"}
    </span>
  );
}

/* --------------------------------------------------------------- controls */

export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
  pending = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  pending?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={pending || undefined}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors duration-200",
        checked ? "border-transparent bg-lamp" : "border-line-strong bg-[color:var(--line)] hover:border-[color:var(--muted)]",
        disabled && "cursor-not-allowed opacity-45",
      )}
    >
      <span
        className={cn(
          "pointer-events-none flex h-5 w-5 items-center justify-center rounded-full shadow-knob transition-transform duration-200 ease-out",
          checked ? "translate-x-[1.625rem]" : "translate-x-1",
        )}
        style={{ backgroundColor: checked ? "var(--lamp-ink)" : "var(--subtle)" }}
      >
        {pending ? (
          <LoaderCircle className="h-3 w-3 animate-spin" strokeWidth={2.5} />
        ) : checked ? (
          <Check className="h-3 w-3" strokeWidth={3} />
        ) : null}
      </span>
    </button>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  className,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  label: string;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn("inline-flex rounded-lg border border-line bg-bg-soft p-0.5", className)}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={cn(
              "rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors duration-150",
              active ? "bg-raised text-fg" : "text-muted hover:text-fg",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/* ---------------------------------------------------------------- layout */

export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={cn("panel", className)}>{children}</section>;
}

export function PanelHeader({
  title,
  subtitle,
  action,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex items-start justify-between gap-3 px-5 pb-1 pt-4", className)}>
      <div className="min-w-0">
        <h2 className="text-sm font-semibold tracking-[-0.01em] text-fg">{title}</h2>
        {subtitle ? <p className="mt-0.5 text-xs text-subtle">{subtitle}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export function PageHeader({
  title,
  lead,
  children,
  className,
}: {
  title: ReactNode;
  lead?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3", className)}>
      <div className="min-w-0">
        <h1 className="text-balance text-[1.75rem] font-semibold leading-9 tracking-[-0.025em] text-fg">{title}</h1>
        {lead ? <p className="mt-1.5 max-w-[62ch] text-sm leading-6 text-muted">{lead}</p> : null}
      </div>
      {children ? <div className="flex flex-wrap items-center gap-2">{children}</div> : null}
    </header>
  );
}

export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-3 flex items-end justify-between gap-3">
      <h2 className="text-sm font-semibold tracking-[-0.01em] text-fg">{children}</h2>
      {action}
    </div>
  );
}

/* ----------------------------------------------------------------- states */

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("skeleton", className)} />;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
      {icon ? <div className="mb-1 text-[color:var(--subtle)]">{icon}</div> : null}
      <p className="text-sm font-semibold text-fg">{title}</p>
      {description ? <p className="max-w-[42ch] text-xs leading-5 text-subtle">{description}</p> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

export function RelativeTime({ iso, className }: { iso: string | null | undefined; className?: string }) {
  const now = useNow(30_000);
  return (
    <time className={className} dateTime={iso ?? undefined} title={iso ? new Date(iso).toLocaleString() : undefined}>
      {formatRelative(iso, now)}
    </time>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle aria-hidden className={cn("h-4 w-4 animate-spin", className)} strokeWidth={2} />;
}

/** State badge for device actions / execution statuses. */
export function ExecutionBadge({ status, errorCode }: { status: string; errorCode?: string | null }) {
  if (status === "PENDING") return <Badge tone="straw">sent</Badge>;
  if (status === "TIMEOUT") {
    return errorCode === "DEVICE_OFFLINE" ? (
      <Badge tone="neutral">board offline</Badge>
    ) : (
      <Badge tone="clay">not confirmed</Badge>
    );
  }
  if (status === "ERROR") return <Badge tone="clay">failed</Badge>;
  // OK (the only other terminal state) is the happy path.
  return <Badge tone="sage">confirmed</Badge>;
}

/* ----------------------------------------------------------------- modal */

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  panelClassName,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  panelClassName?: string;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleClose = () => onClose();
    dialog.addEventListener("close", handleClose);
    return () => dialog.removeEventListener("close", handleClose);
  }, [onClose]);

  return (
    <dialog
      ref={dialogRef}
      className="modal"
      aria-labelledby={titleId}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <div
        className={cn(
          "flex max-h-[88dvh] w-[min(94vw,42rem)] flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-pop",
          panelClassName,
        )}
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-md font-semibold tracking-[-0.01em] text-fg">
              {title}
            </h2>
            {description ? <p className="mt-0.5 text-xs leading-5 text-subtle">{description}</p> : null}
          </div>
          <button type="button" className="icon-btn shrink-0" onClick={onClose} aria-label="Close dialog">
            <X className="h-4 w-4" strokeWidth={2} aria-hidden />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer ? <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">{footer}</div> : null}
      </div>
    </dialog>
  );
}
