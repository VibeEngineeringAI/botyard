/**
 * Typed client, query keys, and helpers for structured memory and workspace
 * feature flags.
 */
import { useQuery } from "@tanstack/react-query";
import type {
  MemoryEntry,
  MemoryEntryInput,
  MemoryEntryPatch,
  MemoryListResponse,
  MemoryScope,
  WorkspaceFeatures,
} from "@botyard/core";
import { request, type Ok } from "./api.ts";

const enc = encodeURIComponent;

export interface MemoryListQuery {
  q?: string;
  tag?: string;
  pinned?: boolean;
  limit?: number;
}

function toQuery(q?: MemoryListQuery) {
  if (!q) return undefined;
  return {
    ...(q.q ? { q: q.q } : {}),
    ...(q.tag ? { tag: q.tag } : {}),
    ...(q.pinned ? { pinned: 1 } : {}),
    ...(q.limit !== undefined ? { limit: q.limit } : {}),
  };
}

export const memoryQk = {
  all: ["memory"] as const,
  lists: ["memory", "list"] as const,
  scope: (scope: MemoryScope, botId?: string, q = "", tag = "", pinned = false, limit?: number) =>
    ["memory", "list", scope, botId ?? "", q, tag, pinned, limit ?? null] as const,
  features: ["workspace", "features"] as const,
} as const;

function entryPath(scope: MemoryScope, id: string, botId?: string): string {
  return scope === "user"
    ? `/api/memory/user/${enc(id)}`
    : scope === "bot"
      ? `/api/memory/bots/${enc(botId ?? "")}/${enc(id)}`
      : `/api/memory/workspace/${enc(id)}`;
}

export const memoryApi = {
  features: (signal?: AbortSignal) => request<WorkspaceFeatures>("GET", "/api/features", { signal }),

  list: (scope: MemoryScope, opts: { botId?: string; query?: MemoryListQuery; signal?: AbortSignal } = {}) => {
    const path =
      scope === "user"
        ? "/api/memory/user"
        : scope === "bot"
          ? `/api/memory/bots/${enc(opts.botId ?? "")}`
          : "/api/memory/workspace";
    return request<MemoryListResponse>("GET", path, { query: toQuery(opts.query), signal: opts.signal });
  },

  get: (scope: MemoryScope, id: string, opts: { botId?: string; signal?: AbortSignal } = {}) =>
    request<MemoryEntry>("GET", entryPath(scope, id, opts.botId), { signal: opts.signal }),

  create: (scope: MemoryScope, input: MemoryEntryInput, botId?: string) => {
    const path =
      scope === "user"
        ? "/api/memory/user"
        : scope === "bot"
          ? `/api/memory/bots/${enc(botId ?? "")}`
          : "/api/memory/workspace";
    return request<MemoryEntry>("POST", path, { body: input });
  },

  update: (scope: MemoryScope, id: string, patch: MemoryEntryPatch, botId?: string) =>
    request<MemoryEntry>("PATCH", entryPath(scope, id, botId), { body: patch }),

  remove: (scope: MemoryScope, id: string, opts: { botId?: string; ifRevision?: number } = {}) =>
    request<Ok>("DELETE", entryPath(scope, id, opts.botId), {
      query: opts.ifRevision !== undefined ? { ifRevision: opts.ifRevision } : undefined,
    }),
} as const;

/** Reads server feature flags (`autoRewriteInstructions`, `memory`) for any signed-in user. */
export function useWorkspaceFeatures() {
  return useQuery({
    queryKey: memoryQk.features,
    queryFn: ({ signal }) => memoryApi.features(signal),
    staleTime: 60_000,
    retry: false,
  });
}

/**
 * Retained for compatibility; `memory.changed` live-event invalidation is now
 * handled globally in `applyEventToCache` (`apps/web/src/lib/events.ts`).
 */
export function useMemoryEvents(): void {}
