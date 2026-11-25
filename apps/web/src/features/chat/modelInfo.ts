/**
 * Model details in chat. Admins get them from the server (`Bot.routing`,
 * message and stream metadata); members get bots and messages without them.
 * Everything here returns undefined when the data is absent, and callers show
 * nothing (or the bot's role) in that case: never a placeholder.
 */
import type { Bot } from "@botyard/core";
import type { ChatMeta } from "./types.ts";

/** The model a bot is pinned to, when the server sent it. */
export function botModel(bot: Pick<Bot, "routing"> | undefined): string | undefined {
  return bot?.routing?.primary.model || undefined;
}

export interface AnswerModel {
  model: string;
  provider?: string;
  fellBack: boolean;
  tokens?: number;
}

/** How a bot's answer was produced, when the server sent it. */
export function answerModel(meta: ChatMeta | undefined, bot: Pick<Bot, "routing"> | undefined): AnswerModel | undefined {
  const model = meta?.model || botModel(bot);
  if (!model) return undefined;
  const tokens = (meta?.inputTokens ?? 0) + (meta?.outputTokens ?? 0);
  return { model, provider: meta?.provider || undefined, fellBack: meta?.fellBack === true, tokens: tokens > 0 ? tokens : undefined };
}

/** A bot's subtitle in pickers and member lists: role and model for admins, the role alone for members. */
export function botSubtitle(bot: Pick<Bot, "role" | "routing">): { role?: string; model?: string } {
  return { role: bot.role || undefined, model: botModel(bot) };
}
