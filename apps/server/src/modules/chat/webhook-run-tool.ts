import type { Conversation, Message, Viewer } from "@botyard/core";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { AppContext } from "../../context.ts";
import { webhookRunOf } from "./prompt.ts";
import { getConversation, getMessage } from "./store.ts";

/** Limit reads to webhook answers that this bot posted in this person's direct chat. */
export function webhookRunTool(ctx: AppContext, conversation: Conversation, botId: string, viewer: Viewer, history: Message[]): ToolSet {
  if (conversation.kind !== "direct" || conversation.ownerId !== viewer.userId) return {};
  const sources = new Map<string, string>();
  for (const message of history) {
    if (message.author.type !== "bot" || message.author.botId !== botId || !message.meta?.trigger?.startsWith("webhook-result:")) continue;
    const run = webhookRunOf(message);
    if (run) sources.set(run.conversationId, run.messageId);
  }
  if (!sources.size) return {};
  return {
    read_webhook_run: tool({
      description: "Read the tool calls and results behind a webhook report posted in this chat. Pass the run ID shown in the report's header. Supply the returned offset to read more.",
      inputSchema: z.object({ conversationId: z.string().describe("The report's run ID."), offset: z.number().int().nonnegative().optional() }),
      execute: async ({ conversationId, offset = 0 }) => {
        const messageId = sources.get(conversationId);
        const run = messageId && await getConversation(ctx, conversationId);
        if (!run || run.kind !== "run" || run.ownerId !== viewer.userId || !run.botIds.includes(botId)) throw new Error("This webhook run is unavailable.");
        const source = await getMessage(ctx, conversationId, messageId);
        if (source?.message.author.type !== "bot" || source.message.author.botId !== botId) throw new Error("This webhook answer is unavailable.");
        const calls = source.message.parts.filter(p => typeof p.type === "string" && (p.type.startsWith("tool-") || p.type === "dynamic-tool"));
        const text = JSON.stringify(calls.map(callSummary));
        const end = offset + 8000;
        return { text: text.slice(offset, end), ...(end < text.length && { nextOffset: end }) };
      },
    }),
  };
}

/** Keeps the call's state so a denied or failed call does not read as one that never ran. */
function callSummary(part: Record<string, unknown>) {
  const approval = part.approval as { approved?: unknown; reason?: unknown } | undefined;
  return {
    tool: part.toolName ?? String(part.type).slice(5),
    state: part.state,
    input: part.input,
    output: part.output,
    error: part.errorText,
    ...(approval?.approved === false && { denied: typeof approval.reason === "string" && approval.reason ? approval.reason : true }),
  };
}
