import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { errorMessage } from "../lib/api.ts";
import { ErrorState, ListSkeleton } from "./display.tsx";

/**
 * The loading / error / empty / data switch every list and page needs.
 *
 *   <QueryState query={botsQuery} isEmpty={(d) => d.items.length === 0} empty={<EmptyState title="No bots yet" />}>
 *     {(data) => <BotList bots={data.items} />}
 *   </QueryState>
 */
export function QueryState<T>({
  query,
  children,
  loading,
  empty,
  isEmpty,
  errorTitle,
}: {
  query: Pick<UseQueryResult<T>, "data" | "error" | "isPending" | "refetch">;
  children: (data: T) => ReactNode;
  loading?: ReactNode;
  empty?: ReactNode;
  isEmpty?: (data: T) => boolean;
  errorTitle?: ReactNode;
}) {
  if (query.isPending) return <>{loading ?? <ListSkeleton />}</>;
  if (query.error || query.data === undefined) {
    return <ErrorState title={errorTitle} message={errorMessage(query.error)} onRetry={() => void query.refetch()} />;
  }
  if (empty && isEmpty?.(query.data)) return <>{empty}</>;
  return <>{children(query.data)}</>;
}
