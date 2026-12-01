/**
 * Pure helpers for the Usage page: which periods a range covers, how report
 * rows fold into the groups the charts and the table show, and how a figure is
 * worded so an estimate or an unknown cost is never shown as a plain amount.
 */
import type { TaskKind, UsageBucket, UsageCounters, UsageDimension, UsageReport, UsageRow } from "@botyard/core";
import { TASK_KINDS, USAGE_DIMENSIONS } from "@botyard/core/rules";
import { tokens } from "../models/logic.ts";
import { formatTime } from "../../lib/time.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;

export type RangeId = "24h" | "7d" | "30d" | "90d" | "12m";

export const RANGES: readonly { id: RangeId; label: string; bucket: UsageBucket; each: string }[] = [
  { id: "24h", label: "24 hours", bucket: "hour", each: "hour" },
  { id: "7d", label: "7 days", bucket: "day", each: "day" },
  { id: "30d", label: "30 days", bucket: "day", each: "day" },
  { id: "90d", label: "90 days", bucket: "day", each: "day" },
  { id: "12m", label: "12 months", bucket: "month", each: "month" },
];

export const DIMENSIONS: readonly { id: UsageDimension; label: string; all: string }[] = [
  { id: "user", label: "Person", all: "Everyone" },
  { id: "bot", label: "Bot", all: "All bots" },
  { id: "model", label: "Model", all: "All models" },
  { id: "task", label: "Task", all: "All tasks" },
  { id: "provider", label: "Provider", all: "All providers" },
];

/** What narrows a report: the API's filters. `userId: "none"` is the calls that belong to nobody. */
export interface UsageFilters {
  userId?: string;
  botId?: string;
  provider?: string;
  model?: string;
  task?: TaskKind;
}

/** The page's state as it appears in the address: /usage?range=7d&by=bot&botId=b_1&open=b_1 */
export interface UsageSearch extends UsageFilters {
  range: RangeId;
  by: UsageDimension;
  /** The key of the row whose details are open. */
  open?: string;
}

/** `validateSearch` for /usage: anything unknown falls back to the last 30 days by person. */
export function parseUsageSearch(raw: Record<string, unknown>): UsageSearch {
  const text = (value: unknown) => (typeof value === "string" && value ? value : typeof value === "number" ? String(value) : undefined);
  const range = RANGES.find((r) => r.id === raw.range)?.id ?? "30d";
  const by = USAGE_DIMENSIONS.find((d) => d === raw.by) ?? "user";
  const task = TASK_KINDS.find((kind) => kind === raw.task);
  const filters: [keyof UsageSearch, string | undefined][] = [["userId", text(raw.userId)], ["botId", text(raw.botId)], ["provider", text(raw.provider)], ["model", text(raw.model)], ["open", text(raw.open)]];
  return { range, by, ...(task ? { task } : {}), ...Object.fromEntries(filters.filter(([, value]) => value !== undefined)) };
}

export interface Span {
  bucket: UsageBucket;
  /** UTC days, inclusive, for the request. */
  from: string;
  to: string;
  /** Every period shown, oldest first, in the report's own format. */
  periods: string[];
  /** The same span in epoch milliseconds, for the call list. */
  since: number;
  until: number;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The periods a range covers, ending with the hour, day or month that contains `now`. All UTC. */
export function spanOf(range: RangeId, now: number): Span {
  if (range === "24h") {
    const last = Math.floor(now / HOUR) * HOUR;
    const periods = Array.from({ length: 24 }, (_, i) => new Date(last - (23 - i) * HOUR).toISOString().slice(0, 13));
    return { bucket: "hour", from: day(last - 23 * HOUR), to: day(now), periods, since: last - 23 * HOUR, until: last + HOUR };
  }
  if (range === "12m") {
    const end = new Date(now);
    const months = Array.from({ length: 12 }, (_, i) => Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - (11 - i), 1));
    return { bucket: "month", from: day(months[0]!), to: day(now), periods: months.map((ms) => day(ms).slice(0, 7)), since: months[0]!, until: (Math.floor(now / DAY) + 1) * DAY };
  }
  const days = range === "7d" ? 7 : range === "30d" ? 30 : 90;
  const today = Math.floor(now / DAY) * DAY;
  const periods = Array.from({ length: days }, (_, i) => day(today - (days - 1 - i) * DAY));
  return { bucket: "day", from: periods[0]!, to: day(now), periods, since: today - (days - 1) * DAY, until: today + DAY };
}

/**
 * `2026-11-25T13` -> "1:00 PM" (or "13:00" with the 24-hour preference), `2026-11-25` -> "25 Nov", `2026-11` -> "Nov 2026".
 * UTC, like the figures: the server counts whole UTC hours and days.
 */
export function periodLabel(period: string, long = false): string {
  if (period.length === 13) {
    const hour = formatTime(Date.parse(`${period}:00:00Z`), { timeZone: "UTC" });
    return long ? `${periodLabel(period.slice(0, 10))}, ${hour} UTC` : hour;
  }
  const date = new Date(period.length === 7 ? `${period}-01T00:00:00Z` : `${period}T00:00:00Z`);
  if (period.length === 7) return date.toLocaleDateString("en-GB", { timeZone: "UTC", month: "short", year: "numeric" });
  return date.toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", ...(long ? { year: "numeric" } : {}) });
}

export const ZERO: UsageCounters = { requests: 0, failed: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0, estimatedUsd: 0, unpricedRequests: 0, unpricedTokens: 0 };
const FIELDS = Object.keys(ZERO) as (keyof UsageCounters)[];

export function add(a: UsageCounters, b: UsageCounters): UsageCounters {
  const sum = { ...a };
  for (const field of FIELDS) sum[field] += b[field];
  return sum;
}

/** What a group of rows is: the fields a row carries for the dimension it was grouped by. */
export type GroupRef = Pick<UsageRow, "userId" | "botId" | "provider" | "model" | "task">;

export interface Group {
  /** Stable for the same person, bot, model, provider or task across reports. */
  key: string;
  ref: GroupRef;
  total: UsageCounters;
  byPeriod: Map<string, UsageCounters>;
}

/** The value the API's filters use for calls that belong to nobody. */
export const NOBODY = "none";

export function refOf(dimension: UsageDimension, row: GroupRef): { key: string; ref: GroupRef } {
  switch (dimension) {
    case "user":
      return { key: row.userId ?? NOBODY, ref: { userId: row.userId ?? null } };
    case "bot":
      return { key: row.botId ?? "", ref: { botId: row.botId ?? "" } };
    case "model":
      return { key: JSON.stringify([row.provider, row.model]), ref: { provider: row.provider ?? "", model: row.model ?? "" } };
    case "provider":
      return { key: row.provider ?? "", ref: { provider: row.provider ?? "" } };
    case "task":
      return { key: row.task ?? "", ref: { ...(row.task ? { task: row.task } : {}) } };
  }
}

/** The API filter that selects one group. */
export function filterOf(ref: GroupRef): { userId?: string; botId?: string; provider?: string; model?: string; task?: NonNullable<UsageRow["task"]> } {
  return {
    ...(ref.userId !== undefined ? { userId: ref.userId ?? NOBODY } : {}),
    ...(ref.botId !== undefined ? { botId: ref.botId } : {}),
    ...(ref.provider !== undefined ? { provider: ref.provider } : {}),
    ...(ref.model !== undefined ? { model: ref.model } : {}),
    ...(ref.task !== undefined ? { task: ref.task } : {}),
  };
}

/**
 * What the page may show while the report for `bucket` split by `dimension`
 * loads: the previous report only when it is counted in the same kind of
 * period and split the same way. Daily rows folded against hourly periods match
 * none of them and would read as "no calls"; rows split by person folded by bot
 * would all land in one nameless group.
 */
export function comparableReport(previous: UsageReport | undefined, bucket: UsageBucket, dimension: UsageDimension): UsageReport | undefined {
  return previous?.bucket === bucket && previous.by.length === 1 && previous.by[0] === dimension ? previous : undefined;
}

export interface Folded {
  groups: Group[];
  total: UsageCounters;
}

/**
 * Folds report rows into one group per value of `dimension`. Rows outside
 * `periods` are left out (an hourly report covers whole days; the page shows
 * the last 24 hours of them); pass no periods to keep every row.
 */
export function fold(rows: readonly UsageRow[], dimension: UsageDimension, periods?: readonly string[]): Folded {
  const wanted = periods ? new Set(periods) : undefined;
  const groups = new Map<string, Group>();
  let total = ZERO;
  for (const row of rows) {
    if (wanted && (row.period === undefined || !wanted.has(row.period))) continue;
    const { key, ref } = refOf(dimension, row);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { key, ref, total: ZERO, byPeriod: new Map() }));
    group.total = add(group.total, row);
    if (row.period !== undefined) group.byPeriod.set(row.period, add(group.byPeriod.get(row.period) ?? ZERO, row));
    total = add(total, row);
  }
  return { groups: [...groups.values()], total };
}

export type Metric = "spend" | "tokens" | "requests";
export const metricValue: Record<Metric, (c: UsageCounters) => number> = {
  spend: (c) => c.costUsd,
  tokens: (c) => c.inputTokens + c.outputTokens,
  requests: (c) => c.requests,
};

/** How much of the whole a group is, by whichever of spend, tokens or requests it is biggest in. */
export function weight(group: UsageCounters, total: UsageCounters): number {
  return Math.max(...(Object.keys(metricValue) as Metric[]).map((metric) => {
    const whole = metricValue[metric](total);
    return whole > 0 ? metricValue[metric](group) / whole : 0;
  }));
}

/** Series the charts can colour. A group past these is drawn as part of "Other". */
export const SERIES_SLOTS = 7;

/**
 * Gives each group a colour slot (0-based) and keeps it: `taken` remembers
 * earlier assignments, so a filter or another range does not repaint a series
 * that is still on screen. Groups that get no slot are absent from the result.
 */
export function assignSlots(groups: readonly Group[], total: UsageCounters, taken: Map<string, number>): Map<string, number> {
  const ranked = [...groups].sort((a, b) => weight(b.total, total) - weight(a.total, total) || a.key.localeCompare(b.key));
  const present = new Set(groups.map((g) => g.key));
  // A slot held by a series that is no longer shown is free again.
  for (const key of [...taken.keys()]) if (!present.has(key)) taken.delete(key);
  const used = new Set(taken.values());
  for (const group of ranked) {
    if (taken.has(group.key)) continue;
    let slot = 0;
    while (used.has(slot)) slot++;
    if (slot >= SERIES_SLOTS) break;
    taken.set(group.key, slot);
    used.add(slot);
  }
  return new Map(taken);
}

/** `$0.0042`, `$3.20`, `$1,240`. */
export function money(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1000) return `$${usd.toFixed(2)}`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

export const count = (n: number) => n.toLocaleString("en-US");
const calls = (n: number) => `${count(n)} ${n === 1 ? "call" : "calls"}`;

export interface Spend {
  /** "≈ $3.20" when any of it is an estimate, "No price" when nothing in it has a known cost. */
  text: string;
  /** What the amount leaves out or how it was reached. */
  note?: string;
}

/**
 * The words for a cost. An amount with estimates in it carries "≈"; calls with
 * no price are named beside it instead of being counted as $0.
 */
export function spend(c: UsageCounters): Spend {
  if (c.costUsd === 0 && c.unpricedRequests > 0) return { text: "No price", note: `${calls(c.unpricedRequests)}, ${tokens(c.unpricedTokens)} tokens` };
  const text = `${c.estimatedUsd > 0 ? "≈ " : ""}${money(c.costUsd)}`;
  return c.unpricedRequests > 0 ? { text, note: `+ ${calls(c.unpricedRequests)} with no price` } : { text };
}

/** Sentences under the spend total: where the amount comes from and what it leaves out. */
export function spendNotes(c: UsageCounters): string[] {
  const notes: string[] = [];
  const reported = c.costUsd - c.estimatedUsd;
  if (c.estimatedUsd > 0 && reported > 1e-9) notes.push(`${money(c.estimatedUsd)} estimated from published or your own prices, ${money(reported)} reported by the provider.`);
  else if (c.estimatedUsd > 0) notes.push("Estimated from published API prices, or your own where a profile sets one.");
  else if (c.costUsd > 0) notes.push("As reported by the provider.");
  if (c.unpricedRequests > 0) notes.push(`${c.costUsd > 0 ? "Not included: " : ""}${calls(c.unpricedRequests)} (${tokens(c.unpricedTokens)} tokens) with no price on record${c.costUsd > 0 ? "" : ", so the cost is not known"}.`);
  return notes;
}

export type SortKey = "name" | "requests" | "input" | "cached" | "output" | "spend";
export const sortValue: Record<Exclude<SortKey, "name">, (c: UsageCounters) => number> = {
  requests: (c) => c.requests,
  input: (c) => c.inputTokens,
  cached: (c) => c.cacheReadTokens,
  output: (c) => c.outputTokens,
  // Unpriced groups have no amount; among themselves they order by tokens.
  spend: (c) => c.costUsd + (c.inputTokens + c.outputTokens) * 1e-15,
};

/** Clean axis ceiling at or above `max`, whose half is clean too: 1, 2, 3, 4, 5, 6 or 8 times a power of ten. */
export function niceCeiling(max: number): number {
  if (!(max > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 3, 4, 5, 6, 8]) if (step * power >= max * (1 - 1e-9)) return step * power;
  return 10 * power;
}
