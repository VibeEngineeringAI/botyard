/**
 * Compaction in the thread. A checkpoint is a summary that stands in for older
 * messages when the bot's context is built; every message stays stored and
 * visible. The newest checkpoint gets a thin marker after the last message it
 * covers, with a viewer for its summary and the chain before it.
 */
import { queryOptions, useMutation, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useState } from "react";
import type { Checkpoint, MemberCheckpoint, Message } from "@botyard/core";

/** What the server sends: admins get the full checkpoint, members `MemberCheckpoint` (no model, no token counts). */
export type ViewCheckpoint = Checkpoint | MemberCheckpoint;
import { api, ApiError, errorMessage, type List } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Button, Drawer, Icon, useToast } from "../../ui/index.ts";

/** Newest first. A server without compaction (404) simply has none. */
export const checkpointsOptions = (conversationId: string) =>
  queryOptions({
    queryKey: qk.conversations.checkpoints(conversationId),
    queryFn: async (): Promise<ViewCheckpoint[]> => {
      try {
        return (await api.conversations.checkpoints(conversationId)).items;
      } catch (err) {
        if (err instanceof ApiError && err.isNotFound) return [];
        throw err;
      }
    },
    retry: false,
  });

export function useCheckpoints(conversationId: string) {
  return useQuery(checkpointsOptions(conversationId));
}

/** "Summarise older messages now". A 409 means there is nothing old enough yet. */
export function useCompactNow(conversationId: string) {
  const client = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: () => api.conversations.compact(conversationId),
    onSuccess: (cp) => {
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

export function CheckpointMarker({ checkpoints }: { checkpoints: ViewCheckpoint[] }) {
  const [open, setOpen] = useState(false);
  const newest = checkpoints[0];
  if (!newest) return null;
  return (
    <>
      <div role="note" aria-label="Summary checkpoint" className="flex items-center gap-2.5 text-[12.5px] text-subtle">
        <span className="h-px flex-1 bg-line" />
        <Icon.Summary size={14} className="shrink-0" />
        <span className="text-center">Earlier messages are summarised for the bot. Nothing was removed.</span>
        <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
          View summary
        </Button>
        <span className="h-px flex-1 bg-line" />
      </div>
      <Drawer open={open} onClose={() => setOpen(false)} title="What the bot remembers">
        <SummaryViewer checkpoints={checkpoints} />
      </Drawer>
    </>
  );
}

const reasonText: Record<Checkpoint["reason"], string> = {
  threshold: "The chat grew long",
  overflow: "The chat no longer fit",
  manual: "Asked for in this chat",
  review: "A review found the older part could be summarised",
};

export function SummaryViewer({ checkpoints }: { checkpoints: ViewCheckpoint[] }) {
  const [newest, ...older] = checkpoints;
  if (!newest) return null;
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
      <section className="flex flex-col gap-2">
        <h3 className="m-0 label-caps">History</h3>
        <ol className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Summary checkpoints, newest first">
          {[newest, ...older].map((cp, i) => (
            <CheckpointRow key={cp.id} checkpoint={cp} current={i === 0} />
          ))}
        </ol>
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
        <time dateTime={new Date(cp.createdAt).toISOString()} className="text-[12px] text-subtle">
          {new Date(cp.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
        </time>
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
