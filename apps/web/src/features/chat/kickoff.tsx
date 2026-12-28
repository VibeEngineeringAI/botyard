/**
 * A new bot speaks first (POST /api/conversations/:id/kickoff). When that fails, the empty chat says
 * why and offers to try again, instead of promising a message that never comes. It fails in one of
 * two ways: the request is refused (no usable model, budget spent, server unreachable), or the turn
 * starts and its reply fails, which the server stores as a bot message marked with the error.
 */
import { Link } from "@tanstack/react-router";
import type { Bot } from "@botyard/core";
import { ApiError, errorMessage } from "../../lib/api.ts";
import { Button, Icon } from "../../ui/index.ts";
import type { ChatMessage } from "./types.ts";

/** The error a failed bot reply was stored with. `category` is only there for admins (members get a plain sentence). */
export interface FailedReply {
  error?: string;
  category?: string;
}

/** Why the first message didn't come, for whoever is looking. */
export type KickoffFailure = { kind: "request"; error: unknown } | ({ kind: "reply" } & FailedReply);

export interface KickoffProblem {
  /** What went wrong, as a sentence. Absent for a failed reply: the reply above already says it. */
  reason?: string;
  /** What to do about it. */
  help?: string;
  /** Where an admin fixes it. */
  fix?: "providers" | "bot";
}

function failedReplyOf(message: ChatMessage): FailedReply | undefined {
  if (message.role !== "assistant") return undefined;
  for (const part of message.parts) {
    if (part.type !== "data-botyard-status") continue;
    const data = (part as { data?: { reason?: unknown; error?: unknown; category?: unknown } }).data;
    if (data?.reason !== "error") continue;
    return {
      ...(typeof data.error === "string" ? { error: data.error } : {}),
      ...(typeof data.category === "string" ? { category: data.category } : {}),
    };
  }
  return undefined;
}

/**
 * Whether a setup chat is still waiting for the bot's first message: nobody has written and the
 * bot has not answered, so it holds at most the setup notice and replies that failed. The server
 * applies the same rule before it starts the bot again.
 */
export function notStartedYet(messages: ChatMessage[]): boolean {
  return messages.every((m) => m.role === "system" || failedReplyOf(m) !== undefined);
}

/** The newest message's error, when the bot's last try at its first message failed. */
export function lastFailedReply(messages: ChatMessage[]): FailedReply | undefined {
  const last = messages[messages.length - 1];
  return last && notStartedYet(messages) ? failedReplyOf(last) : undefined;
}

export function kickoffProblem(failure: KickoffFailure, isAdmin: boolean): KickoffProblem {
  if (failure.kind === "reply") {
    if (isAdmin) {
      if (failure.category === "no_credit") {
        return { help: "Check its model provider's credit and spending limit, then try again.", fix: "providers" };
      }
      return failure.category === "auth" || failure.category === "not_configured"
        ? { help: "Check its model provider's address and API key, then try again.", fix: "providers" }
        : { help: "Check that its model provider is reachable, then try again.", fix: "providers" };
    }
    // The member's sentence for a model that is not set up already sends them to an admin.
    if (failure.error?.includes("admin")) return {};
    return { help: "If it keeps failing, ask an admin to check the bot's model." };
  }
  const { error } = failure;
  if (error instanceof ApiError && error.code === "not_configured") {
    return isAdmin
      ? { reason: "It has no model it can use.", help: "Add a model provider, or pick a model in its settings.", fix: "providers" }
      : { reason: "It has no model it can use.", help: "Ask an admin to set up a model provider." };
  }
  if (error instanceof ApiError && error.code === "budget_exceeded") {
    return isAdmin ? { reason: error.message, fix: "bot" } : { reason: error.message };
  }
  return { reason: errorMessage(error) };
}

/** Says the new bot's first message failed, why, and what to do: try again, fix it (admins), or just write. */
export function KickoffFailed({ bot, failure, isAdmin, onRetry }: { bot: Bot; failure: KickoffFailure; isAdmin: boolean; onRetry: () => void }) {
  const { reason, help, fix } = kickoffProblem(failure, isAdmin);
  return (
    <div role="alert" className="flex flex-wrap items-start gap-2.5 rounded-panel border border-line bg-surface px-3.5 py-3 text-[13px]">
      <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="m-0">
          <strong className="font-semibold">{bot.name} couldn't send its first message.</strong>
          {reason && ` ${reason}`}
        </p>
        <p className="m-0 text-subtle">
          {help && `${help} `}You can also write to it below.
        </p>
        {fix === "providers" && (
          <Link to="/models/providers" className="self-start">
            Open model providers
          </Link>
        )}
        {fix === "bot" && (
          <Link to="/chats/bots/$botId/advanced" params={{ botId: bot.id }} className="self-start">
            Open {bot.name}'s settings
          </Link>
        )}
      </div>
      <Button size="sm" icon={<Icon.Retry size={14} />} onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
