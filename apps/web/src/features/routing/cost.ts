/**
 * Cost wording for the routing log, by the rule the usage totals are counted
 * with: an estimate carries "≈", a call with no price says so instead of "$0".
 */
import { useQuery } from "@tanstack/react-query";
import type { RoutingDecision, RoutingSummary, UsageCounters } from "@botyard/core";
import { money, spend, type Spend } from "../usage/logic.ts";
import { nameLists } from "../usage/names.ts";

/**
 * GET /api/routing/summary as the models module sends it. The extra fields are
 * not in the core `RoutingSummary` yet, so each is optional here: an older
 * server leaves them out and the page words its figures as before.
 */
export type SummaryModel = RoutingSummary["byModel"][number] &
  Partial<Pick<UsageCounters, "estimatedUsd" | "unpricedRequests" | "unpricedTokens">> & {
    /** Stored without a cost and counted before the totals kept what they booked per call: cost unknown. */
    unknownRequests?: number;
    /** Stored without a cost and not in the totals yet. */
    pendingRequests?: number;
  };
export type RoutingTotals = RoutingSummary & {
  /** The window, epoch ms: the last `days` × 24 hours up to `to`, start exclusive. */
  from?: number;
  to?: number;
  /** The scan stopped before the window's start: every figure is a lower bound. */
  limited?: boolean;
  byModel: SummaryModel[];
};

/** A summary model row, or all of them added up, as usage counters `spend` can word. */
export function countersOf(rows: readonly SummaryModel[]): UsageCounters {
  const c: UsageCounters = { requests: 0, failed: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0, estimatedUsd: 0, unpricedRequests: 0, unpricedTokens: 0 };
  for (const m of rows) {
    c.requests += m.decisions;
    c.inputTokens += m.inputTokens;
    c.cacheReadTokens += m.cacheReadTokens ?? 0;
    c.outputTokens += m.outputTokens;
    c.costUsd += m.costUsd;
    c.estimatedUsd += m.estimatedUsd ?? 0;
    c.unpricedRequests += m.unpricedRequests ?? 0;
    c.unpricedTokens += m.unpricedTokens ?? 0;
  }
  return c;
}

const calls = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "call" : "calls"}`;

/**
 * The cost of summary rows in words: `spend`'s, plus the calls whose cost is
 * not known here, named rather than priced or counted as $0.
 */
export function summaryCost(rows: readonly SummaryModel[]): Spend {
  const c = countersOf(rows);
  const unknown = rows.reduce((n, m) => n + (m.unknownRequests ?? 0), 0);
  const pending = rows.reduce((n, m) => n + (m.pendingRequests ?? 0), 0);
  const notes = [
    ...(unknown ? [`${calls(unknown)} with a cost not on record`] : []),
    ...(pending ? [`${calls(pending)} not counted yet`] : []),
  ];
  if (!notes.length) return spend(c);
  if (c.costUsd === 0 && c.unpricedRequests === 0) return { text: "Unknown", note: notes.join(", ") };
  const base = spend(c);
  return { text: base.text, note: [base.note, `+ ${notes.join(", ")}`].filter(Boolean).join("; ") };
}

/**
 * One past call's cost in words, as it was recorded: "≈" for an estimate, and
 * "No cost recorded" for a call stored with tokens and no cost. Such a call is
 * never priced here at a profile's or a published price of today: that price
 * may not be the one in force when the call was made, or the one the usage
 * totals booked it at. A call with no tokens cost nothing.
 */
export function callCost(d: Pick<RoutingDecision, "costUsd" | "costEstimated" | "inputTokens" | "outputTokens">): string {
  if (d.costUsd !== undefined) return `${d.costEstimated ? "≈ " : ""}${money(d.costUsd)}`;
  return (d.inputTokens ?? 0) + (d.outputTokens ?? 0) > 0 ? "No cost recorded" : "$0";
}

/**
 * `callCost` for the routing log and the usage drawer alike. A cost stored
 * without saying where it came from (before `costEstimated` existed) is an
 * estimate unless OpenRouter reported it, as the totals count it; until the
 * providers have loaded it is shown as stored. The provider list only labels a
 * stored amount, it never supplies one.
 */
export function useCallCost(): (d: RoutingDecision) => string {
  // The usage page's own list query, so the fetch is aborted with the page like its other name lookups.
  const providers = useQuery(nameLists.providers);
  const items = providers.data?.items;
  return (d) => {
    const estimated = d.costEstimated ?? (items && d.costUsd !== undefined ? items.find((p) => p.id === d.chosen.provider)?.kind !== "openrouter" : undefined);
    return callCost(estimated === undefined ? d : { ...d, costEstimated: estimated });
  };
}

/**
 * A bot's name for the routing log. "Deleted bot" only when the bot list has
 * loaded and it is not in it: a list that failed (a 503, say) or is still
 * loading says nothing about whether the bot exists.
 */
export function botLabel(bot: { name: string } | undefined, list: { isSuccess: boolean; isError: boolean }): string {
  if (bot) return bot.name;
  if (list.isSuccess) return "Deleted bot";
  return list.isError ? "Bot name unavailable" : "Loading bot…";
}
