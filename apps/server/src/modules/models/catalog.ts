import {
  buildTasksFromSimpleSlots, CompactionSettings, ComplexitySettings, ReviewSettings, COMPLEXITY_ORDER, keys, ModelPolicy, ModelProfile,
  newId, OPENROUTER_AUTO, providerPresetFor, TIERED_TASKS, TaskKind, uniquePresetSpecs, type Bot, type Doc, type ModelPolicyInput,
  type ModelPolicyPatch, type ModelProfileInput, type ModelProfilePatch, type ModelTier, type PresetModelSpec, type Provider,
  type ProviderModel, type QuickSetupInput, type QuickSetupResult, type TransactOp,
} from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import { listProviderModels, ProviderFailure } from "../bots/providers.ts";
import { changeWorkspace } from "../bots/workspace.ts";

type Pointer = { id?: string; seedAfter?: string };
type Mutation<T> = { ops: TransactOp[]; result: T; defaultId?: string; seedAfter?: string | null };
const ws = keys.workspace;

function put(sk: string, data: object, current?: Doc<unknown>): TransactOp {
  return { type: "put", sk, data, condition: current ? { version: current.version } : "absent" };
}

function remove(doc: Doc<unknown>): TransactOp {
  return { type: "delete", sk: doc.sk, condition: { version: doc.version } };
}

/**
 * `updatedAt` doubles as the policy's version for `ifUpdatedAt`, so it must
 * move forward on every write even when two writes land in the same
 * millisecond or a server's clock lags behind the one that wrote last.
 */
const nextVersion = (now: number, old?: { updatedAt: number }) => Math.max(now, old ? old.updatedAt + 1 : now);

function invalid(message: string): never {
  throw new HttpError(400, "invalid_request", message);
}

/** Profiles one seed transaction may create: 25 ops less the revision, pointer and policy puts. */
const SEED_PROFILES_PER_BATCH = 20;
type Slot = "fast" | "standard" | "complex";
const SLOTS: readonly Slot[] = ["fast", "standard", "complex"];
const SLOT_TIER: Record<Slot, ModelTier> = { fast: "small", standard: "medium", complex: "large" };

/** "Claude Haiku 5.5 (Anthropic)", within the profile label limit. */
function presetLabel(spec: PresetModelSpec, provider: Provider) {
  return `${spec.label} (${provider.name})`.slice(0, 80);
}

/** A profile for a preset spec on a provider; `roles` are the simple-policy slots it fills. */
function presetProfile(spec: PresetModelSpec, provider: Provider, now: number) {
  return ModelProfile.parse({
    createdAt: now, updatedAt: now, id: newId("mpf", now), provider: provider.id, label: presetLabel(spec, provider),
    model: spec.model, tier: spec.tier, contextTokens: spec.contextTokens,
    ...(spec.workingTokens !== undefined ? { workingTokens: spec.workingTokens } : {}),
    supports: spec.supports,
  });
}

/**
 * A model's spec from the provider's live list. A recommended model keeps its preset capabilities, because the preset
 * leaves reasoning off on purpose for fast models. The listed output limit is not saved: a profile's `maxOutputTokens`
 * is what every call asks for, and asking for a model's full limit can be refused on an account with little credit.
 */
function specFromListed(model: string, tier: ModelTier, listed: ProviderModel, fallback?: PresetModelSpec): PresetModelSpec {
  const contextTokens = listed.contextLength !== undefined && listed.contextLength >= 1000
    ? listed.contextLength
    : (fallback?.contextTokens ?? 128_000);
  const workingTokens = listed.workingTokens !== undefined
    ? Math.min(listed.workingTokens, contextTokens)
    : fallback?.workingTokens !== undefined
      ? Math.min(fallback.workingTokens, contextTokens)
      : undefined;
  return {
    model,
    label: fallback?.label ?? listed.name ?? model,
    tier: fallback?.tier ?? tier,
    contextTokens,
    ...(workingTokens !== undefined ? { workingTokens } : {}),
    supports: {
      tools: fallback?.supports.tools ?? listed.supports?.tools ?? true,
      images: fallback?.supports.images ?? listed.supports?.images ?? false,
      reasoning: fallback?.supports.reasoning ?? listed.supports?.reasoning ?? false,
    },
  };
}

const CLEARABLE_PROFILE_FIELDS = ["price", "maxOutputTokens", "workingTokens", "effort"] as const;

export function catalog(ctx: AppContext) {
  const pointer = () => ctx.docs.get<Pointer>(ws, keys.defaultModelPolicy);
  const profiles = () => queryAll<ModelProfile>(ctx.docs, ws, { prefix: keys.modelProfile("") });
  const policies = () => queryAll<ModelPolicy>(ctx.docs, ws, { prefix: keys.modelPolicy("") });

  async function get<T>(sk: string, name: string) {
    const doc = await ctx.docs.get<T>(ws, sk);
    if (!doc) throw notFound(name);
    return doc;
  }

  // The pointer's version doubles as the catalog revision, including before the first policy.
  async function mutate<T>(prepare: (defaultId?: string, seedAfter?: string) => Promise<Mutation<T>>) {
    const outcome = await changeWorkspace(ctx, async () => {
      const current = await pointer();
      const change = await prepare(current?.data.id, current?.data.seedAfter);
      const changed = change.ops.length > 0 || change.seedAfter !== undefined;
      if (changed) {
        const id = change.defaultId ?? current?.data.id;
        const seedAfter = change.seedAfter === undefined ? current?.data.seedAfter : change.seedAfter;
        change.ops.push(put(keys.defaultModelPolicy, { ...(id && { id }), ...(seedAfter && { seedAfter }) }, current ?? undefined));
      }
      return { ops: change.ops, result: { changed, value: change.result } };
    });
    if (outcome.changed) ctx.events.publish({ type: "models.changed" });
    return outcome.value;
  }

  async function saveProfile(input: ModelProfileInput | ModelProfilePatch, id?: string) {
    return mutate(async () => {
      const old = id ? await get<ModelProfile>(keys.modelProfile(id), "Model profile") : undefined;
      const now = ctx.now();
      // A patch with null removes these optional settings.
      const merged: Record<string, unknown> = { createdAt: now, id: id ?? newId("mpf", now), ...old?.data, ...input, updatedAt: now };
      for (const field of CLEARABLE_PROFILE_FIELDS) {
        if (merged[field] === null) delete merged[field];
      }
      const profile = ModelProfile.parse(merged);
      if (profile.workingTokens !== undefined && profile.workingTokens > profile.contextTokens) {
        invalid("Working tokens cannot be larger than the model's context window.");
      }
      const provider = await ctx.docs.get(ws, keys.provider(profile.provider));
      if (!provider) invalid(`Provider ${profile.provider} does not exist.`);
      return {
        ops: [put(keys.modelProfile(profile.id), profile, old), { type: "check", sk: provider.sk, condition: { version: provider.version } }],
        result: profile,
      };
    });
  }

  /** `ifUpdatedAt`: refuse with 412 unless the stored policy is still that version (the put below is conditioned on it). */
  async function savePolicy(input: ModelPolicyInput | ModelPolicyPatch, id?: string, ifUpdatedAt?: number) {
    return mutate(async defaultId => {
      const old = id ? await get<ModelPolicy>(keys.modelPolicy(id), "Model policy") : undefined;
      if (old && ifUpdatedAt !== undefined && old.data.updatedAt !== ifUpdatedAt) {
        throw new HttpError(412, "precondition_failed", "Someone else changed this policy since you opened it.");
      }
      const now = ctx.now();
      const policy = ModelPolicy.parse({
        createdAt: now, id: id ?? newId("mpl", now), complexity: ComplexitySettings.parse({}),
        compaction: CompactionSettings.parse({}), review: ReviewSettings.parse({}), ...old?.data, ...input, updatedAt: nextVersion(now, old?.data), isDefault: !defaultId || defaultId === id,
      });
      const available = new Set((await profiles()).map(doc => doc.data.id));
      for (const task of TaskKind.options) {
        const route = policy.tasks[task];
        if (!route) continue;
        if (TIERED_TASKS.includes(task) && !COMPLEXITY_ORDER.some(t => route[t].length)) {
          invalid(`Task ${task} needs at least one model profile.`);
        }
        for (const tier of COMPLEXITY_ORDER) {
          const seen = new Set<string>();
          for (const profile of route[tier]) {
            if (!available.has(profile)) invalid(`Model profile ${profile} does not exist.`);
            if (seen.has(profile)) invalid(`Model profile ${profile} appears twice in ${task} ${tier}.`);
            seen.add(profile);
          }
        }
      }
      return { ops: [put(keys.modelPolicy(policy.id), policy, old)], defaultId: defaultId ?? policy.id, result: policy };
    });
  }

  async function setDefault(id: string) {
    return mutate(async defaultId => {
      const target = await get<ModelPolicy>(keys.modelPolicy(id), "Model policy");
      if (id === defaultId) return { ops: [], result: target.data };
      const now = ctx.now();
      const next = { ...target.data, isDefault: true, updatedAt: nextVersion(now, target.data) };
      const ops = [put(target.sk, next, target)];
      if (defaultId) {
        const old = await get<ModelPolicy>(keys.modelPolicy(defaultId), "Model policy");
        ops.push(put(old.sk, { ...old.data, isDefault: false, updatedAt: nextVersion(now, old.data) }, old));
      }
      return { ops, defaultId: id, result: next };
    });
  }

  async function deleteProfile(id: string) {
    return mutate(async () => {
      const doc = await get<ModelProfile>(keys.modelProfile(id), "Model profile");
      const refs = (await policies()).filter(({ data }) => Object.values(data.tasks).some(route =>
        COMPLEXITY_ORDER.some(t => route[t].includes(id))));
      if (refs.length) throw new HttpError(409, "conflict", `Profile is used by ${refs.map(p => p.data.name).join(", ")}.`);
      return { ops: [remove(doc)], result: { ok: true } };
    });
  }

  async function deletePolicy(id: string) {
    return mutate(async defaultId => {
      const doc = await get<ModelPolicy>(keys.modelPolicy(id), "Model policy");
      const bots = await queryAll<Bot>(ctx.docs, ws, { prefix: keys.bot("") });
      const refs = bots.filter(b => b.data.modelPolicyId === id);
      const reasons = [];
      if (id === defaultId) reasons.push(`${doc.data.name} is the default policy.`);
      if (refs.length) reasons.push(`Policy is used by ${refs.map(b => b.data.name).join(", ")}.`);
      if (reasons.length) throw new HttpError(409, "conflict", reasons.join(" "));
      return { ops: [remove(doc)], result: { ok: true } };
    });
  }

  /**
   * The profiles a provider gets when the catalog is first seeded: the demo model, one `openrouter/auto`
   * per OpenRouter provider, and the recommended preset for a first-party provider. Each entry carries
   * the simple-policy slots it fills; OpenRouter's are absent because it keeps its original routing.
   */
  function seedProfiles(provider: Provider, now: number): { profile: ModelProfile; slots?: Slot[] }[] {
    if (provider.id === "prv_demo") {
      return [{ profile: ModelProfile.parse({ createdAt: now, updatedAt: now, id: newId("mpf", now), provider: provider.id, label: "Built-in demo model", model: "demo", tier: "small" }) }];
    }
    if (provider.kind === "openrouter") {
      return [{ profile: ModelProfile.parse({ createdAt: now, updatedAt: now, id: newId("mpf", now), provider: provider.id, label: provider.name, model: "openrouter/auto", tier: "medium" }) }];
    }
    const preset = providerPresetFor(provider.kind);
    if (!preset) return [];
    return uniquePresetSpecs(preset).map(spec => ({
      profile: presetProfile(spec, provider, now),
      slots: SLOTS.filter(slot => preset[slot].model === spec.model),
    }));
  }

  async function seedBatch(defaultId?: string, seedAfter?: string): Promise<Mutation<boolean>> {
    if (!seedAfter && (await ctx.docs.query(ws, { prefix: keys.modelProfile(""), limit: 1 })).items.length) return { ops: [], result: false };
    const providers = await queryAll<Provider>(ctx.docs, ws, { prefix: keys.provider("") });
    const now = ctx.now();
    const eligible = providers.filter(p => p.data.id === "prv_demo" ? !seedAfter : (!seedAfter || p.sk > seedAfter))
      .map(doc => ({ doc, seeds: seedProfiles(doc.data, now) }))
      .filter(entry => entry.seeds.length > 0);
    eligible.sort((a, b) => Number(b.doc.data.id === "prv_demo") - Number(a.doc.data.id === "prv_demo"));
    // Whole providers only, so a resumed batch never repeats or splits one provider's preset.
    const batch: typeof eligible = [];
    let count = 0;
    for (const entry of eligible) {
      if (count + entry.seeds.length > SEED_PROFILES_PER_BATCH) break;
      batch.push(entry);
      count += entry.seeds.length;
    }
    const seeds = batch.flatMap(entry => entry.seeds);
    const models = seeds.map(seed => seed.profile);
    const ops = models.map(p => put(keys.modelProfile(p.id), p));
    const after = eligible.length > batch.length ? batch.at(-1)!.doc.sk : null;
    if (seedAfter) return { ops, seedAfter: after, result: Boolean(after) };
    if (!models.length) return { ops: [], result: false };
    const stamps = { createdAt: now, updatedAt: now };
    const real = seeds.filter(seed => seed.profile.provider !== "prv_demo");
    let tasks: ModelPolicy["tasks"];
    if (real.some(seed => seed.slots)) {
      // A first-party preset fills Fast / Everyday / Heavy; any OpenRouter profile serves every slot after it.
      const slot = (name: Slot) => real.filter(seed => !seed.slots || seed.slots.includes(name)).map(seed => seed.profile.id);
      tasks = buildTasksFromSimpleSlots({ fast: slot("fast"), standard: slot("standard"), complex: slot("complex") });
    } else {
      // Keep the demo profile available for deliberate selection. Empty tasks
      // use the directory fallback until a real provider is configured.
      const ids = real.slice(0, 8).map(seed => seed.profile.id);
      // Voice needs a live audio model, which none of these chat profiles is; voice finds its own (see the voice module).
      tasks = Object.fromEntries((ids.length ? TaskKind.options.filter(task => task !== "voice") : []).map(task => [task, TIERED_TASKS.includes(task)
        ? { simple: ids, standard: ids, complex: ids } : { standard: ids.slice(0, 1) }]));
    }
    const policy = ModelPolicy.parse({
      ...stamps, id: newId("mpl", now), name: "Standard", tasks, compaction: {}, complexity: {}, isDefault: !defaultId,
    });
    ops.push(put(keys.modelPolicy(policy.id), policy));
    return { ops, defaultId: defaultId ?? policy.id, seedAfter: after, result: Boolean(after) };
  }

  /**
   * One-click onboarding: makes sure the provider has a profile for each of the Fast / Everyday / Heavy
   * models (the provider kind's recommended preset unless named), and points the policy's simple slots at them.
   */
  async function quickSetup(input: QuickSetupInput): Promise<QuickSetupResult> {
    // Read OpenRouter's allowed models before entering the retried transaction.
    const initialProvider = await ctx.docs.get<Provider>(ws, keys.provider(input.providerId));
    if (!initialProvider) invalid(`Provider ${input.providerId} does not exist.`);
    let listedById: Map<string, ProviderModel> | undefined;
    if (initialProvider.data.kind === "openrouter") {
      try {
        const listed = await listProviderModels(ctx, initialProvider);
        listedById = new Map(listed.map(model => [model.id, model]));
      } catch (error) {
        if (!(error instanceof ProviderFailure)) throw error;
      }
    }

    return mutate(async defaultId => {
      const providerDoc = await ctx.docs.get<Provider>(ws, keys.provider(input.providerId));
      if (!providerDoc) invalid(`Provider ${input.providerId} does not exist.`);
      const provider = providerDoc.data;
      const preset = providerPresetFor(provider.kind);
      const named: Record<Slot, string | undefined> = { fast: input.fastModel?.trim(), standard: input.standardModel?.trim(), complex: input.complexModel?.trim() };
      if (!preset && !SLOTS.some(slot => named[slot])) {
        invalid(provider.kind === "mock"
          ? "The built-in demo provider has no recommended models. Name the models to use."
          : `${provider.name} has no recommended models. Name the models to use for Fast, Everyday and Heavy.`);
      }
      const presetSpecs = preset ? uniquePresetSpecs(preset) : [];
      const specFor = (slot: Slot): PresetModelSpec | undefined => {
        const model = named[slot];
        if (!model) {
          const recommended = preset?.[slot];
          if (!recommended) return undefined;
          if (provider.kind === "openrouter" && listedById) {
            const found = listedById.get(recommended.model);
            if (!found) return OPENROUTER_AUTO;
            return specFromListed(recommended.model, recommended.tier, found, recommended);
          }
          return recommended;
        }
        const presetMatch = presetSpecs.find(spec => spec.model === model);
        const listed = listedById?.get(model);
        if (listed) return specFromListed(model, SLOT_TIER[slot], listed, presetMatch);
        // A named model the preset knows keeps its label and capabilities.
        return presetMatch ?? {
          model, label: model, tier: SLOT_TIER[slot], contextTokens: 128_000, supports: { tools: true, images: false, reasoning: false },
        };
      };

      const now = ctx.now();
      const existing = (await profiles()).map(doc => doc.data);
      const created: ModelProfile[] = [];
      const chosen: Record<Slot, ModelProfile | undefined> = { fast: undefined, standard: undefined, complex: undefined };
      for (const slot of SLOTS) {
        const spec = specFor(slot);
        if (!spec) continue;
        const match = (p: ModelProfile) => p.provider === provider.id && p.model === spec.model;
        chosen[slot] = existing.find(p => p.enabled && match(p)) ?? created.find(match);
        if (!chosen[slot]) {
          const profile = presetProfile(spec, provider, now);
          created.push(profile);
          chosen[slot] = profile;
        }
      }

      const targetId = input.policyId ?? defaultId;
      const old = targetId ? await get<ModelPolicy>(keys.modelPolicy(targetId), "Model policy") : undefined;
      const ids = (slot: Slot) => chosen[slot] ? [chosen[slot].id] : [];
      // Voice needs a live audio model; whatever the policy already uses for it stays.
      const voice = old?.data.tasks.voice?.standard ?? [];
      const tasks = buildTasksFromSimpleSlots({ fast: ids("fast"), standard: ids("standard"), complex: ids("complex"), voice });
      const policyId = old?.data.id ?? newId("mpl", now);
      const policy = ModelPolicy.parse({
        createdAt: now, name: "Standard", complexity: ComplexitySettings.parse({}), compaction: CompactionSettings.parse({}), review: ReviewSettings.parse({}),
        ...old?.data, id: policyId, tasks, updatedAt: nextVersion(now, old?.data), isDefault: !defaultId || defaultId === policyId,
      });
      const ops: TransactOp[] = [
        ...created.map(p => put(keys.modelProfile(p.id), p)),
        { type: "check", sk: providerDoc.sk, condition: { version: providerDoc.version } },
        put(keys.modelPolicy(policy.id), policy, old),
      ];
      const used = [...new Map(SLOTS.flatMap(slot => chosen[slot] ? [[chosen[slot].id, chosen[slot]] as const] : [])).values()];
      return { ops, defaultId: defaultId ?? policy.id, result: { profiles: used, policy } };
    });
  }

  async function seed() {
    if (ctx.config.env.BOTYARD_SEED === "off") return;
    // Keep the seed resumable even when more profiles exist than fit in a single transaction.
    let more = true;
    while (more) more = await mutate(seedBatch);
  }

  return { pointer, profiles, policies, getPolicy: (id: string) => get<ModelPolicy>(keys.modelPolicy(id), "Model policy"),
    saveProfile, savePolicy, setDefault, deleteProfile, deletePolicy, quickSetup, seed };
}

export type Catalog = ReturnType<typeof catalog>;
