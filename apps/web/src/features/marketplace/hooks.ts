import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { InstallInput, MarketplaceItemType, PublicInstall } from "@botyard/core";
import { api, request } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import type { InstallGrants } from "./logic.ts";

export function useMarketplaceItems(filters: { type?: MarketplaceItemType; q?: string; category?: string }) {
  // Only defined keys go into the query key, so {} and {type: undefined} share a cache entry.
  const clean = Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== undefined && v !== "")) as typeof filters;
  return useQuery({ queryKey: qk.marketplace.items(clean), queryFn: () => api.marketplace.items(clean), placeholderData: (prev) => prev });
}

export function useMarketplaceItem(id: string) {
  return useQuery({ queryKey: qk.marketplace.item(id), queryFn: () => api.marketplace.item(id) });
}

/** Details of several items (bundle members), in the given order. */
export function useMarketplaceItemsById(ids: string[]) {
  return useQueries({
    queries: ids.map((id) => ({ queryKey: qk.marketplace.item(id), queryFn: () => api.marketplace.item(id) })),
  });
}

export function useInstalls() {
  const query = useQuery({ queryKey: qk.marketplace.installs, queryFn: api.marketplace.installs });
  const byItem = useMemo(() => new Map<string, PublicInstall>((query.data?.items ?? []).map((i) => [i.itemId, i])), [query.data]);
  return { ...query, byItem };
}

export const grantsKey = (itemId: string) => [...qk.marketplace.all, "grants", itemId] as const;

export const fetchInstallGrants = (itemId: string) => request<InstallGrants>("GET", `/api/installs/${encodeURIComponent(itemId)}/grants`);

/**
 * What puts an installed item on bots and what uninstalling it would do, as the
 * server computes it. A 404 means the item is not installed.
 */
export function useInstallGrants(itemId: string, enabled = true) {
  return useQuery({ queryKey: grantsKey(itemId), queryFn: () => fetchInstallGrants(itemId), enabled });
}

export function useBotList() {
  return useQuery({ queryKey: qk.bots.list, queryFn: api.bots.list });
}

/**
 * Everything an install change can affect: the browse grid, item pages,
 * the installs list and each bot's "Skills & MCP" panel. The live
 * `install.changed` event invalidates the same keys for other tabs/devices.
 */
function useInvalidateInstalls() {
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: qk.marketplace.all }),
      client.invalidateQueries({ queryKey: qk.bots.capabilitiesAll }),
    ]);
}

export function useInstallMutation(itemId: string) {
  const invalidate = useInvalidateInstalls();
  return useMutation({
    mutationFn: (input: InstallInput) => api.marketplace.install(itemId, input),
    onSettled: invalidate,
  });
}

export function useUninstallMutation(itemId: string) {
  const invalidate = useInvalidateInstalls();
  return useMutation({ mutationFn: () => api.marketplace.uninstall(itemId), onSettled: invalidate });
}

export function useRefreshRegistries() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: api.marketplace.refresh,
    onSuccess: () => client.invalidateQueries({ queryKey: qk.marketplace.all }),
  });
}

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Live `matchMedia` result, e.g. "(min-width: 900px)" for the shell breakpoint. */
export function useMediaQuery(query: string): boolean {
  const get = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const m = window.matchMedia(query);
    const on = () => setMatches(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return matches;
}
