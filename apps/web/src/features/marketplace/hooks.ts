import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { MarketplaceItemType, PublicInstall } from "@botyard/core";
import { api, ApiError, request } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import type { InstallGrants, InstallRequest, ItemDetail, MemberState } from "./logic.ts";

// The server adds `installed` to item details (see logic.ts); the shared client types it as the core detail.
const fetchItem = (id: string) => api.marketplace.item(id) as Promise<ItemDetail>;

export function useMarketplaceItems(filters: { type?: MarketplaceItemType; q?: string; category?: string }) {
  // Only defined keys go into the query key, so {} and {type: undefined} share a cache entry.
  const clean = Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== undefined && v !== "")) as typeof filters;
  return useQuery({ queryKey: qk.marketplace.items(clean), queryFn: () => api.marketplace.items(clean), placeholderData: (prev) => prev });
}

export function useMarketplaceItem(id: string) {
  return useQuery({ queryKey: qk.marketplace.item(id), queryFn: () => fetchItem(id) });
}

const isNotFound = (error: unknown) => error instanceof ApiError && error.status === 404;

/** Details of several items (bundle members), in the given order. */
export function useMarketplaceItemsById(ids: string[]) {
  return useQueries({
    queries: ids.map((id) => ({
      queryKey: qk.marketplace.item(id),
      queryFn: () => fetchItem(id),
      // A member the catalog no longer has is an answer, not a hiccup.
      retry: (failures: number, error: unknown) => !isNotFound(error) && failures < 3,
    })),
  });
}

/**
 * A bundle's member details for its install form. Ready only once every member is loaded or known to be gone
 * from the catalog; any other failure is an error the person can retry.
 */
export function useBundleMembers(ids: string[]): MemberState {
  const queries = useMarketplaceItemsById(ids);
  const failed = queries.filter((q) => q.error && !isNotFound(q.error));
  if (failed.length) return { status: "error", error: failed[0]!.error, retry: () => failed.forEach((q) => void q.refetch()) };
  if (queries.some((q) => q.isPending)) return { status: "pending" };
  const byId = new Map<string, ItemDetail>();
  const missing: string[] = [];
  ids.forEach((id, index) => {
    const query = queries[index]!;
    // A refetch that 404s keeps the earlier data; the 404 is the current answer.
    if (query.data && !isNotFound(query.error)) byId.set(id, query.data);
    else missing.push(id);
  });
  return { status: "ready", byId, missing };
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
    mutationFn: (input: InstallRequest) => api.marketplace.install(itemId, input),
    onSettled: invalidate,
  });
}

/**
 * Discardable: an uninstall confirmed offline can be taken back until it is sent (see lib/discardable.ts), including
 * while `prepare` runs. `prepare` runs just before the request is sent and its result is passed to `onSuccess`. `onSuccess` and `onError`
 * run even after the component that started the uninstall has gone.
 */
export function useUninstallMutation<V, C>(
  itemId: string,
  { prepare, onSuccess, onError }: { prepare: (vars: V) => Promise<C>; onSuccess: (prepared: C, vars: V) => void; onError: (error: Error, vars: V) => void },
) {
  const invalidate = useInvalidateInstalls();
  return useDiscardableMutation({
    prepare,
    mutationFn: async (_vars: V, prepared: C) => {
      await api.marketplace.uninstall(itemId);
      return prepared;
    },
    onSuccess: (prepared, vars) => {
      void invalidate();
      onSuccess(prepared, vars);
    },
    onError: (error, vars) => {
      void invalidate();
      onError(error, vars);
    },
  });
}

/**
 * Removes an item a bot registered from a chat (`DELETE /api/marketplace/items/:id`). Discardable like an uninstall:
 * one confirmed offline can be taken back until it is sent. `onSuccess` and `onError` run even after the component
 * that started it has gone.
 */
export function useRemoveCustomItem<V>(itemId: string, { onSuccess, onError }: { onSuccess: (vars: V) => void; onError: (error: Error, vars: V) => void }) {
  const invalidate = useInvalidateInstalls();
  return useDiscardableMutation({
    mutationFn: async (_vars: V) => {
      await request<{ ok: true }>("DELETE", `/api/marketplace/items/${encodeURIComponent(itemId)}`);
    },
    onSuccess: (_data, vars) => {
      void invalidate();
      onSuccess(vars);
    },
    onError: (error, vars) => {
      void invalidate();
      onError(error, vars);
    },
  });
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
