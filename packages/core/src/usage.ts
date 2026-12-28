/**
 * Usage: what the workspace's model calls added up to, over time, by person,
 * bot, model, provider and task. Admin-only, and metadata only: no figure here
 * is derived from message text.
 *
 * The figures are running totals kept as calls are recorded (one
 * `RoutingDecision` per call), so they outlive the per-call records, which
 * expire. They are approximate by nature:
 * - a cost is either reported by the provider or estimated from a model
 *   profile's price list (`estimatedUsd` says how much of `costUsd` is the
 *   latter);
 * - a call to a model with no price has no cost at all. It is counted in
 *   `unpricedRequests` and `unpricedTokens` and adds nothing to `costUsd`, so a
 *   total with unpriced calls in it is a lower bound.
 *
 * Time is UTC: a day is a UTC day, like a bot's daily budget.
 */
import type { TaskKind } from "./management.ts";

export interface UsageCounters {
  /** Model calls, counting the ones that failed. A bot answer that uses tools is several calls. */
  requests: number;
  /** Calls no model answered. */
  failed: number;
  /** Input tokens, including the ones read from or written to the provider's prompt cache. */
  inputTokens: number;
  /** Of `inputTokens`: read from the provider's prompt cache, where the provider says. */
  cacheReadTokens: number;
  /** Of `inputTokens`: newly written to the provider's prompt cache. */
  cacheWriteTokens: number;
  outputTokens: number;
  /** Known cost: reported by the provider, or estimated from a price list. Excludes unpriced calls. */
  costUsd: number;
  /** The part of `costUsd` that was estimated from a model profile's prices. */
  estimatedUsd: number;
  /** Calls that used tokens on a model with no price, so their cost is unknown. */
  unpricedRequests: number;
  /** Input plus output tokens of those calls. */
  unpricedTokens: number;
}

export const USAGE_DIMENSIONS = ["user", "bot", "model", "provider", "task"] as const;
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];

/** How a report splits time. `all` does not split it. */
export const USAGE_BUCKETS = ["hour", "day", "month", "all"] as const;
export type UsageBucket = (typeof USAGE_BUCKETS)[number];

/** One group of a report. Only the fields the report was grouped by are present. */
export interface UsageRow extends UsageCounters {
  /** UTC. `2026-11-25T13` for an hour, `2026-11-25` for a day, `2026-11` for a month; absent when time is not split. */
  period?: string;
  /**
   * Grouped by `user`: the person who asked, or for work nobody asked for directly (routine and webhook runs,
   * bot-to-bot messages, background work) the person the conversation belongs to. Null when there is none.
   */
  userId?: string | null;
  /** Grouped by `bot`. */
  botId?: string;
  /** Grouped by `provider` or `model` (a model is a provider and a model name). */
  provider?: string;
  /** Grouped by `model`. */
  model?: string;
  /** Grouped by `task`. */
  task?: TaskKind;
}

export interface UsageReport {
  /** First and last UTC day covered, inclusive, as YYYY-MM-DD. */
  from: string;
  to: string;
  bucket: UsageBucket;
  by: UsageDimension[];
  rows: UsageRow[];
  /** The earliest time figures can exist for: when counting began, less the per-call records it was filled in from. */
  since?: number;
  /** Hourly figures are kept for this many days; days and months are kept for good. */
  hourlyDays: number;
}

/**
 * One person's or one bot's totals for a UTC month, with each day's share.
 * A single read by key, which is what a spending limit checks when a turn starts.
 */
export interface UsageSubjectMonth {
  kind: "user" | "bot";
  id: string;
  /** YYYY-MM. */
  month: string;
  total: UsageCounters;
  /** Keyed by day of the month, `01` to `31`. Days with no calls are absent. */
  days: Record<string, UsageCounters>;
}

/** Published by the models module. */
export interface UsageService {
  /** What calls to this provider added up to so far in the current UTC month. */
  providerThisMonth(providerId: string): Promise<UsageCounters>;
}
