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
  type ResolvedModels,
  type RoutingDecision,
  type TaskKind,
} from "@botyard/core";
import { HttpError, type AppContext } from "../../context.ts";
import { tierIndex } from "./complexity.ts";
import { demo as DEMO_CANDIDATE, providerAvailability } from "../models/directory.ts";
import { choiceOf, memberErrorSentence, type CallRecord, type Candidate } from "./router.ts";

/** Context window assumed for a model whose size is not known (pinned routing without the models service). */
export const DEFAULT_CONTEXT_TOKENS = 128_000;

export const isTiered = (task: TaskKind) => TIERED_TASKS.includes(task);

export interface Plan {
  policy?: ModelPolicy;
  candidates: Candidate[];
}

/** Today's routing: primary and fallbacks for answers, `cheap` (else primary) for light work. */
export async function pinnedCandidates(ctx: AppContext, bot: Bot | null, task: TaskKind, includeFallbacks = false): Promise<Candidate[]> {
  const routing = bot?.routing;
  let refs = routing ? [routing.primary, ...routing.fallbacks] : [];
  if (routing && !isTiered(task)) refs = includeFallbacks ? [...(routing.cheap ? [routing.cheap] : []), ...refs] : [routing.cheap ?? routing.primary];
  if ((!routing || includeFallbacks) && !refs.some(ref => ref.provider === DEMO_CANDIDATE.provider && ref.model === DEMO_CANDIDATE.model)) refs.push(DEMO_CANDIDATE);
  if (refs.some(ref => ref.model === DEMO_CANDIDATE.model)) refs = refs.filter((await providerAvailability(ctx)).permitsPin);
  return refs;
}

function dedupe(candidates: Candidate[]): Candidate[] {
  const out: Candidate[] = [];
  for (const candidate of candidates) if (!out.some((seen) => seen.provider === candidate.provider && seen.model === candidate.model)) out.push(candidate);
  return out;
}

/**
 * Orders per-tier lists: each tier's policy models in turn, then the last-resort entries.
 * When `pinsFirst` is true (`bot.routing.overridePolicy`), leading non-demo pinned candidates
 * stay ahead of policy models while any trailing last-resort entries (such as demo) remain last.
 */
export function stepUpOrder(lists: { tier: ComplexityTier; candidates: Candidate[] }[], options: { pinsFirst?: boolean } = {}): Candidate[] {
  const pinned: Candidate[] = [];
  const preferred: Candidate[] = [];
  const lastResort: Candidate[] = [];
  for (const { tier, candidates } of lists) {
    let sawProfile = false;
    for (const candidate of candidates) {
      if (candidate.profileId) {
        sawProfile = true;
        preferred.push({ ...candidate, tier });
      } else if (
        options.pinsFirst &&
        !sawProfile &&
        !(candidate.provider === DEMO_CANDIDATE.provider && candidate.model === DEMO_CANDIDATE.model)
      ) {
        pinned.push({ ...candidate, tier });
      } else {
        lastResort.push({ ...candidate, tier });
      }
    }
  }
  return dedupe([...pinned, ...preferred, ...lastResort]);
}

function noCandidates() {
  return new HttpError(503, "not_configured", memberErrorSentence("not_configured"));
}

/** Where one tier's candidates come from: the models service for a real turn, a chosen policy for a preview. */
export type Resolver = (task: TaskKind, tier: ComplexityTier) => Promise<ResolvedModels>;

/**
 * The plan a resolver gives: each tier from `tier` up (light tasks: `standard` only) in step-up order,
 * and a bot without a policy keeping its cheap model first for light work. May be empty.
 */
export async function planWith(bot: Pick<Bot, "routing"> | null, task: TaskKind, tier: ComplexityTier, resolve: Resolver): Promise<Plan> {
  const tiers = isTiered(task) ? COMPLEXITY_ORDER.slice(tierIndex(tier)) : (["standard"] as ComplexityTier[]);
  const resolved = await Promise.all(tiers.map(async (t) => ({ tier: t, result: await resolve(task, t) })));
  const policy = resolved[0]?.result.policy;
  let candidates = stepUpOrder(
    resolved.map(({ tier: t, result }) => ({ tier: t, candidates: result.candidates })),
    { pinsFirst: Boolean(bot?.routing?.overridePolicy) },
  );
  // Light work on a bot without a policy keeps using its cheap model first.
  const cheap = bot?.routing?.cheap;
  if (!policy && !isTiered(task) && cheap) {
    const preferred = candidates.find(candidate => candidate.provider === cheap.provider && candidate.model === cheap.model);
    if (preferred) candidates = dedupe([preferred, ...candidates]);
  }
  return policy ? { policy, candidates } : { candidates };
}

export async function planFor(ctx: AppContext, bot: Bot, task: TaskKind, tier: ComplexityTier): Promise<Plan> {
  const models = ctx.services.models;
  const fallback = async (): Promise<Plan> => {
    const candidates = await pinnedCandidates(ctx, bot, task);
    if (!candidates.length) throw noCandidates();
    return { candidates };
  };
  if (!models) return fallback();
  let plan: Plan;
  try {
    plan = await planWith(bot, task, tier, (t, level) => models.resolve(bot.id, t, level));
  } catch (error) {
    ctx.log("chat", "could not resolve models; using the bot's pinned routing", { botId: bot.id, task, error: String(error) });
    return fallback();
  }
  if (!plan.candidates.length) return { ...plan, ...(await fallback()) };
  return plan;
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

/** The smallest context window among candidates, the hard limit a prompt must fit in. */
export function smallestWindow(candidates: Candidate[]): number {
  return Math.min(...candidates.map((candidate) => candidate.contextTokens ?? DEFAULT_CONTEXT_TOKENS));
}

/**
 * The smallest working window among candidates, the size compaction is planned against.
 * Each candidate caps `workingTokens` at its own `contextTokens` and defaults to `contextTokens`.
 */
export function smallestWorkingWindow(candidates: Candidate[]): number {
  return Math.min(
    ...candidates.map((candidate) => {
      const context = candidate.contextTokens ?? DEFAULT_CONTEXT_TOKENS;
      return Math.min(candidate.workingTokens ?? context, context);
    }),
  );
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
  const cost = record.costUsd;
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
    ...(record.cacheReadTokens ? { cacheReadTokens: record.cacheReadTokens } : {}),
    ...(record.cacheWriteTokens ? { cacheWriteTokens: record.cacheWriteTokens } : {}),
    outputTokens: record.outputTokens,
    ...(cost !== undefined ? { costUsd: cost, costEstimated: record.costEstimated === true } : {}),
    contextTokens: record.contextTokens,
    ...(context.usedCheckpointId ? { usedCheckpointId: context.usedCheckpointId } : {}),
  };
}

/** How long a decision may take to store before it is given up on (it never blocks a turn either way). */
export const RECORD_TIMEOUT_MS = 5_000;

/**
 * Stores a decision in the background. The directory publishes the event after persistence.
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
      if (!stored) ctx.log("chat", "storing a routing decision timed out", { decisionId: decision.id });
    })
    .catch((error) => ctx.log("chat", "could not store a routing decision", { decisionId: decision.id, error: String(error) }))
    .finally(() => clearTimeout(timer));
}

// --- Previews ---------------------------------------------------------------------

export async function loadProfiles(ctx: AppContext, ids: Iterable<string>): Promise<Map<string, ModelProfile>> {
  const unique = [...new Set(ids)];
  const docs = await Promise.all(unique.map((id) => ctx.docs.get<ModelProfile>(keys.workspace, keys.modelProfile(id))));
  return new Map(docs.flatMap((doc) => (doc ? [[doc.data.id, doc.data] as const] : [])));
}
