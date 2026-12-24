/**
 * Compaction in the thread. A checkpoint is a summary that stands in for older
 * messages when the bot's context is built; every message stays stored and
 * visible. The newest checkpoint gets a thin marker after the last message it
 * covers, with a viewer for its summary and the chain before it.
 *
 * Opening a thread reads only the newest checkpoint; the chain before it is
 * read when the viewer opens, so a long chat doesn't fetch every summary up front.
 */
import { queryOptions, useMutation, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useState } from "react";
import type { Checkpoint, Conversation, MemberCheckpoint, Message } from "@botyard/core";

/** What the server sends: admins get the full checkpoint, members `MemberCheckpoint` (no model, no token counts). */
export type ViewCheckpoint = Checkpoint | MemberCheckpoint;
import { api, ApiError, errorMessage, request, type List } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Drawer, Icon, useToast } from "../../ui/index.ts";
import { LocalTime } from "../../lib/LocalTime.tsx";

// Both live under `qk.conversations.checkpoints(id)`, so invalidating it (a new checkpoint) refreshes both.
const latestKey = (id: string) => [...qk.conversations.checkpoints(id), "latest"] as const;
// Keyed by the newest checkpoint, so a newer one never reuses a cached chain that lacks it.
const historyKey = (id: string, newestId: string) => [...qk.conversations.checkpoints(id), "history", newestId] as const;

/** A server without compaction (404) simply has none. */
async function orNone<T>(read: Promise<T>, none: T): Promise<T> {
  try {
    return await read;
  } catch (err) {
    if (err instanceof ApiError && err.isNotFound) return none;
    throw err;
  }
}

/** The newest checkpoint, or null when there is none: all a thread needs to place its marker. */
export const latestCheckpointOptions = (conversationId: string) =>
  queryOptions({
    queryKey: latestKey(conversationId),
    queryFn: async ({ signal }): Promise<ViewCheckpoint | null> => {
      // `limit` is honoured by this server's compaction module; an older server sends the whole chain, newest first.
      const read = request<List<ViewCheckpoint>>("GET", `/api/conversations/${encodeURIComponent(conversationId)}/checkpoints`, { query: { limit: 1 }, signal });
      return (await orNone(read, { items: [] })).items[0] ?? null;
    },
    retry: false,
  });

/** The newest checkpoint, asked for only when the conversation records one (`latestCheckpointId`). */
export function useLatestCheckpoint(conversationId: string, enabled = true) {
  return useQuery({ ...latestCheckpointOptions(conversationId), enabled });
}

/**
 * The whole chain, newest first, read while `enabled` (the viewer is open). The
 * newest checkpoint is known to exist, so a 404 here is a failure, not "none".
 */
export function useCheckpointHistory(conversationId: string, newestId: string, enabled: boolean) {
  return useQuery({
    queryKey: historyKey(conversationId, newestId),
    queryFn: async (): Promise<ViewCheckpoint[]> => (await api.conversations.checkpoints(conversationId)).items,
    enabled,
    retry: false,
  });
}

/** "Summarise older messages now". A 409 means there is nothing old enough yet. */
export function useCompactNow(conversationId: string) {
  const client = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: () => api.conversations.compact(conversationId),
    onSuccess: (cp) => {
      // Show the new marker right away; the refetch below brings the chain behind it.
      client.setQueryData(latestKey(conversationId), cp);
      client.setQueryData<Conversation>(qk.conversations.detail(conversationId), (c) => c && { ...c, latestCheckpointId: cp.id });
      toast.success(`Summarised ${cp.messagesCovered} earlier ${cp.messagesCovered === 1 ? "message" : "messages"} for the bot. Nothing was removed.`);
      void client.invalidateQueries({ queryKey: qk.conversations.checkpoints(conversationId) });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) toast.show("Nothing to summarise yet. Older messages are summarised once the chat gets long.");
      else toast.error(errorMessage(err));
    },
  });
}

/** Pins or unpins a stored message, updating the cached history in place. */
export function usePinMessage(conversationId: string) {
  const client = useQueryClient();
  const toast = useToast();
  const key = qk.conversations.messages(conversationId);
  return useMutation({
    mutationFn: ({ messageId, pinned }: { messageId: string; pinned: boolean }) => api.conversations.pin(conversationId, messageId, pinned),
    onSuccess: (saved, { messageId, pinned }) => {
      client.setQueryData<InfiniteData<List<Message>>>(key, (old) =>
        old
          ? { ...old, pages: old.pages.map((pg) => ({ ...pg, items: pg.items.map((m) => (m.id === messageId ? { ...m, ...saved, pinned } : m)) })) }
          : old,
      );
      toast.success(pinned ? "Pinned. The bot always keeps this message in its memory." : "Unpinned.");
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
}

/**
 * Where the marker goes: after `coversThrough` when that message is loaded,
 * otherwise at the top (every loaded message is newer than the covered ones).
 */
export function markerPlacement(checkpoint: ViewCheckpoint | undefined, messageIds: readonly string[]): { afterId?: string; atTop: boolean } | null {
  if (!checkpoint) return null;
  if (messageIds.includes(checkpoint.coversThrough)) return { afterId: checkpoint.coversThrough, atTop: false };
  return { atTop: true };
}

const line = <span className="h-px flex-1 bg-line" />;

export function CheckpointMarker({ conversationId, checkpoint }: { conversationId: string; checkpoint: ViewCheckpoint }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div role="note" aria-label="Summary checkpoint" className="flex items-center gap-2.5 text-[12.5px] text-subtle">
        {line}
        <Icon.Summary size={14} className="shrink-0" />
        <span className="text-center">Earlier messages are summarised for the bot. Nothing was removed.</span>
        <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
          View summary
        </Button>
        {line}
      </div>
      <Drawer open={open} onClose={() => setOpen(false)} title="What the bot remembers">
        <SummaryViewer conversationId={conversationId} newest={checkpoint} />
      </Drawer>
    </>
  );
}

/**
 * The newest checkpoint could not be read, but the conversation says one exists:
 * say so rather than look like a chat that was never summarised.
 */
export function UnavailableCheckpointMarker({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
  return (
    <div role="note" aria-label="Summary checkpoint" className="flex items-center gap-2.5 text-[12.5px] text-subtle">
      {line}
      <Icon.Summary size={14} className="shrink-0" />
      <span className="text-center">Earlier messages are summarised for the bot, but the summary couldn't be loaded. Nothing was removed.</span>
      <Button size="sm" variant="ghost" onClick={onRetry} disabled={retrying}>
        Try again
      </Button>
      {line}
    </div>
  );
}

const reasonText: Record<Checkpoint["reason"], string> = {
  threshold: "The chat grew long",
  overflow: "The chat no longer fit",
  manual: "Asked for in this chat",
  review: "A review found the older part could be summarised",
};

export function SummaryViewer({ conversationId, newest: latest }: { conversationId: string; newest: ViewCheckpoint }) {
  // Only a checkpoint that replaced an earlier one has a chain to read.
  const history = useCheckpointHistory(conversationId, latest.id, !!latest.previousId);
  // A chain read after the marker may already start with a newer checkpoint; one without the marker's is unusable.
  const chain = history.data?.some((cp) => cp.id === latest.id) ? history.data : [latest];
  const newest = chain[0]!;
  const unavailable = history.isError || (history.isSuccess && !history.isFetching && chain.length === 1);
  return (
    <div className="flex flex-col gap-5 p-4">
      <p className="m-0 text-[13px] text-subtle">
        The bot reads this summary in place of the {newest.messagesCovered} earliest {newest.messagesCovered === 1 ? "message" : "messages"}. Every message is still
        here in the chat, and pinned messages are always sent in full.
      </p>
      <section className="flex flex-col gap-2">
        <h3 className="m-0 label-caps">Summary</h3>
        {typeof newest.summary === "string" && newest.summary ? (
          <div className="whitespace-pre-wrap rounded-panel border border-line bg-sunken px-3.5 py-3 text-[13.5px] leading-relaxed [overflow-wrap:anywhere]">{newest.summary}</div>
        ) : (
          <p className="m-0 text-[13px] text-subtle">The summary text is visible only to people in this chat.</p>
        )}
      </section>
      <section className="flex flex-col gap-2" aria-busy={history.isFetching}>
        <h3 className="m-0 label-caps">History</h3>
        <ol className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Summary checkpoints, newest first">
          {chain.map((cp, i) => (
            <CheckpointRow key={cp.id} checkpoint={cp} current={i === 0} />
          ))}
        </ol>
        {newest.previousId && chain.length === 1 && (
          unavailable ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-panel border border-line px-3.5 py-2.5 text-[13px]">
              <span>Earlier summaries couldn't be loaded.{history.error ? ` ${errorMessage(history.error)}` : ""}</span>
              <Button size="sm" variant="ghost" icon={<Icon.Retry size={14} />} onClick={() => void history.refetch()} disabled={history.isFetching}>
                Try again
              </Button>
            </div>
          ) : history.isFetching ? (
            <p role="status" className="m-0 text-[13px] text-subtle">Loading earlier summaries…</p>
          ) : null
        )}
      </section>
    </div>
  );
}

function CheckpointRow({ checkpoint: cp, current }: { checkpoint: ViewCheckpoint; current: boolean }) {
  // Members get checkpoints without the model or token counts; don't rely on that alone for the model.
  const { isAdmin } = useViewer();
  const full = "model" in cp && cp.model ? (cp as Checkpoint) : null;
  const model = isAdmin ? full?.model.model : undefined;
  const tokens = "tokensBefore" in cp && typeof cp.tokensBefore === "number" && typeof cp.tokensAfter === "number" ? cp : null;
  return (
    <li className="flex flex-col gap-1 rounded-panel border border-line px-3.5 py-2.5 text-[13px]">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <strong className="font-semibold">{current ? "In use" : "Earlier"}</strong>
        <LocalTime at={cp.createdAt} show="dateTime" className="text-[12px] text-subtle" />
      </div>
      <span>
        Covers {cp.messagesCovered} {cp.messagesCovered === 1 ? "message" : "messages"} · {reasonText[cp.reason] ?? cp.reason}
      </span>
      {tokens && (
        <span className="font-mono text-[12px] text-subtle">
          {tokens.tokensBefore.toLocaleString("en-US")} → {tokens.tokensAfter.toLocaleString("en-US")} tokens
        </span>
      )}
      {model && full && (
        <span className="truncate font-mono text-[12px] text-subtle">
          {full.model.provider ? `${full.model.provider} · ` : ""}
          {model}
        </span>
      )}
    </li>
  );
}
