/** Pieces shared by the tool call blocks: the title verb, the status badge and the collapsible block shell. */
import { useId, type ReactNode } from "react";
import { Button, Pill, Spinner } from "../../ui/index.ts";
import { useDetailOpen } from "./detailState.ts";
import type { ToolStatus } from "./tools.ts";

/**
 * The verb for a call's title. Only a call that ran says it was used: a denied one says it did not happen, and one
 * still waiting for approval says what it wants to do.
 */
export function verb(status: ToolStatus, words: { running: string; done: string; denied: string; waiting: string; error?: string }): string {
  if (status === "running") return words.running;
  if (status === "denied") return words.denied;
  if (status === "awaiting-approval") return words.waiting;
  if (status === "error") return words.error ?? words.done;
  return words.done;
}

export function StatusBadge({ status, exitCode }: { status: ToolStatus; exitCode?: number | null }) {
  if (status === "running")
    return (
      <Pill tone="busy">
        <Spinner size={11} />
        Running
      </Pill>
    );
  if (status === "error") return <Pill tone="danger" dot>Error</Pill>;
  if (status === "denied") return <Pill tone="idle" dot="hollow">Denied</Pill>;
  if (status === "awaiting-approval") return <Pill tone="accent">Needs approval</Pill>;
  if (exitCode === 0) return null;
  if (exitCode !== undefined && exitCode !== null)
    return (
      <Pill tone="danger" dot mono={false}>
        exit {exitCode}
      </Pill>
    );
  return <Pill tone="ready" dot>Done</Pill>;
}

/** Collapsible tool block shell shared by command / MCP / generic tools. */
export function ToolBlock({
  label,
  icon,
  title,
  status,
  meta,
  defaultOpen,
  children,
}: {
  label: string;
  icon: ReactNode;
  title: ReactNode;
  status: ReactNode;
  meta?: ReactNode;
  defaultOpen: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useDetailOpen(defaultOpen);
  const bodyId = useId();
  return (
    <section aria-label={label} className="overflow-hidden rounded-panel border border-line bg-surface">
      <div className="flex flex-wrap items-center gap-2.5 py-2 pl-3 pr-2">
        <span className="text-subtle">{icon}</span>
        <span className="min-w-0 flex-1 truncate text-[13px]">{title}</span>
        {status}
        {meta && <span className="font-mono text-[12px] text-subtle">{meta}</span>}
        {children && (
          <Button size="sm" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
            {open ? "Collapse" : "Expand"}
          </Button>
        )}
      </div>
      {children && open && (
        <div id={bodyId} className="border-t border-line">
          {children}
        </div>
      )}
    </section>
  );
}
