import { Link } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import type { MarketplaceItemSummary, PublicInstall } from "@botyard/core";
import { cn } from "../../lib/cn.ts";
import { EmptyState, ErrorState, Icon, IconButton, Input, Skeleton } from "../../ui/index.ts";
import { errorMessage } from "../../lib/api.ts";
import { useDebounced, useInstalls, useMarketplaceItems } from "./hooks.ts";
import { BROWSE_TABS, categoriesOf, categoryLabel, filterForTab, hasUpdate, tabType, type BrowseSearch, type BrowseTab } from "./logic.ts";
import { InstalledLine, ItemIcon, SourceMarker, TypeBadge } from "./parts.tsx";
import { RefreshRegistriesButton } from "./RefreshRegistries.tsx";

const titles: Record<BrowseTab, string> = {
  all: "Browse",
  skill: "Browse",
  mcp: "Browse",
  bundle: "Browse",
  installed: "Installed",
  updates: "Updates available",
};

/**
 * The browse grid. Filters live in the URL (`?tab&q&category`); the route
 * passes them in and gets changes back through `onSearch`.
 */
export function BrowsePage({ search, onSearch }: { search: BrowseSearch; onSearch: (next: BrowseSearch) => void }) {
  const tab = search.tab ?? "all";
  const type = tabType(tab);
  const [text, setText] = useState(search.q ?? "");
  const debounced = useDebounced(text.trim(), 250);

  // Push the debounced text into the URL (which drives the query).
  useEffect(() => {
    if ((search.q ?? "") !== debounced) onSearch({ ...search, q: debounced || undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the typed text should trigger this
  }, [debounced]);
  // Back/forward or a sidebar link can change ?q under us.
  useEffect(() => {
    if ((search.q ?? "") !== debounced) setText(search.q ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only external URL changes
  }, [search.q]);

  const items = useMarketplaceItems({ type, q: search.q, category: search.category });
  // Chips come from the current type tab without the category filter, so picking one doesn't hide the others.
  const forChips = useMarketplaceItems({ type });
  const installs = useInstalls();
  const categories = categoriesOf(forChips.data?.items ?? []);
  if (search.category && !categories.includes(search.category)) categories.push(search.category);

  const setTab = (k: BrowseTab) => onSearch({ ...search, tab: k === "all" ? undefined : k, category: undefined });
  const shown = items.data ? filterForTab(items.data.items, tab, installs.byItem) : [];
  const filtered = !!(search.q || search.category);
  // Installed items whose catalog entry is gone still reach bots, so the Installed tab keeps listing them.
  const listed = new Set((items.data?.items ?? []).map((i) => i.id));
  const delisted = tab === "installed" && !filtered && items.data && !items.isPlaceholderData && installs.data ? [...installs.byItem.values()].filter((i) => !listed.has(i.itemId)) : [];
  const onUpdates = tab === "updates";
  // Updates is filtered by the installs list, and Installed lists delisted installs from it, so both need it loaded.
  const needsInstalls = onUpdates || tab === "installed";
  // react-query keeps the last good `data` when a refetch fails and sets `error`, so cached results can be on screen
  // after a failure. Never present those as confirmed. `listError` makes the list itself unconfirmed (the catalog,
  // or on Updates the installs it is filtered by); `staleError` covers anything shown, including the badges.
  const listError = items.error ?? (needsInstalls ? installs.error : null);
  const staleError = items.error ?? installs.error;
  // A second tap while a retry is in flight joins it instead of aborting and re-sending it.
  const retryFailed = () => {
    if (items.error) void items.refetch({ cancelRefetch: false });
    if (installs.error) void installs.refetch({ cancelRefetch: false });
  };
  const errorTitle = onUpdates ? "Couldn't check for updates" : undefined;

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-ground">
      <header className="flex shrink-0 flex-col gap-3 border-b border-line bg-surface px-4 pb-3.5 pt-3 shell:px-6">
        <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="m-0 font-display text-[18px] font-semibold max-shell:text-[26px] max-shell:leading-[1.15]">{titles[tab]}</h1>
          <div className="ml-auto shell:hidden">
            <RefreshRegistriesButton
              render={(onClick, loading) => (
                <IconButton label="Refresh registries" variant="secondary" className="max-shell:size-11" onClick={onClick} disabled={loading}>
                  <Icon.Retry size={16} />
                </IconButton>
              )}
            />
          </div>
          <div role="tablist" aria-label="Item type" className="-mx-1 flex w-full gap-1 overflow-x-auto px-1 wide:w-auto">
            {BROWSE_TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={tab === t.key}
                onClick={() => setTab(t.key)}
                className={cn(
                  "h-9 shrink-0 whitespace-nowrap rounded-control px-3 text-[13px] font-medium touch-target",
                  tab === t.key ? "bg-sunken text-ink" : "text-subtle hover:text-ink",
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className="w-full wide:ml-auto wide:w-[320px]">
            <label htmlFor="marketplace-search" className="sr-only">
              Search marketplace
            </label>
            <Input
              id="marketplace-search"
              type="search"
              placeholder="Search skills and MCP servers"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </div>
        </div>
        {categories.length > 0 && (
          <div role="group" aria-label="Categories" className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-0.5 shell:flex-wrap">
            <Chip pressed={!search.category} onClick={() => onSearch({ ...search, category: undefined })}>
              Everything
            </Chip>
            {categories.map((c) => (
              <Chip key={c} pressed={search.category === c} onClick={() => onSearch({ ...search, category: search.category === c ? undefined : c })}>
                {categoryLabel(c)}
              </Chip>
            ))}
          </div>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto" aria-busy={items.isFetching || (needsInstalls && installs.isFetching) || undefined}>
        {items.isPending ? (
          <GridSkeleton />
        ) : items.error && !items.data ? (
          <ErrorState title={errorTitle} message={errorMessage(items.error)} onRetry={retryFailed} />
        ) : needsInstalls && installs.isPending ? (
          <GridSkeleton />
        ) : listError && shown.length === 0 ? (
          // An empty state drawn from unconfirmed data ("Everything is up to date", "Nothing installed yet") would be a guess.
          <ErrorState title={errorTitle ?? "Couldn't refresh this list"} message={errorMessage(listError)} onRetry={retryFailed} />
        ) : items.isPlaceholderData && (onUpdates || shown.length === 0) ? (
          // The previous filter's results are standing in. On Updates they'd be a partial list; empty they'd be a wrong empty state.
          <GridSkeleton />
        ) : shown.length === 0 && delisted.length === 0 ? (
          <EmptyResult tab={tab} filtered={filtered} onClear={() => { setText(""); onSearch({ tab: search.tab }); }} />
        ) : (
          <>
            {staleError && (
              <StaleNotice
                title={onUpdates ? "Couldn't refresh the update check." : "Couldn't refresh the marketplace."}
                message={errorMessage(staleError)}
                onRetry={retryFailed}
              />
            )}
            {shown.length > 0 && (
              <ul aria-label="Marketplace items" className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(280px,100%),1fr))] content-start gap-4 p-4 shell:p-6">
                {shown.map((item) => (
                  <li key={item.id} className="flex">
                    <ItemCard item={item} install={installs.byItem.get(item.id)} />
                  </li>
                ))}
              </ul>
            )}
            {delisted.length > 0 && (
              <section aria-label="No longer in the catalog" className="flex flex-col gap-2 px-4 pb-6 shell:px-6">
                <h2 className="m-0 text-[13px] font-semibold">No longer in the catalog</h2>
                <p className="m-0 text-[13px] text-subtle">Still installed: bots keep using these until they are uninstalled.</p>
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {delisted.map((install) => (
                    <li key={install.itemId}>
                      <Link to="/marketplace/$itemId" params={{ itemId: install.itemId }} className="font-mono text-[13px] text-accent hover:underline">
                        {install.itemId}
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </main>
  );
}

function StaleNotice({ title, message, onRetry }: { title: string; message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="mx-4 mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-panel border border-line bg-surface px-3 py-2 text-[13px] shell:mx-6">
      <Icon.Alert size={16} className="shrink-0 text-danger" />
      <span className="min-w-0 flex-1">
        <span className="font-medium">{title}</span> <span className="text-subtle">These results may be out of date. {message}</span>
      </span>
      <button type="button" className="font-medium text-accent hover:underline touch-target" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

function Chip({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "h-8 shrink-0 whitespace-nowrap rounded-full border px-3 text-[13px] touch-target",
        pressed ? "border-ink bg-ink text-surface" : "border-line bg-surface text-ink hover:bg-sunken",
      )}
    >
      {children}
    </button>
  );
}

export function ItemCard({ item, install }: { item: MarketplaceItemSummary; install: PublicInstall | undefined }) {
  const update = hasUpdate(item.version, install);
  return (
    <article className="relative flex min-w-0 flex-1 flex-col gap-3 rounded-panel border border-line bg-surface p-4 focus-within:outline-2 focus-within:outline-accent has-[a:hover]:border-subtle/50">
      <div className="flex items-start gap-3">
        <ItemIcon icon={item.icon} />
        <div className="flex min-w-0 flex-1 flex-col">
          {/* The name link stretches over the whole card; the install button sits above it. */}
          <Link
            to="/marketplace/$itemId"
            params={{ itemId: item.id }}
            className="truncate font-semibold text-ink outline-none after:absolute after:inset-0 after:rounded-panel after:content-['']"
          >
            {item.name}
          </Link>
          <span className="truncate text-[12px] text-subtle">{item.publisher}</span>
        </div>
        <TypeBadge type={item.type} />
      </div>
      <p className="m-0 line-clamp-2 text-[13px] text-subtle">{item.description}</p>
      <div className="mt-auto flex min-h-[30px] flex-wrap items-center gap-2">
        {item.installedOn ? (
          <InstalledLine installedOn={item.installedOn} />
        ) : (
          <Link
            to="/marketplace/$itemId"
            params={{ itemId: item.id }}
            search={{ install: true }}
            className="relative z-10 inline-flex h-[30px] items-center rounded-control border border-line bg-surface px-2.5 text-[13px] font-medium text-ink hover:bg-sunken touch-target"
            aria-label={`Install ${item.name}`}
          >
            {item.type === "bundle" ? "Install bundle" : "Install"}
          </Link>
        )}
        {update && (
          <span className="inline-flex h-5 items-center rounded-full border border-accent px-[7px] text-[11.5px] font-medium text-accent">Update available</span>
        )}
        <SourceMarker source={item.source} className="relative z-10 ml-auto" />
      </div>
    </article>
  );
}

function EmptyResult({ tab, filtered, onClear }: { tab: BrowseTab; filtered: boolean; onClear: () => void }) {
  if (filtered) {
    return (
      <EmptyState
        icon={<Icon.Search />}
        title="No items match"
        action={
          <button type="button" className="text-[13px] font-medium text-accent hover:underline" onClick={onClear}>
            Clear search and filters
          </button>
        }
      >
        Try another word, or a different category.
      </EmptyState>
    );
  }
  if (tab === "installed") {
    return (
      <EmptyState icon={<Icon.Marketplace />} title="Nothing installed yet">
        Install a skill or MCP server from Browse and it shows up here.
      </EmptyState>
    );
  }
  if (tab === "updates") {
    return (
      <EmptyState icon={<Icon.Check />} title="Everything is up to date">
        Installed items match the versions in the catalog.
      </EmptyState>
    );
  }
  return (
    <EmptyState icon={<Icon.Marketplace />} title="No items match">
      The catalog has nothing of this kind yet.
    </EmptyState>
  );
}

function GridSkeleton() {
  return (
    <div role="status" aria-label="Loading items" className="grid grid-cols-[repeat(auto-fill,minmax(min(280px,100%),1fr))] gap-4 p-4 shell:p-6">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="flex flex-col gap-3 rounded-panel border border-line bg-surface p-4">
          <div className="flex gap-3">
            <Skeleton className="size-10 rounded-panel" />
            <div className="flex flex-1 flex-col gap-1.5">
              <Skeleton className="h-3.5 w-1/2" />
              <Skeleton className="h-3 w-1/3" />
            </div>
          </div>
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-2/3" />
          <Skeleton className="h-[30px] w-20" />
        </div>
      ))}
    </div>
  );
}
