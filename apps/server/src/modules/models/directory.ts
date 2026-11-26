import {
  keys, listPrice, TIERED_TASKS, type Bot, type ComplexityTier, type ModelDirectory, type ModelPolicy,
  type ModelProfile, type Provider, type ModelRef, type ResolvedModels, type TaskKind,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import type { Catalog } from "./catalog.ts";

const tiers: Record<ComplexityTier, ComplexityTier[]> = {
  simple: ["simple", "standard", "complex"], standard: ["standard", "complex", "simple"], complex: ["complex", "standard", "simple"],
};
const supports = { tools: true, images: false, reasoning: false };
export const demo = { provider: "prv_demo", model: "demo" };
type BotRouting = Pick<Bot, "modelPolicyId" | "routing">;
type Candidate = ResolvedModels["candidates"][number];
type Snapshot = { profiles: Map<string, ModelProfile>; policies: Map<string, ModelPolicy>; defaultId?: string; version: number };

export async function providerAvailability(ctx: AppContext) {
  const providers = await queryAll<Pick<Provider, "id" | "kind">>(ctx.docs, keys.workspace, { prefix: keys.provider("") });
  const real = new Set(providers.filter(p => p.data.kind !== "mock").map(p => p.data.id));
  const kinds = new Map(providers.map(p => [p.data.id, p.data.kind]));
  return {
    demoOnly: real.size === 0,
    kindOf: (providerId: string) => kinds.get(providerId),
    permitsPin(ref: ModelRef) {
      return real.size === 0 || ref.model !== demo.model || real.has(ref.provider);
    },
  };
}

function candidates(snapshot: Snapshot, policy: ModelPolicy | undefined, bot: BotRouting | undefined, task: TaskKind, tier: ComplexityTier, availability: Awaited<ReturnType<typeof providerAvailability>>) {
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
      supports: profile?.supports ?? supports,
      // The profile's own price, else the provider's published one, else none: the cost is then unknown.
      price: profile?.price ?? (isDemo ? { inputPerMTok: 0, outputPerMTok: 0 } : listPrice(availability.kindOf(ref.provider), ref.model)),
    });
  }
  const route = policy?.tasks[task] ?? policy?.tasks.chat;
  const light = !TIERED_TASKS.includes(task);
  if (route) {
    for (const level of light ? ["standard"] as const : tiers[tier]) {
      for (const id of route[level]) {
        const profile = snapshot.profiles.get(id);
        if (profile?.enabled) append(profile, profile);
      }
      if (result.length) break;
    }
  }
  if (bot?.routing) {
    // With no model from a policy, the bot's pinned routing IS its configuration and is used as written,
    // a pinned demo model included (seeded bots keep answering after an admin adds a first provider).
    // Behind a policy the pins are a last resort, and there a demo pin is dropped once the workspace has
    // a real provider: failed real models must not be papered over with a canned demo reply.
    const behindPolicy = result.length > 0;
    const pin = (ref: ModelRef) => {
      if (behindPolicy && !availability.permitsPin(ref)) return;
      append(ref);
    };
    if (light && bot.routing.cheap) pin(bot.routing.cheap);
    pin(bot.routing.primary);
    for (const ref of bot.routing.fallbacks ?? []) pin(ref);
  }
  if (availability.demoOnly) append(demo);
  return result;
}

export function directory(ctx: AppContext, catalog: Catalog, record: ModelDirectory["record"]): ModelDirectory {
  let cached: Snapshot | undefined;
  let refresh: Promise<Snapshot> | undefined;
  let until = 0;
  let demoEligibility: { until: number; value: ReturnType<typeof providerAvailability> } | undefined;
  const bots = new Map<string, { until: number; value: Promise<BotRouting | undefined> }>();
  ctx.onShutdown(ctx.events.subscribe(event => {
    if (event.type === "models.changed") {
      until = 0;
      refresh = undefined;
    }
    if (event.type === "bot.changed") bots.delete(event.botId);
  }));

  async function load(): Promise<Snapshot> {
    if (!cached?.profiles.size) await catalog.seed();
    const pointer = await catalog.pointer();
    const version = pointer?.version ?? 0;
    if (cached?.version === version) return cached;
    const [profiles, policies] = await Promise.all([catalog.profiles(), catalog.policies()]);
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
      if (!demoEligibility || ctx.now() >= demoEligibility.until) {
        const value = providerAvailability(ctx);
        demoEligibility = { value, until: ctx.now() + 2000 };
        // Provider creation does not invalidate the model catalog. Recheck a
        // demo-only workspace on the next call so adding a provider takes effect immediately.
        const clear = () => { if (demoEligibility?.value === value) demoEligibility = undefined; };
        void value.then(availability => { if (availability.demoOnly) clear(); }, clear);
      }
      return structuredClone({ policy, candidates: candidates(data, policy, bot, task, tier, await demoEligibility.value) });
    },
    record,
  };
}
