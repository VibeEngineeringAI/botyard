import { COMPLEXITY_ORDER, idTime, keys, RoutingDecision, type ComplexityTier, type RoutingSummary } from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { counters, plus, tallyOf, usageStore, type Booked, type Tally, type UsageStore } from "./usage.ts";

/**
 * Per model, how sure its cost is, in the usage totals' terms: `costUsd` is the
 * known cost, `estimatedUsd` how much of it came from a price list, and
 * `unpriced*` the calls with no price, which `costUsd` leaves out.
 */
export type SummaryModel = RoutingSummary["byModel"][number] & {
  estimatedUsd: number; unpricedRequests: number; unpricedTokens: number;
  /** Stored without a cost and counted by an older version, which may have priced them then and did not keep what it booked: unknown here. */
  unknownRequests: number;
  /** Stored without a cost and not in the totals yet. Counting never prices them: they will be unpriced there too. */
  pendingRequests: number;
};
/**
 * What GET /api/routing/summary returns beyond the core `RoutingSummary`:
 * the window it covers (epoch ms, `to` is when it was read), per-model price
 * certainty, and `limited` when the scan stopped before the start of the
 * window, so the figures are a lower bound.
 */
export type SummaryTotals = RoutingSummary & { turns: number; from: number; to: number; byModel: SummaryModel[]; limited?: true };

const attemptErrors = new Set(["rate_limited", "no_credit", "auth", "timeout", "unavailable", "bad_request", "empty", "not_configured", "aborted", "error"]);
const DAY = 86_400_000;
const PAGE_READS = 500;
const SUMMARY_READS = 10_000;
const dayOf = (ms: number) => Math.floor(ms / DAY);
const partition = (day: number) => keys.routingDay(new Date(day * DAY).toISOString().slice(0, 10));
type Position = { day: number; to?: string; cursor?: string };
function bad(message: string) { return new HttpError(400, "invalid_request", message); }

function start(raw: string | undefined, today: number): Position {
  if (raw === undefined) return { day: today };
  try {
    const pos = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (Number.isSafeInteger(pos.day) && pos.day <= today && pos.day >= 0 &&
      (pos.to === undefined || (typeof pos.to === "string" && /^dec#[\w-]+$/.test(pos.to))) &&
      (pos.cursor === undefined || typeof pos.cursor === "string")) return pos;
  } catch { /* Malformed cursors receive the same validation error. */ }
  throw bad("Invalid routing cursor.");
}

/** How many days a routing decision is kept. */
export function retentionDays(ctx: AppContext): number {
  const configured = Number(ctx.config.env.BOTYARD_ROUTING_RETENTION_DAYS);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 30;
}

export function routingLog(ctx: AppContext, usage: UsageStore = usageStore(ctx, retentionDays(ctx))) {
  const retention = retentionDays(ctx);
  const summaries = new Map<number, { expires: number; result: { totals: SummaryTotals; limited: boolean } }>();

  async function record(input: RoutingDecision) {
    try {
      const parsed = RoutingDecision.safeParse(input);
      if (!parsed.success) {
        const path = parsed.error.issues[0]?.path;
        ctx.log("models", path?.[0] === "attempts" && path.at(-1) === "error"
          ? "Dropped a routing decision with an invalid attempt error." : "Dropped an invalid routing decision.");
        return;
      }
      let decision = parsed.data;
      for (const attempt of decision.attempts) {
        if (attempt.error !== undefined && !attemptErrors.has(attempt.error)) attempt.error = "error";
      }
      try {
        decision = await usage.attributed(decision);
      } catch {
        ctx.log("models", "Could not look up whose conversation a call belongs to; it is counted for nobody.");
      }
      try {
        // Priced now, at the price of the moment the call was made, and stored with it as an estimate:
        // the totals count the stored cost, and nothing prices the call again later.
        decision = await usage.priced(decision);
      } catch {
        ctx.log("models", "Could not look up a model's price; the call is stored and counted without a cost.");
      }
      await ctx.docs.put(partition(dayOf(idTime(decision.id))), keys.routingDecision(decision.id), decision,
        { condition: "absent", expiresAt: decision.at + retention * DAY });
      const fellBack = decision.attempts.length > 1;
      for (const attempt of decision.attempts) {
        ctx.telemetry.metrics.llmCalls.inc({
          task: decision.task,
          provider: attempt.provider,
          outcome: attempt.ok ? "ok" : (attempt.error ?? "error"),
          fallback: String(fellBack),
        });
      }
      if (decision.inputTokens) ctx.telemetry.metrics.llmTokens.inc({ kind: "input" }, decision.inputTokens);
      if (decision.outputTokens) ctx.telemetry.metrics.llmTokens.inc({ kind: "output" }, decision.outputTokens);
      if (decision.cacheReadTokens) ctx.telemetry.metrics.llmTokens.inc({ kind: "cache_read" }, decision.cacheReadTokens);
      if (decision.cacheWriteTokens) ctx.telemetry.metrics.llmTokens.inc({ kind: "cache_write" }, decision.cacheWriteTokens);
      if (typeof decision.costUsd === "number" && decision.costUsd > 0) {
        ctx.telemetry.metrics.llmCostUsd.inc({ task: decision.task }, decision.costUsd);
      }
      try {
        await usage.count(decision, decision.at + retention * DAY);
      } catch {
        // The decision is stored, so the periodic check will find it and count it.
        ctx.log("models", "Could not add a call to the usage totals yet.");
      }
      ctx.events.publish({ type: "routing.decision", decisionId: decision.id });
    } catch {
      ctx.log("models", "Could not store the routing decision.");
    }
  }

  async function scan(position: Position, oldest: number, budget: number, visit: (d: RoutingDecision) => boolean) {
    let pos = position;
    // Limit empty partition and backend continuation reads too.
    for (let queries = 0; pos.day >= oldest && budget > 0 && queries < 512; queries++) {
      const page = await ctx.docs.query<RoutingDecision>(partition(pos.day), {
        prefix: keys.routingDecision(""), reverse: true, limit: Math.min(100, budget), to: pos.to, cursor: pos.cursor,
      });
      budget -= page.items.length;
      for (const [i, doc] of page.items.entries()) {
        if (visit(doc.data)) {
          if (i + 1 < page.items.length) return { day: pos.day, to: doc.sk };
          if (page.cursor) return { ...pos, cursor: page.cursor };
          return pos.day > oldest ? { day: pos.day - 1 } : undefined;
        }
      }
      pos = page.cursor ? { ...pos, cursor: page.cursor } : { day: pos.day - 1 };
    }
    return pos.day >= oldest ? pos : undefined;
  }

  async function list(query: Record<string, string>) {
    const limit = Number(query.limit ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw bad("Page size must be between 1 and 100.");
    const today = dayOf(ctx.now());
    const time = (raw: string | undefined, what: string) => {
      if (raw === undefined) return undefined;
      const ms = Number(raw);
      if (!Number.isSafeInteger(ms) || ms < 0) throw bad(`${what} must be a time in epoch milliseconds.`);
      return ms;
    };
    // A decision is filed under the time its call began, which its id carries.
    const since = time(query.since, "since");
    const until = time(query.until, "until");
    const first = query.cursor !== undefined || until === undefined || dayOf(until) > today ? start(query.cursor, today) : { day: dayOf(until) };
    const oldest = Math.max(dayOf(ctx.now() - retention * DAY), since === undefined ? 0 : dayOf(since));
    const person = query.userId === "none" ? undefined : query.userId;
    const items: RoutingDecision[] = [];
    const next = await scan(first, oldest, PAGE_READS, d => {
      if ((!query.botId || d.botId === query.botId) && (!query.tier || d.assessment?.tier === query.tier) &&
          (!query.profileId || d.chosen.profileId === query.profileId) && (!query.task || d.task === query.task) &&
          (!query.conversationId || d.conversationId === query.conversationId) &&
          (query.userId === undefined || (d.userId ?? d.ownerId) === person) &&
          (!query.provider || d.chosen.provider === query.provider) && (!query.model || d.chosen.model === query.model) &&
          (since === undefined || idTime(d.id) >= since) && (until === undefined || idTime(d.id) < until)) items.push(d);
      return items.length === limit;
    });
    return { items, ...(next && { cursor: Buffer.from(JSON.stringify(next)).toString("base64url") }) };
  }

  async function get(id: string) {
    const doc = await ctx.docs.get<RoutingDecision>(partition(dayOf(idTime(id))), keys.routingDecision(id));
    if (!doc) throw notFound("Routing decision");
    return doc.data;
  }

  /**
   * The last `days` × 24 hours up to now (start exclusive), the same rolling window the decision
   * list shows, not whole UTC days: at 00:05 "24 hours" still covers yesterday.
   * Costs are the ones stored with each call, added up by the usage totals'
   * rule (`tallyOf`): an estimate stays marked and a call with no price is
   * unpriced, not $0. A call is never re-priced at today's prices. A call
   * stored without a cost takes what the totals booked for it; when that was
   * not recorded, or it is not counted yet, it is reported as unknown or
   * pending, never given a price.
   */
  async function summary(raw?: string) {
    const days = Math.min(retention, Number(raw ?? 7));
    if (!Number.isSafeInteger(days) || days < 1) throw bad("Days must be a positive integer.");
    const now = ctx.now();
    const cached = summaries.get(days);
    if (cached && cached.expires > now) return cached.result;
    const from = now - days * DAY;
    const result: SummaryTotals = { days, from, to: now, turns: 0, decisions: 0, byTier: { simple: 0, standard: 0, complex: 0 }, byModel: [], fallbacks: 0, escalations: 0 };
    const turns = new Set<string>();
    const escalatedTurns = new Set<string>();
    /** Each scored turn's tier: that of its newest call, the first one the newest-first scan meets. */
    const tierOfTurn = new Map<string, ComplexityTier>();
    const models = new Map<string, { row: SummaryModel; tally: Tally }>();
    const later: RoutingDecision[] = [];
    const uncosted: RoutingDecision[] = [];
    let reachedStart = false;
    const next = await scan({ day: dayOf(now) }, dayOf(from), SUMMARY_READS, d => {
      // Newest first, so everything after this one is older still.
      if (idTime(d.id) <= from) return (reachedStart = true);
      result.decisions++;
      if (d.attempts.length > 1) result.fallbacks++;
      const turn = JSON.stringify([d.conversationId, d.botId, d.messageId ?? d.id]);
      if (d.messageId) turns.add(turn);
      if (d.assessment) {
        const { tier, previousTier } = d.assessment;
        if (!tierOfTurn.has(turn)) tierOfTurn.set(turn, tier);
        if (previousTier && COMPLEXITY_ORDER.indexOf(tier) > COMPLEXITY_ORDER.indexOf(previousTier)) escalatedTurns.add(turn);
      }
      // A cost that does not say whether it is an estimate is marked after the scan.
      if (d.costUsd === undefined && (d.inputTokens ?? 0) + (d.outputTokens ?? 0) > 0) uncosted.push(d);
      else if (d.costUsd !== undefined && d.costEstimated === undefined) later.push(d);
      else add(d);
      return false;
    });
    function add(d: RoutingDecision, booked?: Booked | "pending") {
      const key = JSON.stringify([d.chosen.provider, d.chosen.model]);
      const entry = models.get(key) ?? { row: { ...d.chosen, decisions: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, estimatedUsd: 0, unpricedRequests: 0, unpricedTokens: 0, unknownRequests: 0, pendingRequests: 0 }, tally: {} };
      if (entry.row.profileId !== d.chosen.profileId) delete entry.row.profileId;
      entry.row.decisions++;
      if (booked === undefined) entry.tally = plus(entry.tally, tallyOf(d, d.costEstimated === true));
      else if (typeof booked === "object") entry.tally = plus(entry.tally, booked);
      else {
        // Tokens only: what it cost is not known here.
        const { costNano: _c, estimatedNano: _e, unpricedRequests: _r, unpricedTokens: _t, ...usage } = tallyOf(d, false);
        entry.tally = plus(entry.tally, usage);
        if (booked === "unrecorded") entry.row.unknownRequests++;
        else entry.row.pendingRequests++;
      }
      models.set(key, entry);
    }
    for (const d of await Promise.all(later.map(usage.marked))) add(d);
    const books = uncosted.length ? await usage.booked(uncosted) : new Map<string, Booked>();
    for (const d of uncosted) add(d, books.get(d.id) ?? "pending");
    for (const tier of tierOfTurn.values()) result.byTier[tier]++;
    result.turns = turns.size;
    result.escalations = escalatedTurns.size;
    result.byModel = [...models.values()].map(({ row, tally }) => {
      const c = counters(tally);
      return { ...row, inputTokens: c.inputTokens, ...(c.cacheReadTokens ? { cacheReadTokens: c.cacheReadTokens } : {}), outputTokens: c.outputTokens,
        costUsd: c.costUsd, estimatedUsd: c.estimatedUsd, unpricedRequests: c.unpricedRequests, unpricedTokens: c.unpricedTokens };
    });
    const limited = next !== undefined && !reachedStart;
    if (limited) result.limited = true;
    const summary = { totals: result, limited };
    summaries.set(days, { expires: now + 5000, result: summary });
    return summary;
  }

  return { record, list, get, summary };
}
