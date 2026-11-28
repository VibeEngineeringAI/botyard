import type { UseQueryResult } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { ApiError, errorMessage } from "../../lib/api.ts";
import { Button, ErrorState, Icon, ListSkeleton, PageHeader } from "../../ui/index.ts";
import { BackToList } from "./AutomationColumn.tsx";

/**
 * The item is gone or this person may no longer see it: retrying will not bring it back.
 * Everything else (no connection, 5xx, 408, 429) is treated as a passing outage.
 */
export function isTerminalDetailError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404 || err.status === 410);
}

/**
 * The loading / error / editor switch for a routine or webhook detail page.
 *
 * Once the item has loaded, a failed background refresh keeps the editor
 * mounted (and with it any unsaved draft) and shows a notice below it; the
 * editor takes the item again when a refresh succeeds. Only a deletion or a
 * loss of access replaces the editor with the error state, and it stays
 * replaced until a read succeeds again (a later outage does not bring back the
 * cached copy of an item that is gone).
 */
export function DetailQueryState<T>({
  query,
  title,
  back,
  noun,
  children,
}: {
  query: Pick<UseQueryResult<T>, "data" | "dataUpdatedAt" | "error" | "isPending" | "isFetching" | "refetch">;
  title: string;
  back: { to: "/routines" | "/webhooks"; label: string };
  /** "routine", "endpoint": used in the refresh notice. */
  noun: string;
  children: (data: T) => ReactNode;
}) {
  const { data, error } = query;
  // The cached copy at the moment the server said the item is gone. TanStack keeps it after failed reads.
  const [goneCopy, setGoneCopy] = useState<{ data: T | undefined; at: number }>();
  if (error && isTerminalDetailError(error) && (goneCopy?.data !== data || goneCopy?.at !== query.dataUpdatedAt)) {
    setGoneCopy({ data, at: query.dataUpdatedAt });
  }
  const gone = !!goneCopy && goneCopy.data === data && goneCopy.at === query.dataUpdatedAt;
  if (data === undefined || gone || (error && isTerminalDetailError(error))) {
    return (
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader title={title} leading={<BackToList to={back.to} label={back.label} />} />
        {query.isPending ? <ListSkeleton rows={3} /> : <ErrorState message={errorMessage(error)} onRetry={() => void query.refetch()} />}
      </main>
    );
  }
  // The same element tree with or without the notice, so the editor is never remounted by it. The notice
  // sits under the editor so the page header stays level with the list column's header.
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {children(data)}
      <div className={error ? "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line bg-sunken px-4 py-2 text-[13px] shell:px-6" : "contents"}>
        <span role="status" className={error ? "min-w-0 flex-1" : "sr-only"}>
          {error && (
            <>
              Couldn't refresh this {noun}. Your unsaved changes are kept. <span className="text-subtle">{errorMessage(error)}</span>
            </>
          )}
        </span>
        {error && (
          <Button size="sm" icon={<Icon.Retry size={14} />} loading={query.isFetching} onClick={() => void query.refetch()}>
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}
