import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn.ts";
import { Icon } from "../../ui/index.ts";

/**
 * Routines and Webhooks share one rail section: a 280px column whose top
 * switches between the two lists, and the selected item beside it. On phones
 * the list and the detail are separate screens (like Chats).
 */
export function AutomationLayout({ base, list }: { base: "/routines" | "/webhooks"; list: ReactNode }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const inDetail = pathname.startsWith(base + "/") && pathname.length > base.length + 1;
  return (
    <div className="flex min-w-0 flex-1">
      <div className={cn("w-full shrink-0 border-line shell:flex shell:w-[280px] shell:border-r", inDetail ? "hidden" : "flex")}>{list}</div>
      <div className={cn("min-w-0 flex-1", inDetail ? "flex" : "hidden shell:flex")}>
        <Outlet />
      </div>
    </div>
  );
}

export function AutomationColumn({ title, label, action, children }: { title: string; label: string; action: ReactNode; children: ReactNode }) {
  return (
    <aside aria-label={label} className="flex min-w-0 flex-1 flex-col bg-surface">
      <div className="flex min-h-14 items-center justify-between gap-2 border-b border-line px-4 max-shell:min-h-0 max-shell:border-b-0 max-shell:pb-2 max-shell:pt-3">
        <h2 className="m-0 font-display text-[18px] font-semibold max-shell:text-[26px] max-shell:leading-[1.15]">{title}</h2>
        {action}
      </div>
      <nav aria-label="Automation" className="flex gap-1 border-b border-line px-3">
        <TabLink to="/routines" icon={<Icon.Routines size={16} />}>
          Routines
        </TabLink>
        <TabLink to="/webhooks" icon={<Icon.Webhooks size={16} />}>
          Webhooks
        </TabLink>
      </nav>
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    </aside>
  );
}

function TabLink({ to, icon, children }: { to: "/routines" | "/webhooks"; icon: ReactNode; children: ReactNode }) {
  return (
    <Link
      to={to}
      className="-mb-px inline-flex h-10 items-center gap-1.5 border-b-2 border-transparent px-2.5 text-[13px] font-medium text-subtle hover:text-ink hover:no-underline touch-target"
      activeProps={{ className: "!border-accent !text-ink", "aria-current": "page" }}
    >
      {icon}
      {children}
    </Link>
  );
}

/** Shown beside the list on desktop when nothing is selected. */
export function PickOne({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <main className="flex flex-1 items-center justify-center bg-ground">
      <div className="flex flex-col items-center gap-2 px-6 text-center">
        <span className="mb-1 flex size-10 items-center justify-center rounded-panel border border-line bg-surface text-subtle">{icon}</span>
        <p className="m-0 font-display text-[16px] font-semibold">{title}</p>
        <p className="m-0 max-w-[44ch] text-[13px] text-subtle">{children}</p>
      </div>
    </main>
  );
}

/** Back link to the list, shown in detail headers on phones only. */
export function BackToList({ to, label }: { to: "/routines" | "/webhooks"; label: string }) {
  return (
    <Link to={to} aria-label={label} className="-ml-2 flex size-11 items-center justify-center rounded-control text-subtle hover:bg-sunken shell:hidden">
      <Icon.Back size={18} />
    </Link>
  );
}
