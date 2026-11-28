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
  ModelPolicy,
  PolicyPreviewInput,
  keys,
  type TaskKind,
  type Conversation,
  type PolicyPreview,
} from "@botyard/core";
import { notFound, type AppContext } from "../../context.ts";
import { requireAdmin } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { providerAvailability, routeCandidates } from "../models/directory.ts";
import { assess, conversationState, extractSignals, scoreSignals, wantsJudge, type ComplexityHistory } from "./complexity.ts";
import type { ChatEngine } from "./engine.ts";
import { choiceOf } from "./router.ts";
import { isTiered, loadProfiles, pinnedCandidates, planWith } from "./routing.ts";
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

    // The same rule a real turn follows (`planFor` over the directory), with this policy in place of the bot's.
    const profileIds = Object.values(policy.tasks).flatMap(route => [...route.simple, ...route.standard, ...route.complex]);
    const [profiles, availability] = await Promise.all([loadProfiles(ctx, profileIds), providerAvailability(ctx)]);
    async function candidatesFor(task: TaskKind, tier: ComplexityTier) {
      const plan = await planWith(bot, task, tier, async (t, level) => ({ policy, candidates: routeCandidates(profiles, policy, bot ?? undefined, t, level, availability) }));
      // As `planFor`: with nothing at all, the bot's pinned routing as a last resort (empty means the turn fails).
      return plan.candidates.length ? plan.candidates : pinnedCandidates(ctx, bot, task);
    }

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
    // Light work is never assessed on a real turn (it always uses `standard`), so it never asks the judge here either.
    if (bot && isTiered(input.task) && !pinned && settings.enabled && input.text.trim()) {
      // Asked without recording a decision: a preview stores nothing.
      if (wantsJudge(scoreSignals(signals).score, settings, input.text)) {
        const candidates = await candidatesFor("classify", "standard");
        if (candidates.length) judgeScore = await engine.judge(bot, conversation?.id ?? "preview", input.text, undefined, false, { policy, candidates });
      }
    }
    const state = conversationState(conversation, bot?.id);
    const { assessment } = assess({ signals, settings, ...(state ? { state } : {}), ...(pinned ? { pinned } : {}), ...(judgeScore !== undefined ? { judgeScore } : {}) });

    const candidates = (await candidatesFor(input.task, assessment.tier)).map(choiceOf);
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
