import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { ModelProfile } from "@botyard/core";
import { api } from "../../lib/api.ts";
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
