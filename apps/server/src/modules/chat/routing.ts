/**
 * Which models a call may use, and the record of how it was routed.
 *
 * Candidates come from the `models` service (`ModelDirectory.resolve`) when it
 * is running, else from the bot's pinned routing. For tiered tasks the list
 * continues into the next tiers' candidates, so a tier that fails entirely
 * steps up; the last-resort entries (pinned routing or the demo model, which
 * carry no profile id) always come last.
 */
import {
  COMPLEXITY_ORDER,
  TIERED_TASKS,
  keys,
  type Bot,
  type ComplexityAssessment,
  type ComplexityTier,
  type ModelPolicy,
  type ModelProfile,
  type RoutingDecision,
  type TaskKind,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { tierIndex } from "./complexity.ts";
import { choiceOf, sameModel, type CallRecord, type Candidate } from "./router.ts";

export const DEMO_CANDIDATE: Candidate = { provider: "prv_demo", model: "demo" };
/** Context window assumed for a model whose size is not known (pinned routing without the models service). */
export const DEFAULT_CONTEXT_TOKENS = 128_000;

export const isTiered = (task: TaskKind) => TIERED_TASKS.includes(task);

export interface Plan {
  policy?: ModelPolicy;
  candidates: Candidate[];
}

/** Today's routing: primary and fallbacks for answers, `cheap` (else primary) for light work. */
export function pinnedCandidates(bot: Bot, task: TaskKind): Candidate[] {
  const routing = bot.routing;
  if (!routing) return [DEMO_CANDIDATE];
  if (!isTiered(task)) return [routing.cheap ?? routing.primary];
  return [routing.primary, ...routing.fallbacks];
}

function dedupe(candidates: Candidate[]): Candidate[] {
  const out: Candidate[] = [];
  for (const candidate of candidates) if (!out.some((seen) => sameModel(seen, candidate))) out.push(candidate);
  return out;
}

/** Orders per-tier lists: each tier's policy models in turn, then the last-resort entries. */
export function stepUpOrder(lists: { tier: ComplexityTier; candidates: Candidate[] }[]): Candidate[] {
  const preferred: Candidate[] = [];
  const lastResort: Candidate[] = [];
  for (const { tier, candidates } of lists) {
    for (const candidate of candidates) (candidate.profileId ? preferred : lastResort).push({ ...candidate, tier });
  }
  return dedupe([...preferred, ...lastResort]);
}

export async function planFor(ctx: AppContext, bot: Bot, task: TaskKind, tier: ComplexityTier): Promise<Plan> {
  const models = ctx.services.models;
  if (!models) return { candidates: pinnedCandidates(bot, task) };
  const tiers = isTiered(task) ? COMPLEXITY_ORDER.slice(tierIndex(tier)) : (["standard"] as ComplexityTier[]);
  let resolved;
  try {
    resolved = await Promise.all(tiers.map(async (t) => ({ tier: t, result: await models.resolve(bot.id, task, t) })));
  } catch (error) {
    ctx.log("chat", "could not resolve models; using the bot's pinned routing", { botId: bot.id, task, error: String(error) });
    return { candidates: pinnedCandidates(bot, task) };
  }
  const policy = resolved[0]?.result.policy;
  let candidates = stepUpOrder(resolved.map(({ tier: t, result }) => ({ tier: t, candidates: result.candidates })));
  // Light work on a bot without a policy keeps using its cheap model first.
  if (!policy && !isTiered(task) && bot.routing?.cheap) candidates = dedupe([bot.routing.cheap, ...candidates]);
  if (candidates.length === 0) candidates = pinnedCandidates(bot, task);
  return policy ? { policy, candidates } : { candidates };
}

export async function policyFor(ctx: AppContext, botId: string): Promise<ModelPolicy | undefined> {
  const models = ctx.services.models;
  if (!models) return undefined;
  try {
    return await models.policyForBot(botId);
  } catch (error) {
    ctx.log("chat", "could not read the bot's model policy", { botId, error: String(error) });
    return undefined;
  }
}

/** The smallest context window among candidates, the size every turn is planned against. */
export function smallestWindow(candidates: Candidate[]): number {
  return Math.min(...candidates.map((candidate) => candidate.contextTokens ?? DEFAULT_CONTEXT_TOKENS));
}

export function estimateCost(record: Pick<CallRecord, "costUsd" | "inputTokens" | "outputTokens" | "chosen">): number | undefined {
  if (record.costUsd !== undefined) return record.costUsd;
  const price = record.chosen?.price;
  if (!price) return undefined;
  return (record.inputTokens * price.inputPerMTok + record.outputTokens * price.outputPerMTok) / 1_000_000;
}

export interface DecisionContext {
  at: number;
  botId: string;
  conversationId: string;
  messageId?: string;
  userId?: string;
  policyId?: string;
  assessment?: ComplexityAssessment;
  usedCheckpointId?: string;
}

/** The decision for one model call, or null when no model was even tried (aborted first). */
export function decisionFrom(record: CallRecord, context: DecisionContext): RoutingDecision | null {
  const chosen = record.chosen ?? record.attempts.at(-1);
  if (!chosen) return null;
  const cost = estimateCost(record);
  return {
    id: record.id,
    at: context.at,
    task: record.task,
    botId: context.botId,
    conversationId: context.conversationId,
    ...(context.messageId ? { messageId: context.messageId } : {}),
    ...(context.userId ? { userId: context.userId } : {}),
    ...(context.policyId ? { policyId: context.policyId } : {}),
    ...(context.assessment && isTiered(record.task) ? { assessment: context.assessment } : {}),
    chosen: choiceOf(chosen),
    attempts: record.attempts.map((attempt) => ({ ...choiceOf(attempt), ok: attempt.ok, ...(attempt.error ? { error: attempt.error } : {}), ...(attempt.ms !== undefined ? { ms: attempt.ms } : {}) })),
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    ...(cost !== undefined ? { costUsd: cost } : {}),
    contextTokens: record.contextTokens,
    ...(context.usedCheckpointId ? { usedCheckpointId: context.usedCheckpointId } : {}),
  };
}

/** How long a decision may take to store before it is given up on (it never blocks a turn either way). */
export const RECORD_TIMEOUT_MS = 5_000;

/**
 * Stores a decision in the background and then publishes `routing.decision`.
 * Returns the work so the caller can track it; it never rejects.
 */
export function recordDecision(ctx: AppContext, decision: RoutingDecision): Promise<void> {
  const models = ctx.services.models;
  if (!models) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), RECORD_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve().then(() => models.record(decision)).then(() => true as const), timeout])
    .then((stored) => {
      if (stored) ctx.events.publish({ type: "routing.decision", decisionId: decision.id });
      else ctx.log("chat", "storing a routing decision timed out", { decisionId: decision.id });
    })
    .catch((error) => ctx.log("chat", "could not store a routing decision", { decisionId: decision.id, error: String(error) }))
    .finally(() => clearTimeout(timer));
}

// --- Policy resolution for previews ----------------------------------------------

/** Tiers in the order a policy looks for models: the tier itself, then higher ones, then lower ones. */
function nearestTiers(tier: ComplexityTier): ComplexityTier[] {
  const at = tierIndex(tier);
  return [tier, ...COMPLEXITY_ORDER.slice(at + 1), ...COMPLEXITY_ORDER.slice(0, at).reverse()];
}

/** A policy's candidates for (task, tier), following the rules documented on `ModelPolicy.tasks`. */
export function policyCandidates(policy: ModelPolicy, task: TaskKind, tier: ComplexityTier, profiles: Map<string, ModelProfile>): Candidate[] {
  const route = policy.tasks[task] ?? policy.tasks.chat;
  if (!route) return [];
  for (const t of isTiered(task) ? nearestTiers(tier) : ["standard"] as const) {
    const enabled = route[t].map((id) => profiles.get(id)).filter((profile): profile is ModelProfile => Boolean(profile?.enabled));
    if (enabled.length) {
      return enabled.map((profile) => ({
        profileId: profile.id,
        provider: profile.provider,
        model: profile.model,
        contextTokens: profile.contextTokens,
        ...(profile.price ? { price: profile.price } : {}),
      }));
    }
  }
  return [];
}

export async function loadProfiles(ctx: AppContext, ids: Iterable<string>): Promise<Map<string, ModelProfile>> {
  const unique = [...new Set(ids)];
  const docs = await Promise.all(unique.map((id) => ctx.docs.get<ModelProfile>(keys.workspace, keys.modelProfile(id))));
  return new Map(docs.flatMap((doc) => (doc ? [[doc.data.id, doc.data] as const] : [])));
}
