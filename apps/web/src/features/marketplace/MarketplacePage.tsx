import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { useMemo } from "react";
import { cn } from "../../lib/cn.ts";
import { Button, ColumnHeader, Icon, SectionLabel, sideNavItem } from "../../ui/index.ts";
import { useInstalls, useMarketplaceItems } from "./hooks.ts";
import { BOT_SOURCE, BUILTIN_SOURCE, CHAT_SOURCE, filterForTab, type BrowseTab } from "./logic.ts";
import { RefreshRegistriesButton } from "./RefreshRegistries.tsx";

/**
 * /marketplace: a 280px sections column (desktop only) beside the browse grid
 * or an item page. On phones the tabs in the browse header (which include
 * Installed and Updates) cover the same ground.
 */
export function MarketplacePage() {
  return (
    <div className="flex min-w-0 flex-1">
      <div className="hidden w-[280px] shrink-0 border-r border-line shell:flex">
        <SectionsColumn />
      </div>
      <div className="flex min-w-0 flex-1">
        <Outlet />
      </div>
    </div>
  );
}

function SectionsColumn() {
  const location = useRouterState({ select: (s) => s.location });
  const onBrowse = location.pathname.replace(/\/$/, "") === "/marketplace";
  const tab = (onBrowse ? (location.search as { tab?: BrowseTab }).tab : undefined) ?? "all";
  const all = useMarketplaceItems({});
  const installs = useInstalls();
  const items = all.data?.items ?? [];
  const installedCount = filterForTab(items, "installed", installs.byItem).length;
  const updatesCount = filterForTab(items, "updates", installs.byItem).length;
  const sources = useMemo(() => [...new Set(items.map((i) => i.source).filter((s) => s !== BUILTIN_SOURCE))].sort(), [items]);

  const row = sideNavItem(false);
  const current = "bg-sunken font-medium";
  return (
    <aside aria-label="Marketplace sections" className="flex min-w-0 flex-1 flex-col bg-surface">
      <ColumnHeader title="Marketplace" />
      <nav aria-label="Marketplace" className="flex flex-col gap-0.5 p-2">
        <Link to="/marketplace" search={{}} className={cn(row, onBrowse && tab !== "installed" && tab !== "updates" && current)} aria-current={onBrowse && tab !== "installed" && tab !== "updates" ? "page" : undefined}>
          Browse
        </Link>
        <Link to="/marketplace" search={{ tab: "installed" }} className={cn(row, onBrowse && tab === "installed" && current)} aria-current={onBrowse && tab === "installed" ? "page" : undefined}>
          <span className="flex-1">Installed</span>
          {all.data && !all.error ? <span className="font-mono text-subtle">{installedCount}</span> : <UnknownCount failed={!!all.error} />}
        </Link>
        <Link to="/marketplace" search={{ tab: "updates" }} className={cn(row, onBrowse && tab === "updates" && current)} aria-current={onBrowse && tab === "updates" ? "page" : undefined}>
          <span className="flex-1">Updates available</span>
          {/* Until both lists load, or after a refetch fails, the count is unknown or stale, not a confirmed number. */}
          {all.data && installs.data && !all.error && !installs.error ? (
            <span className={cn("font-mono", updatesCount ? "text-accent" : "text-subtle")}>{updatesCount}</span>
          ) : (
            <UnknownCount failed={!!(installs.error || all.error)} />
          )}
        </Link>
        <SectionLabel as="h3" className="px-2.5 pb-1 pt-4">
          Sources
        </SectionLabel>
        <div className={cn(row, "hover:bg-transparent")}>
          <span className="flex-1">Built-in catalog</span>
          <span className="text-[12px] text-subtle">default</span>
        </div>
        {sources.map((s) => (
          <div key={s} className={cn(row, "hover:bg-transparent")} title={s === BOT_SOURCE ? "Skills created by workspace bots" : s === CHAT_SOURCE ? "Tool servers bots added from a chat" : "Third-party registry"}>
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{s === BOT_SOURCE ? "Workspace bots" : s === CHAT_SOURCE ? "Added from chats" : s}</span>
            <span className="text-[12px] text-subtle">{s === BOT_SOURCE || s === CHAT_SOURCE ? "local" : "registry"}</span>
          </div>
        ))}
        <RefreshRegistriesButton
          render={(onClick, loading) => (
            <Button variant="ghost" size="sm" className="mt-1 justify-start px-2.5 text-accent hover:text-accent" icon={<Icon.Retry size={14} />} loading={loading} onClick={onClick}>
              Refresh registries
            </Button>
          )}
        />
      </nav>
    </aside>
  );
}

/** Stands in for a count that hasn't loaded (or couldn't), so it never reads as a real 0. */
function UnknownCount({ failed }: { failed: boolean }) {
  return (
    <span className="font-mono text-subtle">
      <span aria-hidden="true">–</span>
      <span className="sr-only">{failed ? "count unavailable" : "counting"}</span>
    </span>
  );
}
