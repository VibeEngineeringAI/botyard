import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";

/** Pending tool approvals and human takeovers visible to the signed-in user. */
export function usePendingApprovals() {
  return useQuery({
    queryKey: qk.approvals.list,
    queryFn: api.approvals.list,
  });
}
