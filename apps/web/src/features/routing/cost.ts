/**
 * Cost wording for the routing log, by the rule the usage totals are counted
 * with: an estimate carries "≈", a call with no price says so instead of "$0".
 */
import { useQuery } from "@tanstack/react-query";
import type { RoutingDecision, RoutingSummary, UsageCounters } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { spend, type Spend } from "../usage/logic.ts";
import { callCost } from "../usage/UsageDrawer.tsx";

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
 * One call's cost in words, as it was recorded: a call stored with tokens and
 * no cost is "No cost recorded" (the totals may have priced it when they
 * counted it), never re-priced at a profile's price of today. A cost stored
 * without saying where it came from (before `costEstimated` existed) is an
 * estimate unless OpenRouter reported it, as the totals count it; until the
 * providers have loaded it is shown as stored.
 */
export function useCallCost(): (d: RoutingDecision) => string {
  const providers = useQuery({ queryKey: qk.providers.all, queryFn: api.providers.list });
  const items = providers.data?.items;
  return (d) => {
    const estimated = d.costEstimated ?? (items && d.costUsd !== undefined ? items.find((p) => p.id === d.chosen.provider)?.kind !== "openrouter" : undefined);
    const text = callCost(estimated === undefined ? d : { ...d, costEstimated: estimated });
    return text === "No price" ? "No cost recorded" : text;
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
