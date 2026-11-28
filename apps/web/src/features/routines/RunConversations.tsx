import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { shortWhen } from "../../lib/format.ts";
import { Button, Icon, QueryState } from "../../ui/index.ts";
import { fetchRunPage, runListKey } from "../chat/inbox.ts";
import { useBotMap } from "../computers/hooks.ts";

/**
 * Every run conversation the server lets the viewer read (`?kind=run`), newest
 * first. The Inbox leaves runs out and a deleted routine's run history is gone,
 * so this is where the conversations of deleted routines (and webhook runs) stay
 * reachable. Collapsed until opened; the server decides what is listed.
 */
export function RunConversations() {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <section aria-label="Run conversations" className="border-t border-line">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 px-3 py-2.5 text-left text-[13px] font-medium text-subtle hover:text-ink touch-target"
      >
        {open ? <Icon.ChevronDown size={14} /> : <Icon.ChevronRight size={14} />}
        Run conversations
      </button>
      {open && (
        <div id={listId} className="pb-2">
          <p className="m-0 px-3 pb-2 text-[12px] text-subtle">
            Conversations from routine and webhook runs, including routines that were deleted. Each is kept for 30 days after its last message.
          </p>
          <RunConversationList />
        </div>
      )}
    </section>
  );
}

function RunConversationList() {
  const { byId: bots } = useBotMap();
  const client = useQueryClient();
  const query = useInfiniteQuery({
    // Read acknowledgments (this tab's and `inbox.read` from others) clear its unread counts, see `clearRows`.
    queryKey: runListKey,
    queryFn: ({ pageParam, signal }) => fetchRunPage(client, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor || undefined,
  });
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <QueryState
      query={query}
      // A page may come back short or empty with a cursor; only call it empty at the end.
      isEmpty={(d) => d.pages.every((p) => p.items.length === 0) && !d.pages.at(-1)?.cursor}
      empty={<p className="m-0 px-3 text-[13px] text-subtle">No run conversations.</p>}
    >
      {() => (
        <>
          <ul aria-label="Run conversations" className="m-0 flex list-none flex-col p-0">
            {rows.map((c) => (
              <li key={c.id} className="relative flex flex-col gap-0.5 px-3 py-1.5 hover:bg-sunken">
                <Link
                  to="/chats/$conversationId"
                  params={{ conversationId: c.id }}
                  className="truncate text-[13px] font-medium text-ink after:absolute after:inset-0 hover:no-underline"
                >
                  {c.title || "Untitled run"}
                </Link>
                <span className="flex gap-2 text-[12px] text-subtle">
                  <span className="truncate">{bots.get(c.botIds[0]!)?.name ?? "Deleted bot"}</span>
                  <span className="shrink-0">{shortWhen(c.lastMessageAt ?? c.createdAt)}</span>
                  {c.unread > 0 && <span className="shrink-0 font-medium text-accent">{c.unread} new</span>}
                </span>
              </li>
            ))}
          </ul>
          {query.hasNextPage && (
            <div className="flex justify-center px-3 pt-2">
              <Button size="sm" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                Load older
              </Button>
            </div>
          )}
        </>
      )}
    </QueryState>
  );
}
