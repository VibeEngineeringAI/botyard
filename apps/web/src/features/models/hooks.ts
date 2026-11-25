import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { ModelProfile } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { subscribeEvents } from "../../lib/events.ts";
import { qk } from "../../lib/queryKeys.ts";

export function useProfiles() {
  return useQuery({ queryKey: qk.models.profiles, queryFn: api.models.profiles });
}

export function useProfileMap(): ReadonlyMap<string, ModelProfile> {
  const profiles = useProfiles();
  return useMemo(() => new Map((profiles.data?.items ?? []).map((p) => [p.id, p])), [profiles.data]);
}

export function usePolicies() {
  return useQuery({ queryKey: qk.models.policies, queryFn: api.models.policies });
}

export function usePolicy(id: string) {
  return useQuery({ queryKey: qk.models.policy(id), queryFn: () => api.models.policy(id) });
}

/**
 * The admin-only live events (`models.changed`, `routing.decision`) refresh
 * these screens. The shared cache mapping in lib/events.ts does not know them,
 * so the admin screens subscribe while they are mounted.
 */
export function useModelsLiveEvents() {
  const client = useQueryClient();
  useEffect(
    () =>
      subscribeEvents((e) => {
        if (e.type === "models.changed") void client.invalidateQueries({ queryKey: qk.models.all });
        else if (e.type === "routing.decision") void client.invalidateQueries({ queryKey: qk.routing.all });
      }),
    [client],
  );
}
