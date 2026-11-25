/**
 * Admin routes that need the chat module's assessment code:
 *   POST /api/models/policies/:id/preview   what a policy would pick for a text (stores nothing)
 *   PUT  /api/conversations/:id/tier        pin or unpin a conversation's complexity tier (metadata only)
 * The central middleware already limits both to admins; the handlers check again.
 */
import type { Hono } from "hono";
import { z } from "zod";
import {
  ComplexityTier,
  COMPLEXITY_ORDER,
  ModelPolicy,
  PolicyPreviewInput,
  keys,
  type Conversation,
  type PolicyPreview,
} from "@botyard/core";
import { notFound, type AppContext } from "../../context.ts";
import { requireAdmin } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { assess, extractSignals, scoreSignals, tierIndex, wantsJudge, type ComplexityHistory } from "./complexity.ts";
import type { ChatEngine } from "./engine.ts";
import { choiceOf } from "./router.ts";
import { isTiered, loadProfiles, pinnedCandidates, policyCandidates, stepUpOrder, DEMO_CANDIDATE } from "./routing.ts";
import { changeConversation, getBot, getConversation, recentMessages } from "./store.ts";

const TierInput = z.object({ tier: ComplexityTier.nullable() });

export function adminRoutes(app: Hono, ctx: AppContext, engine: ChatEngine): void {
  app.post("/api/models/policies/:id/preview", async (c) => {
    requireAdmin(c);
    const input = await readJson(c, PolicyPreviewInput);
    const doc = await ctx.docs.get<ModelPolicy>(keys.workspace, keys.modelPolicy(c.req.param("id")));
    if (!doc) throw notFound("Policy");
    const policy = ModelPolicy.parse(doc.data);
    const bot = input.botId ? await getBot(ctx, input.botId) : null;
    if (input.botId && !bot) throw notFound("Bot");
    // The conversation is read for signals only (counts and flags); its text never leaves this handler.
    const conversation: Conversation | null = input.conversationId ? await getConversation(ctx, input.conversationId) : null;
    if (input.conversationId && !conversation) throw notFound("Conversation");

    const settings = policy.complexity;
    const recent = conversation ? await recentMessages(ctx, conversation.id, Math.max(settings.recentTurns, 1)) : [];
    const ownerId = conversation?.ownerId;
    const history = bot && ownerId && settings.recentConversations > 0
      ? (await ctx.docs.get<ComplexityHistory>(keys.workspace, keys.complexityHistory(ownerId, bot.id)))?.data
      : undefined;
    const request = { parts: [{ type: "text", text: input.text }] };
    const signals = extractSignals({ request, recent, ...(history ? { history } : {}), conversationId: conversation?.id ?? "", settings });
    const pinned = conversation?.pinnedTier ?? bot?.pinnedTier;
    let judgeScore: number | undefined;
    if (bot && !pinned && settings.enabled && input.text.trim()) {
      const { basedOn: _basedOn, ...plain } = signals;
      // Asked without recording a decision: a preview stores nothing.
      if (wantsJudge(scoreSignals(plain).score, settings)) judgeScore = await engine.judge(bot, conversation?.id ?? "preview", input.text, undefined, false);
    }
    const state = conversation?.complexity ? { tier: conversation.complexity.tier, lowerStreak: conversation.complexity.lowerStreak ?? 0 } : undefined;
    const { assessment } = assess({ signals, settings, ...(state ? { state } : {}), ...(pinned ? { pinned } : {}), ...(judgeScore !== undefined ? { judgeScore } : {}) });

    const profileIds = Object.values(policy.tasks).flatMap((route) => (route ? [...route.simple, ...route.standard, ...route.complex] : []));
    const profiles = await loadProfiles(ctx, profileIds);
    const tiers = isTiered(input.task) ? COMPLEXITY_ORDER.slice(tierIndex(assessment.tier)) : (["standard"] as const);
    const ordered = stepUpOrder(tiers.map((tier) => ({ tier, candidates: policyCandidates(policy, input.task, tier, profiles) })));
    const lastResort = bot ? pinnedCandidates(bot, input.task) : [DEMO_CANDIDATE];
    const candidates = stepUpOrder([{ tier: assessment.tier, candidates: [...ordered, ...lastResort] }]).map(choiceOf);
    const preview: PolicyPreview = { assessment, candidates };
    return c.json(preview);
  });

  app.put("/api/conversations/:id/tier", async (c) => {
    requireAdmin(c);
    const { tier } = await readJson(c, TierInput);
    const id = c.req.param("id");
    await changeConversation(ctx, id, (current) => {
      const { pinnedTier: _old, ...rest } = current;
      return tier ? { ...rest, pinnedTier: tier, updatedAt: ctx.now() } : { ...rest, updatedAt: ctx.now() };
    });
    return c.json({ ok: true });
  });
}
