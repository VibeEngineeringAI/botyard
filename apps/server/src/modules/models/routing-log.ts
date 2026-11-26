import { COMPLEXITY_ORDER, idTime, keys, RoutingDecision, type RoutingSummary } from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../../context.ts";

const attemptErrors = new Set(["rate_limited", "auth", "timeout", "unavailable", "bad_request", "empty", "not_configured", "aborted", "error"]);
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

export function routingLog(ctx: AppContext) {
  const configured = Number(ctx.config.env.BOTYARD_ROUTING_RETENTION_DAYS);
  const retention = Number.isSafeInteger(configured) && configured > 0 ? configured : 30;
  const summaries = new Map<number, { expires: number; day: number; result: { totals: RoutingSummary; limited: boolean } }>();
  ctx.onShutdown(ctx.events.subscribe(e => { if (e.type === "routing.decision") summaries.clear(); }));

  async function record(input: RoutingDecision) {
    try {
      const parsed = RoutingDecision.safeParse(input);
      if (!parsed.success) {
        const path = parsed.error.issues[0]?.path;
        ctx.log("models", path?.[0] === "attempts" && path.at(-1) === "error"
          ? "Dropped a routing decision with an invalid attempt error." : "Dropped an invalid routing decision.");
        return;
      }
      const decision = parsed.data;
      for (const attempt of decision.attempts) {
        if (attempt.error !== undefined && !attemptErrors.has(attempt.error)) attempt.error = "error";
      }
      await ctx.docs.put(partition(dayOf(idTime(decision.id))), keys.routingDecision(decision.id), decision,
        { condition: "absent", expiresAt: decision.at + retention * DAY });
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
    const items: RoutingDecision[] = [];
    const next = await scan(start(query.cursor, today), dayOf(ctx.now() - retention * DAY), PAGE_READS, d => {
      if ((!query.botId || d.botId === query.botId) && (!query.tier || d.assessment?.tier === query.tier) &&
          (!query.profileId || d.chosen.profileId === query.profileId) && (!query.task || d.task === query.task) &&
          (!query.conversationId || d.conversationId === query.conversationId)) items.push(d);
      return items.length === limit;
    });
    return { items, ...(next && { cursor: Buffer.from(JSON.stringify(next)).toString("base64url") }) };
  }

  async function get(id: string) {
    const doc = await ctx.docs.get<RoutingDecision>(partition(dayOf(idTime(id))), keys.routingDecision(id));
    if (!doc) throw notFound("Routing decision");
    return doc.data;
  }

  async function summary(raw?: string) {
    const days = Math.min(retention, Number(raw ?? 7));
    if (!Number.isSafeInteger(days) || days < 1) throw bad("Days must be a positive integer.");
    const now = ctx.now();
    const today = dayOf(now);
    const cached = summaries.get(days);
    if (cached && cached.day === today && cached.expires > now) return cached.result;
    const result: RoutingSummary & { turns: number } = { days, turns: 0, decisions: 0, byTier: { simple: 0, standard: 0, complex: 0 }, byModel: [], fallbacks: 0, escalations: 0 };
    const turns = new Set<string>();
    const escalatedTurns = new Set<string>();
    const models = new Map<string, RoutingSummary["byModel"][number]>();
    const next = await scan({ day: today }, today - days + 1, SUMMARY_READS, d => {
      result.decisions++;
      if (d.attempts.length > 1) result.fallbacks++;
      if (d.messageId) turns.add(JSON.stringify([d.conversationId, d.botId, d.messageId]));
      if (d.assessment) {
        const { tier, previousTier } = d.assessment;
        result.byTier[tier]++;
        if (previousTier && COMPLEXITY_ORDER.indexOf(tier) > COMPLEXITY_ORDER.indexOf(previousTier)) escalatedTurns.add(JSON.stringify([d.conversationId, d.botId, d.messageId ?? d.id]));
      }
      const key = JSON.stringify([d.chosen.provider, d.chosen.model]);
      const row = models.get(key) ?? { ...d.chosen, decisions: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
      if (row.profileId !== d.chosen.profileId) delete row.profileId;
      row.decisions++;
      row.inputTokens += d.inputTokens ?? 0;
      if (d.cacheReadTokens) row.cacheReadTokens = (row.cacheReadTokens ?? 0) + d.cacheReadTokens;
      row.outputTokens += d.outputTokens ?? 0;
      row.costUsd += d.costUsd ?? 0;
      models.set(key, row);
      return false;
    });
    result.turns = turns.size;
    result.escalations = escalatedTurns.size;
    result.byModel = [...models.values()];
    const summary = { totals: result, limited: next !== undefined };
    summaries.set(days, { day: today, expires: now + 5000, result: summary });
    return summary;
  }
  return { record, list, get, summary };
}
