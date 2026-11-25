import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { useMemo } from "react";
import { cn } from "../../lib/cn.ts";
import { Button, Icon, SectionLabel } from "../../ui/index.ts";
import { useInstalls, useMarketplaceItems } from "./hooks.ts";
import { BUILTIN_SOURCE, filterForTab, type BrowseTab } from "./logic.ts";
import { RefreshRegistriesButton } from "./RefreshRegistries.tsx";

/**
 * /marketplace: a 280px sections column (desktop only) beside the browse grid
 * or an item page. On phones the tabs in the browse header cover the same ground.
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

  const row = "flex min-h-10 items-center gap-2.5 rounded-control px-2.5 text-[13px] text-ink hover:bg-sunken touch-target";
  const current = "bg-sunken font-medium";
  return (
    <aside aria-label="Marketplace sections" className="flex min-w-0 flex-1 flex-col bg-surface">
      <div className="flex min-h-14 items-center border-b border-line px-4">
        <h2 className="m-0 font-display text-[18px] font-semibold">Marketplace</h2>
      </div>
      <nav aria-label="Marketplace" className="flex flex-col gap-0.5 p-2">
        <Link to="/marketplace" search={{}} className={cn(row, onBrowse && tab !== "installed" && tab !== "updates" && current)} aria-current={onBrowse && tab !== "installed" && tab !== "updates" ? "page" : undefined}>
          Browse
        </Link>
        <Link to="/marketplace" search={{ tab: "installed" }} className={cn(row, onBrowse && tab === "installed" && current)} aria-current={onBrowse && tab === "installed" ? "page" : undefined}>
          <span className="flex-1">Installed</span>
          <span className="font-mono text-subtle">{installedCount}</span>
        </Link>
        <Link to="/marketplace" search={{ tab: "updates" }} className={cn(row, onBrowse && tab === "updates" && current)} aria-current={onBrowse && tab === "updates" ? "page" : undefined}>
          <span className="flex-1">Updates available</span>
          <span className={cn("font-mono", updatesCount ? "text-accent" : "text-subtle")}>{updatesCount}</span>
        </Link>
        <SectionLabel as="h3" className="px-2.5 pb-1 pt-4">
          Sources
        </SectionLabel>
        <div className={cn(row, "hover:bg-transparent")}>
          <span className="flex-1">Built-in catalog</span>
          <span className="text-[12px] text-subtle">default</span>
        </div>
        {sources.map((s) => (
          <div key={s} className={cn(row, "hover:bg-transparent")} title="Third-party registry">
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{s}</span>
            <span className="text-[12px] text-subtle">registry</span>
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
