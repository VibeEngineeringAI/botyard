import {
  COMPLEXITY_ORDER, keys, listPrice, TIERED_TASKS, type Bot, type ComplexityTier, type ModelDirectory, type ModelPolicy,
  type ModelProfile, type ModelRef, type ResolvedModels, type TaskKind,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { providersFor } from "../bots/provider-store.ts";
import type { Catalog } from "./catalog.ts";

const tiers: Record<ComplexityTier, ComplexityTier[]> = {
  simple: ["simple", "standard", "complex"], standard: ["standard", "complex", "simple"], complex: ["complex", "standard", "simple"],
};
const supports = { tools: true, images: false, reasoning: false };
export const demo = { provider: "prv_demo", model: "demo" };
export type BotRouting = Pick<Bot, "modelPolicyId" | "routing">;
type Candidate = ResolvedModels["candidates"][number];
type Snapshot = { profiles: Map<string, ModelProfile>; policies: Map<string, ModelPolicy>; defaultId?: string; version: number };

export async function providerAvailability(ctx: AppContext) {
  const { demoOnly, kindOf } = await providersFor(ctx);
  return {
    demoOnly,
    kindOf,
    permitsPin(ref: ModelRef) {
      const kind = kindOf(ref.provider);
      return demoOnly || ref.model !== demo.model || (kind !== undefined && kind !== "mock");
    },
  };
}

export type Availability = Awaited<ReturnType<typeof providerAvailability>>;

/**
 * The task's own entry, else `chat`'s. An entry with no profile in the lists the task reads (all three
 * tiers, or `standard` for light work) counts as no entry, as the policy editor shows and saves it.
 */
export function taskRoute(policy: ModelPolicy | undefined, task: TaskKind) {
  const own = policy?.tasks[task];
  const levels = TIERED_TASKS.includes(task) ? COMPLEXITY_ORDER : (["standard"] as const);
  // Stored policies may predate a tier's list, so a missing one counts as empty.
  return own && levels.some(level => own[level]?.length) ? own : policy?.tasks.chat;
}

/**
 * Models to try for (task, tier): the policy's, then the bot's pinned routing, then the demo model in
 * a demo-only workspace. A bot whose routing has `overridePolicy` puts its pins first and keeps the
 * policy's models as their fallback. The one rule both real turns and policy previews follow.
 */
export function routeCandidates(profiles: ReadonlyMap<string, ModelProfile>, policy: ModelPolicy | undefined, bot: BotRouting | undefined, task: TaskKind, tier: ComplexityTier, availability: Availability) {
  const result: Candidate[] = [];
  const seen = new Set<string>();
  function append(ref: ModelRef, profile?: ModelProfile) {
    const key = JSON.stringify([ref.provider, ref.model]);
    if (seen.has(key)) return;
    seen.add(key);
    const isDemo = ref.provider === demo.provider && ref.model === demo.model;
    result.push({
      provider: ref.provider,
      model: ref.model,
      ...(profile && { profileId: profile.id }),
      contextTokens: profile?.contextTokens ?? 128_000,
      ...(profile?.workingTokens !== undefined ? { workingTokens: profile.workingTokens } : {}),
      supports: profile?.supports ?? supports,
      // The profile's own price, else the provider's published one, else none: the cost is then unknown.
      price: profile?.price ?? (isDemo ? { inputPerMTok: 0, outputPerMTok: 0 } : listPrice(availability.kindOf(ref.provider), ref.model)),
    });
  }
  const route = taskRoute(policy, task);
  const light = !TIERED_TASKS.includes(task);
  const fromPolicy: ModelProfile[] = [];
  if (route) {
    for (const level of light ? ["standard"] as const : tiers[tier]) {
      for (const id of route[level] ?? []) {
        const profile = profiles.get(id);
        if (profile?.enabled) fromPolicy.push(profile);
      }
      if (fromPolicy.length) break;
    }
  }
  const routing = bot?.routing;
  const pinsFirst = routing?.overridePolicy === true;
  if (!pinsFirst) for (const profile of fromPolicy) append(profile, profile);
  if (routing) {
    // With no model from a policy, the bot's pinned routing IS its configuration and is used as written,
    // a pinned demo model included (seeded bots keep answering after an admin adds a first provider).
    // Alongside a policy's models a demo pin is dropped once the workspace has a real provider: failed
    // real models must not be papered over with a canned demo reply. Without `overridePolicy` the pins
    // are the policy's last resort; with it they go first and the policy's models follow.
    const withPolicy = fromPolicy.length > 0;
    const pin = (ref: ModelRef) => {
      if (withPolicy && !availability.permitsPin(ref)) return;
      // A pin the policy also lists keeps that profile's context size, capabilities and price.
      append(ref, fromPolicy.find(p => p.provider === ref.provider && p.model === ref.model));
    };
    if (light && routing.cheap) pin(routing.cheap);
    pin(routing.primary);
    for (const ref of routing.fallbacks ?? []) pin(ref);
  }
  if (pinsFirst) for (const profile of fromPolicy) append(profile, profile);
  if (availability.demoOnly) append(demo);
  return result;
}

export function directory(ctx: AppContext, catalog: Catalog, record: ModelDirectory["record"]): ModelDirectory {
  let cached: Snapshot | undefined;
  let refresh: Promise<Snapshot> | undefined;
  let until = 0;
  const bots = new Map<string, { until: number; value: Promise<BotRouting | undefined> }>();
  ctx.onShutdown(ctx.events.subscribe(event => {
    if (event.type === "models.changed") {
      cached = undefined;
      refresh = undefined;
    }
    if (event.type === "bot.changed") bots.delete(event.botId);
  }));

  async function load(): Promise<Snapshot> {
    const pointer = await catalog.pointer();
    const version = pointer?.version ?? 0;
    const mayNeedSeed = ctx.config.env.BOTYARD_SEED !== "off" && !cached?.profiles.size;
    if (cached?.version === version && !mayNeedSeed) return cached;
    const [profiles, policies] = await Promise.all([catalog.profiles(), catalog.policies()]);
    if (!profiles.length || pointer?.data.seedAfter) await catalog.seed();
    // A remote transaction may land between the two prefix queries.
    if (((await catalog.pointer())?.version ?? 0) !== version) return load();
    return {
      profiles: new Map(profiles.map(p => [p.data.id, p.data])),
      policies: new Map(policies.map(p => [p.data.id, p.data])),
      version,
      defaultId: pointer?.data.id,
    };
  }

  async function snapshot(): Promise<Snapshot> {
    if (cached && ctx.now() < until) return cached;
    if (refresh) return refresh;
    // An event can invalidate these reads while they are in flight (including lazy seeding).
    const pending: Promise<Snapshot> = load().then(async value => {
      if (refresh !== pending) return snapshot();
      cached = value;
      until = ctx.now() + 2000;
      return value;
    }).finally(() => {
      if (refresh === pending) refresh = undefined;
    });
    refresh = pending;
    return pending;
  }

  function readBot(id: string) {
    const old = bots.get(id);
    const now = ctx.now();
    if (old && now < old.until) return old.value;
    if (bots.size >= 2048) bots.delete(bots.keys().next().value!);
    const value = ctx.docs.get<Bot>(keys.workspace, keys.bot(id)).then(doc =>
      doc ? { modelPolicyId: doc.data.modelPolicyId, routing: doc.data.routing } : undefined);
    bots.set(id, { value, until: now + 2000 });
    void value.catch(() => { if (bots.get(id)?.value === value) bots.delete(id); });
    return value;
  }

  async function context(id: string) {
    const [data, bot] = await Promise.all([snapshot(), readBot(id)]);
    const policy = data.policies.get(bot?.modelPolicyId ?? "") ?? data.policies.get(data.defaultId ?? "");
    return { data, policy, bot };
  }
  return {
    async policyForBot(id) { return structuredClone((await context(id)).policy); },
    async resolve(id, task, tier) {
      const { data, policy, bot } = await context(id);
      return structuredClone({ policy, candidates: routeCandidates(data.profiles, policy, bot, task, tier, await providerAvailability(ctx)) });
    },
    record,
  };
}
