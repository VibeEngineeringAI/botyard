/** Static display primitives: pills, cards, tables, states, headers. */
import type { ComputerState } from "@botyard/core";
import type { HTMLAttributes, ReactNode, TableHTMLAttributes } from "react";
import { cn } from "../lib/cn.ts";
import { Button } from "./controls.tsx";
import { Icon } from "./icons.tsx";

export type Tone = "neutral" | "accent" | "busy" | "ready" | "idle" | "danger";
export const toneText: Record<Tone, string> = {
  neutral: "text-ink",
  accent: "text-accent",
  busy: "text-busy",
  ready: "text-ready",
  idle: "text-idle",
  danger: "text-danger",
};

export interface PillProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: Tone;
  /** Leading status dot. "hollow" is used for idle/stopped. */
  dot?: boolean | "hollow";
  mono?: boolean;
}

export function Pill({ tone = "neutral", dot, mono, className, children, ...rest }: PillProps) {
  return (
    <span
      className={cn(
        "inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-full border border-line bg-surface px-2 text-[12px] font-medium",
        toneText[tone],
        mono && "font-mono",
        className,
      )}
      {...rest}
    >
      {dot && <StatusDot hollow={dot === "hollow"} />}
      {children}
    </span>
  );
}

export function StatusDot({ hollow, className }: { hollow?: boolean; className?: string }) {
  return (
    <i
      aria-hidden="true"
      className={cn("block size-[7px] shrink-0 rounded-full", hollow ? "border-[1.5px] border-current" : "bg-current", className)}
    />
  );
}

/** How each computer state is shown. Orange is reserved for busy/working. */
export const computerStateView: Record<ComputerState | "none", { label: string; tone: Tone; hollow: boolean }> = {
  ready: { label: "Ready", tone: "ready", hollow: false },
  busy: { label: "Busy", tone: "busy", hollow: false },
  booting: { label: "Booting", tone: "busy", hollow: false },
  stopping: { label: "Stopping", tone: "idle", hollow: false },
  idle: { label: "Idle", tone: "idle", hollow: true },
  stopped: { label: "Stopped", tone: "idle", hollow: true },
  failed: { label: "Failed", tone: "danger", hollow: false },
  none: { label: "No computer", tone: "idle", hollow: true },
};

export function StatusPill({ state, children, className }: { state: ComputerState | "none"; children?: ReactNode; className?: string }) {
  const v = computerStateView[state];
  return (
    <Pill tone={v.tone} dot={v.hollow ? "hollow" : true} className={className}>
      {children ?? v.label}
    </Pill>
  );
}

export function Card({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("rounded-panel border border-line bg-surface", className)} {...rest} />;
}

export function SectionLabel({ children, className, as: As = "h2" }: { children: ReactNode; className?: string; as?: "h2" | "h3" | "p" }) {
  return <As className={cn("m-0 label-caps", className)}>{children}</As>;
}

export function Table({ className, ...rest }: TableHTMLAttributes<HTMLTableElement>) {
  return (
    <div className="w-full overflow-x-auto rounded-panel border border-line bg-surface">
      <table
        className={cn(
          "w-full border-collapse text-[13px] [&_th]:label-caps [&_th]:text-left [&_th]:px-3 [&_th]:py-2 [&_th]:border-b [&_th]:border-line",
          "[&_td]:px-3 [&_td]:py-2.5 [&_td]:border-b [&_td]:border-line [&_tr:last-child_td]:border-b-0",
          className,
        )}
        {...rest}
      />
    </div>
  );
}

export function Mono({ className, ...rest }: HTMLAttributes<HTMLSpanElement>) {
  return <span className={cn("font-mono", className)} {...rest} />;
}

export function CodeBlock({ children, className, label }: { children: ReactNode; className?: string; label?: string }) {
  return (
    <pre
      aria-label={label}
      className={cn(
        "m-0 overflow-x-auto whitespace-pre-wrap break-words bg-sunken px-3.5 py-3 font-mono text-[12.5px] leading-[1.6] text-ink",
        className,
      )}
    >
      {children}
    </pre>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden="true" className={cn("block animate-pulse rounded-control bg-sunken", className)} />;
}

/** A few skeleton rows for lists, announced as loading. */
export function ListSkeleton({ rows = 4, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-2 p-2">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-2.5 px-2.5 py-2">
          <Skeleton className="size-8 shrink-0" />
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-3 w-1/3" />
            <Skeleton className="h-3 w-3/4" />
          </div>
        </div>
      ))}
    </div>
  );
}

export interface StateProps {
  title: ReactNode;
  children?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ title, children, icon, action, className }: StateProps) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2 px-6 py-10 text-center", className)}>
      {icon && <span className="mb-1 flex size-10 items-center justify-center rounded-panel border border-line bg-surface text-subtle">{icon}</span>}
      <p className="m-0 font-display text-[16px] font-semibold">{title}</p>
      {children && <p className="m-0 max-w-[40ch] text-[13px] text-subtle">{children}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function ErrorState({ title = "Couldn't load this", message, onRetry, className }: { title?: ReactNode; message: ReactNode; onRetry?: () => void; className?: string }) {
  return (
    <div role="alert" className={cn("flex flex-col items-center justify-center gap-2 px-6 py-10 text-center", className)}>
      <span className="mb-1 flex size-10 items-center justify-center rounded-panel border border-line bg-surface text-danger">
        <Icon.Alert />
      </span>
      <p className="m-0 font-display text-[16px] font-semibold">{title}</p>
      <p className="m-0 max-w-[44ch] text-[13px] text-subtle">{message}</p>
      {onRetry && (
        <Button size="sm" className="mt-2" icon={<Icon.Retry size={14} />} onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

export interface PageHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** Leading element, e.g. a back button or avatar. */
  leading?: ReactNode;
  actions?: ReactNode;
  className?: string;
  /** Use h1 (default) or h2 when the page already has an h1. */
  level?: 1 | 2;
}

/**
 * The 56 px bar at the top of every page (exactly 56 px from the shell
 * breakpoint up, so it lines up with the list column's header beside it).
 * A root page (no `leading` back button) gets the large phone title that the
 * list screens use; detail pages keep the compact one.
 */
export function PageHeader({ title, subtitle, leading, actions, className, level = 1 }: PageHeaderProps) {
  const H = level === 1 ? "h1" : "h2";
  const root = !leading;
  return (
    <header
      className={cn(
        "flex min-h-14 shrink-0 items-center gap-3 border-b border-line bg-surface px-4 py-2 shell:h-14 shell:px-6",
        root && "max-shell:pt-3",
        className,
      )}
    >
      {leading}
      <div className="flex min-w-0 flex-1 flex-col">
        <H className={cn("m-0 truncate font-display text-[18px] font-semibold leading-tight", root && "max-shell:text-[26px] max-shell:leading-[1.15]")}>{title}</H>
        {subtitle && <div className="truncate text-[12px] leading-4 text-subtle">{subtitle}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}

/**
 * The header of a list column (Chats, Bots, Routines, Marketplace, Settings…):
 * 56 px on desktop to line up with the page header; on phones, where the
 * column is the whole screen, a large title without the rule.
 */
export function ColumnHeader({ title, action, className }: { title: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "flex min-h-14 shrink-0 items-center justify-between gap-2 border-b border-line px-4 shell:h-14",
        "max-shell:min-h-0 max-shell:border-b-0 max-shell:pb-2 max-shell:pt-3",
        className,
      )}
    >
      <h2 className="m-0 truncate font-display text-[18px] font-semibold max-shell:text-[26px] max-shell:leading-[1.15]">{title}</h2>
      {action}
    </div>
  );
}

/** Rows of a column's section nav (Marketplace, Settings, computer filters). */
export function sideNavItem(active: boolean): string {
  return cn(
    "flex min-h-10 items-center gap-2.5 rounded-control px-2.5 text-left text-[13px] text-ink hover:bg-sunken hover:no-underline touch-target",
    active && "bg-sunken font-medium",
  );
}

/** Two-column definition list used in detail cards. */
export function DefinitionList({ items, className }: { items: [ReactNode, ReactNode][]; className?: string }) {
  return (
    <dl className={cn("m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-[13px]", className)}>
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-subtle">{k}</dt>
          <dd className="m-0 min-w-0 truncate text-right">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
