import { ConditionFailedError, keys, newId, type User, type WebhookEndpoint } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import { viewerFor } from "../auth/sessions.ts";
import { findOrCreateDirect, getMessage, messageText, nextMessageId, recordMessage, tryLock } from "../chat/store.ts";
import type { Delivery } from "./deliveries.ts";

/** Stored in the delivery's pending marker atomically with the successful outcome. */
export interface ChatResult {
  ownerId: string;
  sourceMessageId: string;
}

/** Returns false while the direct chat is busy. The pending sweep then tries again. */
export async function postChatResult(ctx: AppContext, delivery: Delivery, post: ChatResult): Promise<boolean> {
  const runId = delivery.result?.conversationId;
  if (!runId || delivery.target.type !== "bot") return true;
  const endpoint = (await ctx.docs.get<WebhookEndpoint>(keys.workspace, keys.hook(delivery.endpointId)))?.data;
  if (endpoint?.createdBy !== post.ownerId || endpoint.postToChat === false) return true;
  const botId = delivery.target.botId;
  let viewer = SERVICE_VIEWER;
  if (post.ownerId !== SERVICE_VIEWER.userId) {
    const user = (await ctx.docs.get<User>(keys.workspace, keys.user(post.ownerId)))?.data;
    if (!user || user.disabled) return true;
    viewer = viewerFor(user);
  }
  const { conversation } = await findOrCreateDirect(ctx, viewer, botId);
  // Service-authored endpoints can predate accounts and have a shared direct chat.
  if (conversation.ownerId !== post.ownerId) return true;
  const partition = keys.messages(conversation.id);
  const receipt = "webhook-result#" + delivery.id;
  if (await ctx.docs.get(partition, receipt)) return true;
  const lock = await tryLock(ctx, conversation.id, 30_000, newId("webhook-post", ctx.now()));
  if (!lock) return false;
  try {
    const source = await getMessage(ctx, runId, post.sourceMessageId);
    const reply = source ? messageText(source.message) || delivery.result?.summary : delivery.result?.summary;
    const id = await nextMessageId(ctx, lock);
    await recordMessage(ctx, {
      id, conversationId: conversation.id, role: "assistant", author: { type: "bot", botId },
      parts: [
        { type: "text", text: [delivery.title, reply, `[Open webhook run](/chats/${encodeURIComponent(runId)})`].filter(Boolean).join("\n\n") },
        { type: "data-webhook-run", data: { conversationId: runId, messageId: post.sourceMessageId } },
      ],
      meta: { trigger: "webhook-result:" + delivery.id }, createdAt: ctx.now(),
    }, { lock, with: [{ type: "put", sk: receipt, data: { id }, condition: "absent" }] });
    return true;
  } catch (error) {
    if (error instanceof ConditionFailedError && await ctx.docs.get(partition, receipt)) return true;
    throw error;
  } finally {
    await lock.release();
  }
}
