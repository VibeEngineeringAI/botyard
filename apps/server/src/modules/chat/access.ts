import { keys, type Conversation, type Viewer } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { GONE_SK, getConversation, mayRead, type Participants } from "./store.ts";

/**
 * `conversationVisibleTo` for many viewers of one conversation: the conversation (or the record of
 * who took part in it, once deleted) is read once, and so is each conversation a bot-to-bot chat
 * comes from, the first time a viewer needs it. Each viewer's answer is then worked out in memory
 * and equals `conversationVisibleTo(ctx, viewer, conversationId)` as of those reads.
 *
 * The reader keeps what it read for as long as it is kept: whoever holds one decides how long that
 * may be stale. A read that fails is not kept, so the next viewer reads again.
 */
export async function conversationReader(ctx: AppContext, conversationId: string): Promise<(viewer: Viewer) => Promise<boolean>> {
  const loads = new Map<string, Promise<Conversation | null>>();
  const load = (id: string): Promise<Conversation | null> => {
    let loading = loads.get(id);
    if (!loading) {
      loading = getConversation(ctx, id);
      loads.set(id, loading);
      const settled = loading;
      settled.catch(() => {
        if (loads.get(id) === settled) loads.delete(id);
      });
    }
    return loading;
  };
  const conversation: Participants | null =
    (await load(conversationId)) ?? (await ctx.docs.get<Participants>(keys.messages(conversationId), GONE_SK))?.data ?? null;
  if (!conversation) return async () => false;
  return (viewer) => mayRead(conversation, viewer, load);
}
