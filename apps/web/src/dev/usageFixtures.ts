/**
 * DEV ONLY. Usage figures for the fixture API: a year of made-up calls by the
 * fixture people and bots, folded the way the server folds its totals. One
 * model's cost is reported by the provider, two are estimated from published
 * prices and one (a local endpoint) has no price, so every wording of a cost
 * shows up.
 */
import type { RoutingDecision, TaskKind, UsageCounters, UsageDimension, UsageReport, UsageRow, UsageSubjectMonth } from "@botyard/core";

const HOUR = 3_600_000;
const DAY = 86_400_000;

interface Entry extends UsageCounters {
  at: number;
  userId: string | null;
  botId: string;
  task: TaskKind;
  provider: string;
  model: string;
}

/** Deterministic, so two screenshots of the same day show the same figures. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MODELS = [
  { provider: "p_or", model: "anthropic/claude-sonnet-5.5", in: 2, out: 10, cost: "reported" },
  { provider: "p_ant", model: "claude-opus-5-5", in: 4, out: 20, cost: "estimated" },
  { provider: "p_local", model: "qwen3-coder:30b", in: 0, out: 0, cost: "none" },
  { provider: "p_oai", model: "gpt-5.4-mini", in: 0.75, out: 4.5, cost: "estimated" },
] as const;
const PAIRS: { userId: string | null; botId: string; weight: number; task: TaskKind; model: number }[] = [
  { userId: "u_ada", botId: "b_atlas", weight: 1, task: "chat", model: 0 },
  { userId: "u_ada", botId: "b_atlas", weight: 0.5, task: "tool-use", model: 0 },
  { userId: "u_mo", botId: "b_juno", weight: 0.8, task: "tool-use", model: 1 },
  { userId: "u_mo", botId: "b_atlas", weight: 0.3, task: "chat", model: 0 },
  { userId: "u_sam", botId: "b_pike", weight: 0.45, task: "chat", model: 2 },
  { userId: "u_ada", botId: "b_wren", weight: 0.35, task: "unattended", model: 1 },
  { userId: null, botId: "b_pike", weight: 0.25, task: "unattended", model: 2 },
  { userId: "u_ada", botId: "b_atlas", weight: 0.2, task: "title", model: 3 },
  { userId: "u_mo", botId: "b_juno", weight: 0.15, task: "classify", model: 3 },
  { userId: "u_ada", botId: "b_atlas", weight: 0.1, task: "summarize", model: 3 },
  { userId: "u_mo", botId: "b_juno", weight: 0.08, task: "review", model: 3 },
];

let cached: { hour: number; entries: Entry[] } | undefined;

/** One entry per (hour, person, bot, task, model) with calls in it, for the last 366 days. */
function entries(): Entry[] {
  const thisHour = Math.floor(Date.now() / HOUR);
  if (cached?.hour === thisHour) return cached.entries;
  const next = random(20261125);
  const all: Entry[] = [];
  for (let hour = thisHour - 366 * 24; hour <= thisHour; hour++) {
    const at = hour * HOUR;
    const date = new Date(at);
    const working = date.getUTCHours() >= 7 && date.getUTCHours() <= 19;
    const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
    // The workspace gets busier over the year.
    const growth = 0.25 + 0.75 * ((hour - (thisHour - 366 * 24)) / (366 * 24));
    for (const pair of PAIRS) {
      const unattended = pair.task === "unattended";
      const chance = pair.weight * growth * (unattended ? 0.25 : working ? (weekend ? 0.12 : 0.6) : 0.03);
      if (next() > chance) continue;
      const requests = 1 + Math.floor(next() * (pair.task === "tool-use" ? 9 : 4));
      const model = MODELS[pair.model]!;
      const inputTokens = Math.round(requests * (1500 + next() * 9000));
      const outputTokens = Math.round(requests * (120 + next() * 900));
      const cacheReadTokens = model.cost === "none" ? 0 : Math.round(inputTokens * 0.55 * next());
      const costUsd = (inputTokens * model.in + outputTokens * model.out) / 1_000_000;
      all.push({
        at, userId: pair.userId, botId: pair.botId, task: pair.task, provider: model.provider, model: model.model,
        requests, failed: next() < 0.03 ? 1 : 0, inputTokens, cacheReadTokens, cacheWriteTokens: 0, outputTokens,
        costUsd: model.cost === "none" ? 0 : costUsd, estimatedUsd: model.cost === "estimated" ? costUsd : 0,
        unpricedRequests: model.cost === "none" ? requests : 0, unpricedTokens: model.cost === "none" ? inputTokens + outputTokens : 0,
      });
    }
  }
  cached = { hour: thisHour, entries: all };
  return all;
}

const FIELDS = ["requests", "failed", "inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "costUsd", "estimatedUsd", "unpricedRequests", "unpricedTokens"] as const;
const zero = (): UsageCounters => ({ requests: 0, failed: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0, estimatedUsd: 0, unpricedRequests: 0, unpricedTokens: 0 });
function addTo(sum: UsageCounters, entry: UsageCounters) {
  for (const field of FIELDS) sum[field] += entry[field];
}

function matching(query: URLSearchParams, from: number, to: number): Entry[] {
  const userId = query.get("userId");
  return entries().filter((e) =>
    e.at >= from && e.at < to &&
    (userId === null || (userId === "none" ? e.userId === null : e.userId === userId)) &&
    (!query.get("botId") || e.botId === query.get("botId")) && (!query.get("provider") || e.provider === query.get("provider")) &&
    (!query.get("model") || e.model === query.get("model")) && (!query.get("task") || e.task === query.get("task")));
}

/** GET /api/usage */
export function fixtureUsage(query: URLSearchParams): UsageReport {
  const from = query.get("from") ?? new Date(Date.now() - 29 * DAY).toISOString().slice(0, 10);
  const to = query.get("to") ?? new Date().toISOString().slice(0, 10);
  const bucket = (query.get("bucket") ?? "day") as UsageReport["bucket"];
  const by = (query.get("by") ?? "").split(",").filter(Boolean) as UsageDimension[];
  const groups = new Map<string, UsageRow>();
  for (const entry of matching(query, Date.parse(`${from}T00:00:00Z`), Date.parse(`${to}T00:00:00Z`) + DAY)) {
    const iso = new Date(entry.at).toISOString();
    const group: Partial<UsageRow> = {
      ...(bucket === "all" ? {} : { period: iso.slice(0, bucket === "hour" ? 13 : bucket === "day" ? 10 : 7) }),
      ...(by.includes("user") ? { userId: entry.userId } : {}),
      ...(by.includes("bot") ? { botId: entry.botId } : {}),
      ...(by.includes("model") || by.includes("provider") ? { provider: entry.provider } : {}),
      ...(by.includes("model") ? { model: entry.model } : {}),
      ...(by.includes("task") ? { task: entry.task } : {}),
    };
    const key = JSON.stringify(Object.values(group));
    let row = groups.get(key);
    if (!row) groups.set(key, (row = { ...group, ...zero() }));
    addTo(row, entry);
  }
  return { from, to, bucket, by, rows: [...groups.values()], since: Math.floor(Date.now() / DAY - 366) * DAY, hourlyDays: 7 };
}

/** GET /api/usage/subjects/:kind/:id */
export function fixtureUsageSubject(kind: "user" | "bot", id: string, month = new Date().toISOString().slice(0, 7)): UsageSubjectMonth {
  const total = zero();
  const days: Record<string, UsageCounters> = {};
  for (const entry of entries()) {
    const iso = new Date(entry.at).toISOString();
    if (!iso.startsWith(month) || (kind === "user" ? entry.userId : entry.botId) !== id) continue;
    addTo(total, entry);
    addTo((days[iso.slice(8, 10)] ??= zero()), entry);
  }
  return { kind, id, month, total, days };
}

/** GET /api/routing/decisions: one decision per recent entry, newest first (the fixtures keep "calls" for a week). */
export function fixtureDecisions(query: URLSearchParams): { items: RoutingDecision[] } {
  const until = Number(query.get("until") ?? Date.now() + HOUR);
  const since = Math.max(Number(query.get("since") ?? 0), Date.now() - 7 * DAY);
  const limit = Number(query.get("limit") ?? 50);
  const recent = matching(query, since, until).reverse().slice(0, limit);
  return {
    items: recent.map((entry, index): RoutingDecision => {
      const chosen = { provider: entry.provider, model: entry.model };
      const share = (n: number) => Math.round(n / entry.requests);
      return {
        id: `dec_fixture_${entry.at}_${index}`,
        at: entry.at + 17 * 60_000,
        task: entry.task,
        botId: entry.botId,
        conversationId: `c_${entry.botId.slice(2)}`,
        ...(entry.userId && entry.task !== "unattended" ? { userId: entry.userId } : entry.userId ? { ownerId: entry.userId } : {}),
        chosen,
        attempts: [{ ...chosen, ok: true, ms: 900 + index * 37 }],
        inputTokens: share(entry.inputTokens),
        ...(entry.cacheReadTokens ? { cacheReadTokens: share(entry.cacheReadTokens) } : {}),
        outputTokens: share(entry.outputTokens),
        ...(entry.unpricedRequests ? {} : { costUsd: entry.costUsd / entry.requests, costEstimated: entry.estimatedUsd > 0 }),
        contextTokens: share(entry.inputTokens),
      };
    }),
  };
}
