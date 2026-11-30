import { ConditionFailedError, keys, type User, type WebhookEndpoint } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import { viewerFor } from "../auth/sessions.ts";
import { findOrCreateDirect, getMessage, GONE_SK, isLocked, messageText, nextMessageId, recordMessage } from "../chat/store.ts";
import type { Delivery } from "./deliveries.ts";

/** Stored in the delivery's pending marker atomically with the successful outcome. */
export interface ChatResult {
  ownerId: string;
  sourceMessageId: string;
}

export type PostChatResult =
  | { posted: true }
  | { posted: false; conversationId: string };

const MAX_POST_ATTEMPTS = 3;

/**
 * Posts a completed bot webhook result to the endpoint creator's direct chat when idle.
 * Never acquires `keys.turnLock` (which would let concurrent `POST /api/chat` requests
 * leave waiting messages stranded without a running turn to settle them); instead, the
 * message write atomically checks that `keys.turnLock` and `GONE_SK` are absent.
 */
export async function postChatResult(ctx: AppContext, delivery: Delivery, post: ChatResult): Promise<PostChatResult> {
  const runId = delivery.result?.conversationId;
  if (!runId || delivery.target.type !== "bot") return { posted: true };
  const endpoint = (await ctx.docs.get<WebhookEndpoint>(keys.workspace, keys.hook(delivery.endpointId)))?.data;
  if (endpoint?.createdBy !== post.ownerId || endpoint.postToChat === false) return { posted: true };
  const botId = delivery.target.botId;
  let viewer = SERVICE_VIEWER;
  if (post.ownerId !== SERVICE_VIEWER.userId) {
    const user = (await ctx.docs.get<User>(keys.workspace, keys.user(post.ownerId)))?.data;
    if (!user || user.disabled) return { posted: true };
    viewer = viewerFor(user);
  }
  const receipt = "webhook-result#" + delivery.id;
  let replyLoaded = false;
  let reply: string | undefined;
  let lastConversationId = "";
  for (let attempt = 0; attempt < MAX_POST_ATTEMPTS; attempt++) {
    const { conversation } = await findOrCreateDirect(ctx, viewer, botId);
    // Service-authored endpoints can predate accounts and have a shared direct chat.
    if (conversation.ownerId !== post.ownerId) return { posted: true };
    lastConversationId = conversation.id;
    const partition = keys.messages(conversation.id);
    if (await ctx.docs.get(partition, receipt)) return { posted: true };
    if (await isLocked(ctx, conversation.id)) return { posted: false, conversationId: conversation.id };
    if (!replyLoaded) {
      const source = await getMessage(ctx, runId, post.sourceMessageId);
      reply = source ? messageText(source.message) || delivery.result?.summary : delivery.result?.summary;
      replyLoaded = true;
    }
    const id = await nextMessageId(ctx, conversation.id);
    try {
      await recordMessage(ctx, {
        id, conversationId: conversation.id, role: "assistant", author: { type: "bot", botId },
        parts: [
          // The client links the run from the data part; a markdown link would reload the whole page.
          { type: "text", text: [delivery.title, reply].filter(Boolean).join("\n\n") },
          { type: "data-webhook-run", data: { conversationId: runId, messageId: post.sourceMessageId } },
        ],
        meta: { trigger: "webhook-result:" + delivery.id }, createdAt: ctx.now(),
      }, {
        with: [
          { type: "check", sk: keys.turnLock, condition: "absent" },
          { type: "check", sk: GONE_SK, condition: "absent" },
          { type: "put", sk: receipt, data: { id }, condition: "absent" },
        ],
      });
      return { posted: true };
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
      if (await ctx.docs.get(partition, receipt)) return { posted: true };
      if (await isLocked(ctx, conversation.id)) return { posted: false, conversationId: conversation.id };
    }
  }
  return { posted: false, conversationId: lastConversationId };
}
