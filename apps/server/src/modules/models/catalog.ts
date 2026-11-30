import {
  CompactionSettings, ComplexitySettings, ReviewSettings, COMPLEXITY_ORDER, keys, ModelPolicy, ModelProfile,
  newId, TIERED_TASKS, TaskKind, type Bot, type Doc, type ModelPolicyInput,
  type ModelPolicyPatch, type ModelProfileInput, type ModelProfilePatch, type Provider, type TransactOp,
} from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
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
      // A patch with `price: null` removes the profile's own price.
      const { price, ...rest } = input;
      const profile = ModelProfile.parse({
        createdAt: now, id: id ?? newId("mpf", now), ...old?.data, ...rest, ...(price === null ? { price: undefined } : price !== undefined ? { price } : {}), updatedAt: now,
      });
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

  async function seedBatch(defaultId?: string, seedAfter?: string): Promise<Mutation<boolean>> {
    if (!seedAfter && (await ctx.docs.query(ws, { prefix: keys.modelProfile(""), limit: 1 })).items.length) return { ops: [], result: false };
    const providers = await queryAll<Provider>(ctx.docs, ws, { prefix: keys.provider("") });
    const now = ctx.now();
    const stamps = { createdAt: now, updatedAt: now };
    const eligible = providers.filter(p => p.data.id === "prv_demo" ? !seedAfter :
      p.data.kind === "openrouter" && (!seedAfter || p.sk > seedAfter));
    eligible.sort((a, b) => Number(b.data.id === "prv_demo") - Number(a.data.id === "prv_demo"));
    const batch = eligible.slice(0, 20);
    const models = batch.map(({ data }) => {
      const demo = data.id === "prv_demo";
      return ModelProfile.parse({
        ...stamps, id: newId("mpf", now), provider: data.id, label: demo ? "Built-in demo model" : data.name,
        model: demo ? "demo" : "openrouter/auto", tier: demo ? "small" : "medium",
      });
    });
    const ops = models.map(p => put(keys.modelProfile(p.id), p));
    const after = eligible.length > batch.length ? batch.at(-1)!.sk : null;
    if (seedAfter) return { ops, seedAfter: after, result: Boolean(after) };
    if (!models.length) return { ops: [], result: false };
    // Keep the demo profile available for deliberate selection. Empty tasks
    // use the directory fallback until a real provider is configured.
    const ids = models.filter(p => p.provider !== "prv_demo").slice(0, 8).map(p => p.id);
    // Voice needs a live audio model, which none of these chat profiles is; voice finds its own (see the voice module).
    const tasks = Object.fromEntries((ids.length ? TaskKind.options.filter(task => task !== "voice") : []).map(task => [task, TIERED_TASKS.includes(task)
      ? { simple: ids, standard: ids, complex: ids } : { standard: ids.slice(0, 1) }]));
    const policy = ModelPolicy.parse({
      ...stamps, id: newId("mpl", now), name: "Standard", tasks, compaction: {}, complexity: {}, isDefault: !defaultId,
    });
    ops.push(put(keys.modelPolicy(policy.id), policy));
    return { ops, defaultId: defaultId ?? policy.id, seedAfter: after, result: Boolean(after) };
  }

  async function seed() {
    if (ctx.config.env.BOTYARD_SEED === "off") return;
    // Keep the seed resumable even when more profiles exist than fit in a single transaction.
    let more = true;
    while (more) more = await mutate(seedBatch);
  }

  return { pointer, profiles, policies, getPolicy: (id: string) => get<ModelPolicy>(keys.modelPolicy(id), "Model policy"),
    saveProfile, savePolicy, setDefault, deleteProfile, deletePolicy, seed };
}

export type Catalog = ReturnType<typeof catalog>;
