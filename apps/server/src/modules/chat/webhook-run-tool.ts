import type { Conversation, Message, Viewer } from "@botyard/core";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { AppContext } from "../../context.ts";
import { getConversation, getMessage } from "./store.ts";

/** Limit reads to webhook answers that this bot posted in this person's direct chat. */
export function webhookRunTool(ctx: AppContext, conversation: Conversation, botId: string, viewer: Viewer, history: Message[]): ToolSet {
  if (conversation.kind !== "direct" || conversation.ownerId !== viewer.userId) return {};
  const sources = new Map<string, string>();
  for (const message of history) {
    if (message.author.type !== "bot" || message.author.botId !== botId || !message.meta?.trigger?.startsWith("webhook-result:")) continue;
    const part = message.parts.find(p => p.type === "data-webhook-run");
    const data = part?.data as { conversationId?: unknown; messageId?: unknown } | undefined;
    if (typeof data?.conversationId === "string" && typeof data.messageId === "string") sources.set(data.conversationId, data.messageId);
  }
  if (!sources.size) return {};
  return {
    read_webhook_run: tool({
      description: "Read the tool calls and results behind a webhook report posted in this chat. Use the conversation ID in its Open webhook run link. Supply the returned offset to read more.",
      inputSchema: z.object({ conversationId: z.string(), offset: z.number().int().nonnegative().optional() }),
      execute: async ({ conversationId, offset = 0 }) => {
        const messageId = sources.get(conversationId);
        const run = messageId && await getConversation(ctx, conversationId);
        if (!run || run.kind !== "run" || run.ownerId !== viewer.userId || !run.botIds.includes(botId)) throw new Error("This webhook run is unavailable.");
        const source = await getMessage(ctx, conversationId, messageId);
        if (source?.message.author.type !== "bot" || source.message.author.botId !== botId) throw new Error("This webhook answer is unavailable.");
        const calls = source.message.parts.filter(p => typeof p.type === "string" && (p.type.startsWith("tool-") || p.type === "dynamic-tool"));
        const text = JSON.stringify(calls.map(p => ({ tool: p.toolName ?? String(p.type).slice(5), input: p.input, output: p.output, error: p.errorText })));
        const end = offset + 8000;
        return { text: text.slice(offset, end), ...(end < text.length && { nextOffset: end }) };
      },
    }),
  };
}
