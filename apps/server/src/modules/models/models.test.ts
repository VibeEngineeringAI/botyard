import { afterEach, expect, it, vi } from "vitest";
import {
  Bot, CompactionSettings, ComplexitySettings, keys, MemoryDocumentStore, ModelPolicy,
  ModelProfile, Provider, type ComplexityTier, type TaskKind, type Viewer,
} from "@botyard/core";
import { createTestApp, type BotyardApp, type CreateAppOptions } from "../../app.ts";
import modelsModule from "./index.ts";

const apps: BotyardApp[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const a of apps.splice(0)) await a.close(); });

async function setup(options: CreateAppOptions = {}) {
  const a = await createTestApp({ modules: [modelsModule], testViewers: true, config: { env: { BOTYARD_SEED: "off" } }, ...options });
  apps.push(a);
  const request = (method: string, path: string, body?: object) => a.app.request("/api/models/" + path, {
    method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
  });
  async function profile(model: string, extra: object = {}) {
    const res = await request("POST", "profiles", { label: model, provider: "p", model, tier: "medium", ...extra });
    expect(res.status).toBe(201);
    return ModelProfile.parse(await res.json());
  }
  async function policy(name: string, tasks: object = {}) {
    const res = await request("POST", "policies", { name, tasks });
    expect(res.status).toBe(201);
    return ModelPolicy.parse(await res.json());
  }
  return { ...a, request, profile, policy, service: a.ctx.services.models! };
}

async function provider(docs: BotyardApp["ctx"]["docs"], id = "p", kind: Provider["kind"] = id === "prv_demo" ? "mock" : "openai-compatible") {
  await docs.put(keys.workspace, keys.provider(id), Provider.parse({ id, name: id, kind, createdAt: 0, updatedAt: 0 }));
}

function bot(extra: object = {}) {
  return Bot.parse({ id: "b", name: "Betty", color: "#000000", glyph: "circle", computer: {}, createdAt: 0, updatedAt: 0, ...extra });
}

it("validates CRUD, preserves omitted patch fields, publishes changes and guards references", async () => {
  const { ctx, request, profile, policy } = await setup();
  const changed = vi.fn();
  ctx.events.subscribe(changed);
  const input = { label: "One", provider: "p", model: "m", tier: "small" };
  expect((await request("POST", "profiles", input)).status).toBe(400);
  await provider(ctx.docs);
  const p = await profile("one", { enabled: false, notes: "memo" });
  expect(p.id).toMatch(/^mpf_/);
  expect(await (await request("PATCH", "profiles/" + p.id, { label: "Two" })).json()).toMatchObject({ enabled: false, notes: "memo" });
  expect((await request("PATCH", "profiles/" + p.id, { provider: "unknown" })).status).toBe(400);
  expect((await request("PATCH", "profiles/" + p.id, { contextTokens: 1 })).status).toBe(400);
  for (const [tasks, message] of [
    [{ chat: {} }, "chat"], [{ "tool-use": {} }, "tool-use"], [{ unattended: {} }, "unattended"],
    [{ chat: { complex: ["nonexistent"] } }, "nonexistent"], [{ title: { standard: [p.id, p.id] } }, p.id],
  ] as const) {
    const res = await request("POST", "policies", { name: "invalid", tasks });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(message);
  }
  const first = await policy("First", { chat: { standard: [p.id], complex: [p.id] } });
  const second = await policy("Second", { title: { standard: [p.id] } });
  expect(first).toMatchObject({ id: expect.stringMatching(/^mpl_/), isDefault: true });
  expect(second.isDefault).toBe(false);
  expect(await (await request("GET", "policies/" + first.id)).json()).toEqual(first);
  const blocked = await request("DELETE", "profiles/" + p.id);
  expect(blocked.status).toBe(409);
  expect(await blocked.text()).toMatch(/First.*Second/);
  expect((await request("PATCH", "profiles/" + p.id, { enabled: false })).status).toBe(200);
  expect((await request("DELETE", "policies/" + first.id)).status).toBe(409);
  await ctx.docs.put(keys.workspace, keys.bot("b"), bot({ modelPolicyId: second.id }));
  const used = await request("DELETE", "policies/" + second.id);
  expect(used.status).toBe(409);
  expect(await used.text()).toContain("Betty");
  await ctx.docs.delete(keys.workspace, keys.bot("b"));
  expect((await request("DELETE", "policies/" + second.id)).status).toBe(200);
  expect((await request("PATCH", "policies/" + first.id, { tasks: { title: { standard: ["missing"] } } })).status).toBe(400);
  expect((await request("PATCH", "policies/" + first.id, { tasks: {} })).status).toBe(200);
  expect((await request("DELETE", "profiles/" + p.id)).status).toBe(200);
  expect(await (await request("GET", "profiles")).json()).toEqual({ items: [] });
  expect((await request("DELETE", "profiles/missing")).status).toBe(404);
  expect(changed.mock.calls.filter(([e]) => e.type === "models.changed")).toHaveLength(8);
});

it("protects each models and routing endpoint before reading input", async () => {
  const { app } = await setup();
  const viewer: Viewer = { userId: "u", name: "M", role: "member", email: "m@example.org", via: "session" };
  for (const [method, path] of [
    ["GET", "models/profiles"], ["POST", "models/profiles"], ["PATCH", "models/profiles/id"], ["DELETE", "models/profiles/id"],
    ["GET", "models/policies"], ["POST", "models/policies"], ["GET", "models/policies/id"], ["PATCH", "models/policies/id"],
    ["DELETE", "models/policies/id"], ["POST", "models/policies/id/default"], ["GET", "routing/decisions"],
    ["GET", "routing/decisions/id"], ["GET", "routing/summary"],
  ] as const) {
    expect((await app.request("/api/" + path, { method, headers: { "x-botyard-test-viewer": JSON.stringify(viewer) } })).status).toBe(403);
  }
});

it("serializes first policy creation and racing default switches on two servers", async () => {
  const docs = new MemoryDocumentStore();
  const [a, b] = await Promise.all([setup({ docs }), setup({ docs })]);
  const policies = await Promise.all([a.policy("one"), b.policy("two"), a.policy("three")]);
  expect(policies.filter(p => p.isDefault)).toHaveLength(1);
  await Promise.all(policies.map(async (p, i) => expect((await (i ? a : b).request("POST", "policies/" + p.id + "/default")).status).toBe(200)));
  const { items } = await (await a.request("GET", "policies")).json() as { items: ModelPolicy[] };
  const defaults = items.filter(p => p.isDefault);
  expect(defaults).toHaveLength(1);
  expect((await docs.get(keys.workspace, keys.defaultModelPolicy))?.data).toEqual({ id: defaults[0]!.id });
});

it.each([false, true])("seeds once across two apps after providers appear, OpenRouter %s", async router => {
  const docs = new MemoryDocumentStore();
  const options = { docs, config: { env: {} } };
  const [a, b] = await Promise.all([setup(options), setup(options)]);
  expect(await (await a.request("GET", "profiles")).json()).toEqual({ items: [] });
  await provider(docs, "prv_demo");
  await provider(docs, "unsupported", "openai-compatible");
  if (router) await provider(docs, "or", "openrouter");
  const [policy] = await Promise.all([a.service.policyForBot("b"), b.request("GET", "profiles")]);
  const profiles = (await (await a.request("GET", "profiles")).json() as { items: ModelProfile[] }).items;
  expect(profiles).toHaveLength(router ? 2 : 1);
  const demo = profiles.find(p => p.tier === "small")!;
  expect(demo).toMatchObject({ label: "Built-in demo model", model: "demo" });
  if (router) expect(profiles).toContainEqual(expect.objectContaining({ tier: "medium", model: "openrouter/auto" }));
  expect(policy).toMatchObject({ name: "Standard", isDefault: true, complexity: ComplexitySettings.parse({}), compaction: CompactionSettings.parse({}) });
  const ids = profiles.filter(p => p.provider !== "prv_demo").map(p => p.id);
  for (const task of ["chat", "unattended", "tool-use"] as const) {
    for (const tier of ["simple", "standard", "complex"] as const) expect(policy!.tasks[task]?.[tier] ?? []).toEqual(ids);
  }
  for (const task of ["title", "classify", "route", "summarize"] as const) expect(policy!.tasks[task]?.standard ?? []).toEqual(ids);
  await setup(options);
  expect((await docs.query(keys.workspace, { prefix: keys.modelPolicy("") })).items).toHaveLength(1);
});

it("seeds at startup, honors seed off, and supplies demo without a policy or pin", async () => {
  const docs = new MemoryDocumentStore();
  await provider(docs, "prv_demo");
  const off = await setup({ docs });
  expect((await off.service.resolve("none", "chat", "complex")).candidates.map(c => c.model)).toEqual(["demo"]);
  expect(await off.service.policyForBot("none")).toBeUndefined();
  await setup({ docs, config: { env: {} } });
  expect((await docs.query(keys.workspace, { prefix: keys.modelPolicy("") })).items).toHaveLength(1);
});

it("resolves enabled profiles by tier, fills absent tasks, and deduplicates pinned candidates", async () => {
  const a = await setup();
  await provider(a.ctx.docs);
  const [s, m, l, disabled] = await Promise.all(["s", "m", "l", "disabled"].map(label => a.profile(label,
    { enabled: label !== "disabled", contextTokens: 12345, supports: { tools: false }, price: { inputPerMTok: 1, outputPerMTok: 2 } })));
  const ref = (model: string) => ({ provider: "p", model });
  const defaultPolicy = await a.policy("default");
  const routed = await a.policy("chosen");
  await a.ctx.docs.put(keys.workspace, keys.bot("b"), bot({ modelPolicyId: routed.id,
    routing: { primary: ref("m"), fallbacks: [ref("backup"), { provider: "prv_demo", model: "demo" }], cheap: ref("cheap") } }));
  expect((await a.service.policyForBot("other"))?.id).toBe(defaultPolicy.id);
  expect((await a.service.policyForBot("b"))?.id).toBe(routed.id);
  for (const [indexes, task, tier, expected] of [
    [["s", "m", "l"], "chat", "simple", "s"], [["s", "m", "l"], "chat", "standard", "m"], [["s", "m", "l"], "chat", "complex", "l"],
    [["s", "", "l"], "chat", "standard", "l"], [["", "m", "l"], "chat", "simple", "m"], [["s", "m", ""], "chat", "complex", "m"],
    [["s", "", ""], "chat", "complex", "s"], [["", "", "l"], "chat", "simple", "l"], [["s", "disabled", "l"], "chat", "standard", "l"],
    [["s", "m", "l"], "tool-use", "complex", "l"], [["s", "m", "l"], "summarize", "complex", "m"],
    [["s", "", "l"], "route", "simple", ""], [["s", "m", "l"], "title", "simple", "l"],
    [["s", "m", "l"], "classify", "simple", "m"], [["disabled", "", ""], "unattended", "standard", ""],
  ] as const) {
    const ids = new Map([s!, m!, l!, disabled!].map(p => [p.model, p.id]));
    const [simple, standard, complex] = indexes.map(key => key ? [ids.get(key)!] : []);
    expect((await a.request("PATCH", "policies/" + routed.id, { tasks: {
      chat: { simple, standard, complex }, title: { simple: [s!.id], standard: [l!.id] },
    } })).status).toBe(200);
    const { candidates } = await a.service.resolve("b", task satisfies TaskKind, tier satisfies ComplexityTier);
    const light = ["title", "route", "classify", "summarize"].includes(task);
    // With no model from the policy, the bot's pinned routing is used as written, its pinned demo fallback included.
    // Behind a policy model the demo pin is dropped: a failed real model is not answered by the demo.
    expect(candidates.map(c => c.model)).toEqual([...new Set([expected, light && "cheap", "m", "backup", !expected && "demo"].filter(Boolean))]);
    if (expected) expect(candidates[0]).toMatchObject({ profileId: ids.get(expected), contextTokens: 12345, supports: { tools: false }, price: { inputPerMTok: 1 } });
  }
});

it("uses no storage on warm calls, invalidates local writes and revalidates remote changes after two seconds", async () => {
  let clock = Date.now();
  const options = { now: () => clock, docs: new MemoryDocumentStore() };
  const [a, b] = await Promise.all([setup(options), setup(options)]);
  const p = await a.policy("first");
  const q = await a.policy("second");
  expect((await a.service.policyForBot("b"))?.id).toBe(p.id);
  await provider(options.docs);
  await a.service.resolve("b", "chat", "complex");
  const get = vi.spyOn(options.docs, "get");
  const query = vi.spyOn(options.docs, "query");
  await a.service.resolve("b", "chat", "complex");
  expect(get).not.toHaveBeenCalled();
  expect(query).not.toHaveBeenCalled();
  await b.request("POST", "policies/" + q.id + "/default");
  clock += 2000;
  expect((await a.service.policyForBot("b"))?.id).toBe(q.id);
  await a.request("POST", "policies/" + p.id + "/default");
  expect((await a.service.policyForBot("b"))?.id).toBe(p.id);
  await options.docs.put(keys.workspace, keys.bot("b"), bot({ modelPolicyId: q.id }));
  clock += 2000;
  query.mockClear();
  expect((await a.service.policyForBot("b"))?.id).toBe(q.id);
  expect(query).not.toHaveBeenCalled();
});

it("keeps omitted policy settings, unlinks and deletes profiles and policies", async () => {
  const a = await setup();
  await provider(a.ctx.docs);
  const p = await a.profile("p");
  await a.policy("Default");
  const other = await a.policy("Other", { title: { standard: [p.id] } });
  const path = "policies/" + other.id;
  const edited = await a.request("PATCH", path, { description: "custom", complexity: { enabled: false }, compaction: { keepRecentMessages: 5 } });
  expect(await edited.json()).toMatchObject({ description: "custom", complexity: { enabled: false }, compaction: { keepRecentMessages: 5 } });
  expect((await a.request("PATCH", path, { tasks: { title: { standard: ["missing"] } } })).status).toBe(400);
  expect(await (await a.request("PATCH", path, { tasks: {} })).json()).toMatchObject({ tasks: {}, description: "custom",
    complexity: { enabled: false }, compaction: { keepRecentMessages: 5 } });
  expect(await (await a.request("DELETE", "profiles/" + p.id)).json()).toEqual({ ok: true });
  expect(await (await a.request("DELETE", path)).json()).toEqual({ ok: true });
  for (const [method, suffix] of [["GET", ""], ["PATCH", ""], ["POST", "/default"], ["DELETE", ""]] as const) {
    expect((await a.request(method, path + suffix, method === "PATCH" ? {} : undefined)).status).toBe(404);
  }
});

it("preserves profile order within a tier, with pins and with no policy", async () => {
  const a = await setup();
  const ref = (model: string) => ({ provider: "p", model });
  await a.ctx.docs.put(keys.workspace, keys.bot("b"), bot({ routing: { primary: ref("one"), cheap: ref("cheap"), fallbacks: [ref("two")] } }));
  const names = async (task: TaskKind) => (await a.service.resolve("b", task, "simple")).candidates.map(p => p.model);
  expect(await names("classify")).toEqual(["cheap", "one", "two", "demo"]);
  expect(await names("tool-use")).toEqual(["one", "two", "demo"]);
  await provider(a.ctx.docs);
  const one = await a.profile("one");
  const two = await a.profile("two");
  await a.policy("P", { chat: { simple: [two.id, one.id] } });
  expect(await names("chat")).toEqual(["two", "one"]);
  await a.request("PATCH", "profiles/" + two.id, { enabled: false });
  expect(await names("chat")).toEqual(["one", "two"]);
});

it("seeds a profile per eligible provider across transaction limits at concurrent startup", async () => {
  const docs = new MemoryDocumentStore();
  await provider(docs, "prv_demo");
  for (let i = 0; i < 28; i++) await provider(docs, "openrouter" + i, "openrouter");
  const options = { docs, config: { env: {} } };
  const [a] = await Promise.all([setup(options), setup(options)]);
  const profiles = (await docs.query<ModelProfile>(keys.workspace, { prefix: keys.modelProfile("") })).items;
  expect(new Set(profiles.map(p => p.data.provider)).size).toBe(29);
  expect(profiles).toHaveLength(29);
  const policy = await a.service.policyForBot("b");
  expect(policy?.tasks.chat?.standard).toHaveLength(8);
  expect(policy?.tasks.title?.standard).toEqual(policy!.tasks.chat!.standard.slice(0, 1));
});

it("keeps profile references valid when policy creation races deletion", async () => {
  const docs = new MemoryDocumentStore();
  const [a, b] = await Promise.all([setup({ docs }), setup({ docs })]);
  await provider(docs);
  const p = await a.profile("shared");
  const [created, removed] = await Promise.all([
    a.request("POST", "policies", { name: "P", tasks: { chat: { simple: [p.id] } } }),
    b.request("DELETE", "profiles/" + p.id),
  ]);
  if (created.status === 201) {
    expect(removed.status).toBe(409);
    expect(await docs.get(keys.workspace, keys.modelProfile(p.id))).toBeTruthy();
  } else {
    expect(created.status).toBe(400);
    expect(removed.status).toBe(200);
    expect((await docs.query(keys.workspace, { prefix: keys.modelPolicy("") })).items).toHaveLength(0);
  }
});

it("the directory and preview agree on task inheritance, enabled profiles, and tier order", async () => {
  const { routeCandidates, providerAvailability } = await import("./directory.ts");
  const a = await setup();
  await provider(a.ctx.docs);
  const small = await a.profile("small");
  const large = await a.profile("large");
  const off = await a.profile("off", { enabled: false });
  const pol = await a.policy("Sparse", {
    chat: { simple: [off.id, small.id], standard: [off.id], complex: [large.id, small.id] },
    "tool-use": { standard: [off.id] },
    title: { standard: [small.id, large.id] },
  });
  const profiles = new Map([small, large, off].map(p => [p.id, p]));
  for (const [task, tier, expected] of [
    ["chat", "standard", [large.id, small.id]], ["unattended", "simple", [small.id]],
    ["tool-use", "complex", []], ["summarize", "simple", []], ["title", "complex", [small.id, large.id]],
  ] as const) {
    const live = (await a.service.resolve("bot", task, tier)).candidates;
    expect(live.flatMap(c => c.profileId ? [c.profileId] : [])).toEqual(expected);
    expect(routeCandidates(profiles, pol, undefined, task, tier, await providerAvailability(a.ctx)).map(c => c.profileId)).toEqual(expected);
  }
});

it("prices a candidate at the provider's published price unless its profile sets one", async () => {
  const a = await setup();
  await provider(a.ctx.docs, "p", "openai");
  await provider(a.ctx.docs, "gateway", "openai-compatible");
  const listed = await a.profile("gpt-5.4-mini");
  const custom = await a.profile("gpt-6.2-astra", { price: { inputPerMTok: 6, outputPerMTok: 30 } });
  const unknown = await a.profile("house-model");
  const elsewhere = await a.profile("gpt-5.4-mini", { provider: "gateway" });
  const chosen = await a.policy("Priced", { chat: { standard: [listed.id, custom.id, unknown.id, elsewhere.id] } });
  expect((await a.request("POST", `policies/${chosen.id}/default`)).status).toBe(200);
  await a.ctx.docs.put(keys.workspace, keys.bot("b"), bot());
  const prices = Object.fromEntries((await a.service.resolve("b", "chat", "standard")).candidates.map(c => [`${c.provider}/${c.model}`, c.price]));
  expect(prices).toEqual({
    "p/gpt-5.4-mini": { inputPerMTok: 0.75, outputPerMTok: 4.5, cacheReadPerMTok: 0.075 },
    // The profile's own price wins, as written.
    "p/gpt-6.2-astra": { inputPerMTok: 6, outputPerMTok: 30 },
    // Not a published model, and not a first-party endpoint: no price, so the cost stays unknown.
    "p/house-model": undefined,
    "gateway/gpt-5.4-mini": undefined,
  });
});

it("removes a profile's own price with price: null and keeps it when the patch says nothing", async () => {
  const a = await setup();
  await provider(a.ctx.docs, "p", "openai");
  const made = await a.profile("gpt-5.4-mini", { price: { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.5 } });
  const patch = async (body: object) => (await (await a.request("PATCH", `profiles/${made.id}`, body)).json()) as ModelProfile;
  expect((await patch({ label: "Mini" })).price).toEqual({ inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.5 });
  const cleared = await patch({ price: null });
  expect(cleared).not.toHaveProperty("price");
  expect(cleared.label).toBe("Mini");
  expect((await a.ctx.docs.get<ModelProfile>(keys.workspace, keys.modelProfile(made.id)))!.data).not.toHaveProperty("price");
  expect((await a.request("POST", "profiles", { label: "x", provider: "p", model: "m", tier: "small", price: null })).status).toBe(400);
});

it("does not re-run seed queries on every /api/models/* request", async () => {
  const docs = new MemoryDocumentStore();
  await provider(docs, "prv_demo");
  const a = await setup({ docs, config: { env: {} } });
  const query = vi.spyOn(docs, "query");
  const put = vi.spyOn(docs, "put");
  const transact = vi.spyOn(docs, "transact");
  for (let i = 0; i < 5; i++) {
    expect((await a.request("GET", "profiles")).status).toBe(200);
  }
  // Each GET /api/models/profiles reads profiles once; seed should not touch providers or transact.
  const providerQueries = query.mock.calls.filter(([, opts]) => opts?.prefix === keys.provider(""));
  expect(providerQueries).toHaveLength(0);
  expect(put).not.toHaveBeenCalled();
  expect(transact).not.toHaveBeenCalled();
});

it("retries lazy seeding on the next request if the first lazy attempt fails", async () => {
  const docs = new MemoryDocumentStore();
  const a = await setup({ docs, config: { env: {} } });
  await provider(docs, "prv_demo");
  const realQuery = docs.query.bind(docs);
  const querySpy = vi.spyOn(docs, "query").mockImplementationOnce(async () => {
    throw new Error("transient storage failure");
  });
  expect((await a.request("GET", "profiles")).status).toBe(500);
  querySpy.mockImplementation(realQuery);
  const res = await a.request("GET", "profiles");
  expect(res.status).toBe(200);
  const body = await res.json() as { items: ModelProfile[] };
  expect(body.items).toHaveLength(1);
  // Subsequent requests do not trigger seeding again.
  querySpy.mockClear();
  expect((await a.request("GET", "profiles")).status).toBe(200);
  expect(querySpy.mock.calls.filter(([, opts]) => opts?.prefix === keys.provider(""))).toHaveLength(0);
});

it("refuses a policy edit made against an older version when ifUpdatedAt is sent", async () => {
  let clock = 1000;
  const a = await setup({ now: () => clock });
  await provider(a.ctx.docs);
  const p = await a.profile("p");
  const q = await a.profile("q");
  const base = await a.policy("Shared", { chat: { simple: [p.id], standard: [p.id], complex: [p.id] } });
  const patch = (body: object, version?: string | number) =>
    a.request("PATCH", "policies/" + base.id + (version === undefined ? "" : "?ifUpdatedAt=" + version), body);
  clock = 2000;
  const first = await patch({ tasks: { chat: { simple: [q.id], standard: [p.id], complex: [p.id] } } }, base.updatedAt);
  expect(first.status).toBe(200);
  const saved = ModelPolicy.parse(await first.json());
  clock = 3000;
  // A second admin still holding the original version is refused rather than overwriting the first one's cell.
  const stale = await patch({ tasks: { chat: { simple: [p.id], standard: [p.id], complex: [q.id] } } }, base.updatedAt);
  expect(stale.status).toBe(412);
  expect(await stale.json()).toMatchObject({ error: { code: "precondition_failed" } });
  expect((await (await a.request("GET", "policies/" + base.id)).json()).tasks.chat.simple).toEqual([q.id]);
  expect((await patch({ description: "x" }, saved.updatedAt)).status).toBe(200);
  expect((await patch({ description: "y" }, "soon")).status).toBe(400);
  // Without it the old last-write-wins behaviour stays.
  expect((await patch({ description: "z" })).status).toBe(200);
});

it("gives every policy write a new version, even in the same millisecond", async () => {
  const a = await setup({ now: () => 5000 });
  await provider(a.ctx.docs);
  const p = await a.profile("p");
  const q = await a.profile("q");
  const base = await a.policy("Same ms", { chat: { simple: [p.id] } });
  const body = (simple: string[]) => ({ tasks: { chat: { simple, standard: [], complex: [] } } });
  const [x, y] = await Promise.all([
    a.request("PATCH", `policies/${base.id}?ifUpdatedAt=${base.updatedAt}`, body([p.id, q.id])),
    a.request("PATCH", `policies/${base.id}?ifUpdatedAt=${base.updatedAt}`, body([q.id])),
  ]);
  // Both were made against the same version: exactly one may win.
  expect([x.status, y.status].sort()).toEqual([200, 412]);
  const won = ModelPolicy.parse(await (x.status === 200 ? x : y).json());
  expect(won.updatedAt).toBeGreaterThan(base.updatedAt);
});

it("seeds a first-party provider's recommended preset into the Standard policy's simple slots", async () => {
  const docs = new MemoryDocumentStore();
  await provider(docs, "prv_demo");
  await provider(docs, "claude", "anthropic");
  await provider(docs, "gem", "google");
  await provider(docs, "or", "openrouter");
  await provider(docs, "gateway", "openai-compatible");
  const a = await setup({ docs, config: { env: {} } });
  const profiles = (await (await a.request("GET", "profiles")).json() as { items: ModelProfile[] }).items;
  const id = (provider: string, model: string) => profiles.find(p => p.provider === provider && p.model === model)!.id;
  expect(profiles.map(p => `${p.provider}/${p.model}`).sort()).toEqual([
    "claude/claude-haiku-5-5", "claude/claude-opus-5-6", "claude/claude-sonnet-5-6",
    // Gemini's Everyday and Heavy share a model: one profile.
    "gem/gemini-2.5-flash", "gem/gemini-2.5-pro", "or/openrouter/auto", "prv_demo/demo",
  ]);
  expect(profiles.find(p => p.model === "claude-opus-5-6")).toMatchObject({ label: "Claude Opus 5.6 (claude)", tier: "large", contextTokens: 1_000_000, workingTokens: 200_000, supports: { reasoning: true } });
  expect(profiles.find(p => p.model === "claude-haiku-5-5")).toMatchObject({ contextTokens: 1_000_000, workingTokens: 100_000 });
  const policy = (await a.service.policyForBot("b"))!;
  const or = id("or", "openrouter/auto");
  const fast = [id("claude", "claude-haiku-5-5"), id("gem", "gemini-2.5-flash"), or];
  const standard = [id("claude", "claude-sonnet-5-6"), id("gem", "gemini-2.5-pro"), or];
  const complex = [id("claude", "claude-opus-5-6"), id("gem", "gemini-2.5-pro"), or];
  expect(policy).toMatchObject({ name: "Standard", isDefault: true });
  expect(policy.tasks.chat).toEqual({ simple: fast, standard, complex });
  expect(policy.tasks.title).toEqual({ simple: [], standard: fast, complex: [] });
  expect(policy.tasks.instruct).toEqual({ simple: [], standard: complex, complex: [] });
  expect(policy.tasks.voice).toBeUndefined();
});

it("quick setup creates missing profiles, reuses matching ones and points the default policy at them", async () => {
  const a = await setup();
  await provider(a.ctx.docs, "claude", "anthropic");
  const sonnet = await a.profile("claude-sonnet-5-6", { provider: "claude", label: "My Sonnet" });
  const voiceProfile = await a.profile("realtime", { provider: "claude" });
  const base = await a.policy("Mine", { voice: { standard: [voiceProfile.id] }, title: { standard: [voiceProfile.id] } });
  const changed = vi.fn();
  a.ctx.events.subscribe(changed);
  const res = await a.request("POST", "quick-setup", { providerId: "claude" });
  expect(res.status).toBe(200);
  const { profiles, policy } = await res.json() as { profiles: ModelProfile[]; policy: ModelPolicy };
  expect(profiles.map(p => p.model)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6"]);
  expect(profiles[1]).toEqual(sonnet);
  const [haiku, , opus] = profiles;
  expect(haiku?.workingTokens).toBe(100_000);
  expect(opus?.workingTokens).toBe(200_000);
  expect(policy).toMatchObject({ id: base.id, name: "Mine", isDefault: true });
  expect(policy.updatedAt).toBeGreaterThan(base.updatedAt);
  expect(policy.tasks.chat).toEqual({ simple: [haiku!.id], standard: [sonnet.id], complex: [opus!.id] });
  // Simple slots replace per-task overrides, but the voice model stays.
  expect(policy.tasks.title).toEqual({ simple: [], standard: [haiku!.id], complex: [] });
  expect(policy.tasks.voice).toEqual({ simple: [], standard: [voiceProfile.id], complex: [] });
  expect(changed.mock.calls.filter(([e]) => e.type === "models.changed")).toHaveLength(1);
  // Running it again creates nothing new.
  const again = await (await a.request("POST", "quick-setup", { providerId: "claude" })).json() as { profiles: ModelProfile[] };
  expect(again.profiles.map(p => p.id)).toEqual(profiles.map(p => p.id));
  expect((await (await a.request("GET", "profiles")).json() as { items: unknown[] }).items).toHaveLength(4);
});

it("quick setup takes named models, creates the Standard policy when none exists and refuses what it cannot set up", async () => {
  const a = await setup();
  await provider(a.ctx.docs, "gateway", "openai-compatible");
  await provider(a.ctx.docs, "prv_demo");
  await provider(a.ctx.docs, "ai", "openai");
  for (const [body, status, text] of [
    [{ providerId: "missing" }, 400, "does not exist"],
    [{ providerId: "gateway" }, 400, "Name the models"],
    [{ providerId: "prv_demo" }, 400, "Name the models"],
    [{}, 400, "providerId"],
    [{ providerId: "ai", policyId: "mpl_missing" }, 404, "Model policy"],
  ] as const) {
    const res = await a.request("POST", "quick-setup", body);
    expect(res.status).toBe(status);
    expect(await res.text()).toContain(text);
  }
  expect((await (await a.request("GET", "profiles")).json() as { items: unknown[] }).items).toHaveLength(0);
  const res = await a.request("POST", "quick-setup", { providerId: "gateway", standardModel: "llama-5" });
  expect(res.status).toBe(200);
  const { profiles, policy } = await res.json() as { profiles: ModelProfile[]; policy: ModelPolicy };
  expect(profiles).toEqual([expect.objectContaining({ model: "llama-5", tier: "medium", provider: "gateway" })]);
  expect(policy).toMatchObject({ name: "Standard", isDefault: true });
  const only = [profiles[0]!.id];
  expect(policy.tasks.chat).toEqual({ simple: only, standard: only, complex: only });
  // A named model the preset knows keeps its label; an unknown one is used as written.
  const mixed = await (await a.request("POST", "quick-setup", { providerId: "ai", complexModel: "gpt-6-luna", fastModel: "gpt-house" })).json() as { profiles: ModelProfile[]; policy: ModelPolicy };
  expect(mixed.profiles.map(p => [p.model, p.label, p.tier])).toEqual([
    ["gpt-house", "gpt-house (ai)", "small"], ["gpt-6.2-sol", "GPT-6.2 Sol (ai)", "medium"], ["gpt-6-luna", "GPT-6 Luna (ai)", "small"],
  ]);
  expect(mixed.policy.id).toBe(policy.id);
});

it("tries a bot's pinned models before the policy's when its routing overrides the policy", async () => {
  const { routeCandidates, providerAvailability } = await import("./directory.ts");
  const a = await setup();
  await provider(a.ctx.docs);
  await provider(a.ctx.docs, "prv_demo");
  const policyModel = await a.profile("policy-model");
  const shared = await a.profile("shared", { contextTokens: 54321 });
  const pol = await a.policy("P", { chat: { standard: [policyModel.id, shared.id] }, title: { standard: [policyModel.id] } });
  const profiles = new Map([policyModel, shared].map(p => [p.id, p]));
  const ref = (model: string) => ({ provider: "p", model });
  const routing = { primary: ref("pinned"), fallbacks: [ref("shared"), { provider: "prv_demo", model: "demo" }], cheap: ref("cheap") };
  const availability = await providerAvailability(a.ctx);
  const models = (bot: Parameters<typeof routeCandidates>[2], policy: ModelPolicy | undefined, task: TaskKind) =>
    routeCandidates(profiles, policy, bot, task, "standard", availability).map(c => c.model);
  const override = { routing: { ...routing, overridePolicy: true } };
  expect(models(override, pol, "chat")).toEqual(["pinned", "shared", "policy-model"]);
  expect(models(override, pol, "title")).toEqual(["cheap", "pinned", "shared", "policy-model"]);
  // The pin the policy also lists keeps that profile's details.
  expect(routeCandidates(profiles, pol, override, "chat", "standard", availability)[1]).toMatchObject({ profileId: shared.id, contextTokens: 54321 });
  // Without a policy model, the pins are used as written, demo included.
  expect(models(override, undefined, "chat")).toEqual(["pinned", "shared", "demo"]);
  // Legacy pins stay the policy's last resort.
  expect(models({ routing }, pol, "chat")).toEqual(["policy-model", "shared", "pinned"]);
  await a.ctx.docs.put(keys.workspace, keys.bot("b"), bot({ modelPolicyId: pol.id, routing: override.routing }));
  expect((await a.service.resolve("b", "chat", "complex")).candidates.map(c => c.model)).toEqual(["pinned", "shared", "policy-model"]);
});

it("seeds profiles and the Standard policy once providers arrive after models.setup()", async () => {
  const docs = new MemoryDocumentStore();
  // Real startup mounts models before bots/seed creates providers.
  const a = await setup({ docs, config: { env: {} } });
  await provider(docs, "prv_anthropic", "anthropic");
  const policies = (await (await a.request("GET", "policies")).json() as { items: ModelPolicy[] }).items;
  const profiles = (await (await a.request("GET", "profiles")).json() as { items: ModelProfile[] }).items;
  expect(policies.map(p => p.name)).toEqual(["Standard"]);
  expect(profiles.map(p => p.model).sort()).toEqual(["claude-haiku-5-5", "claude-opus-5-6", "claude-sonnet-5-6"]);
});

it("clears maxOutputTokens, workingTokens and effort with null and refuses workingTokens larger than contextTokens", async () => {
  const a = await setup();
  await provider(a.ctx.docs, "p", "openai");
  const badCreate = await a.request("POST", "profiles", {
    label: "Too wide",
    provider: "p",
    model: "m",
    tier: "medium",
    contextTokens: 32_000,
    workingTokens: 64_000,
  });
  expect(badCreate.status).toBe(400);
  expect((await badCreate.json()).error.message).toMatch(/Working tokens/i);

  const made = await a.profile("m", {
    contextTokens: 200_000,
    workingTokens: 100_000,
    maxOutputTokens: 16_000,
    effort: "high",
    supports: { tools: true, images: true, reasoning: true },
  });
  const patch = (body: object) => a.request("PATCH", `profiles/${made.id}`, body);

  expect((await patch({ workingTokens: 250_000 })).status).toBe(400);
  expect((await patch({ contextTokens: 50_000 })).status).toBe(400);
  // Shrinking contextTokens while clearing workingTokens succeeds.
  const cleared = (await (await patch({ contextTokens: 50_000, workingTokens: null, maxOutputTokens: null, effort: null })).json()) as ModelProfile;
  expect(cleared.contextTokens).toBe(50_000);
  expect(cleared).not.toHaveProperty("workingTokens");
  expect(cleared).not.toHaveProperty("maxOutputTokens");
  expect(cleared).not.toHaveProperty("effort");
  const stored = (await a.ctx.docs.get<ModelProfile>(keys.workspace, keys.modelProfile(made.id)))!.data;
  expect(stored).not.toHaveProperty("workingTokens");
  expect(stored).not.toHaveProperty("maxOutputTokens");
  expect(stored).not.toHaveProperty("effort");
});

it("quick setup for OpenRouter substitutes unavailable recommended models with openrouter/auto, uses live details for named models, and falls back when the list fails", async () => {
  const a = await setup();
  await provider(a.ctx.docs, "or", "openrouter");
  // Allow only fast + standard, disallow complex (anthropic/claude-opus-5.6).
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    data: [
      {
        id: "openai/gpt-6-luna",
        name: "GPT-6 Luna",
        context_length: 1_050_000,
        top_provider: { max_completion_tokens: 32_000 },
        architecture: { input_modalities: ["text", "image"] },
        supported_parameters: ["tools"],
      },
      {
        id: "anthropic/claude-sonnet-5.6",
        name: "Claude Sonnet 5.6",
        context_length: 1_000_000,
        top_provider: { max_completion_tokens: 64_000 },
        architecture: { input_modalities: ["text", "image"] },
        supported_parameters: ["tools", "reasoning"],
        pricing: { prompt: "0.000002", completion: "0.00001", overrides: [{ min_prompt_tokens: 150_000 }] },
      },
      {
        id: "deepseek/deepseek-r1",
        name: "DeepSeek R1",
        context_length: 163_840,
        top_provider: { max_completion_tokens: 16_384 },
        architecture: { input_modalities: ["text"] },
        supported_parameters: ["tools", "reasoning"],
        pricing: { prompt: "0.0000005", completion: "0.000002", overrides: [{ min_prompt_tokens: 64_000 }] },
      },
    ],
  }));

  // Force one transaction retry to verify the network read happens before the transaction, never inside it.
  const realTransact = a.ctx.docs.transact.bind(a.ctx.docs);
  let conflicted = false;
  const { ConditionFailedError } = await import("@botyard/core");
  vi.spyOn(a.ctx.docs, "transact").mockImplementation(async (pk, ops) => {
    if (!conflicted) {
      conflicted = true;
      throw new ConditionFailedError("simulated workspace conflict");
    }
    return realTransact(pk, ops);
  });

  const res = await a.request("POST", "quick-setup", { providerId: "or" });
  expect(res.status).toBe(200);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const first = (await res.json()) as { profiles: ModelProfile[]; policy: ModelPolicy };
  expect(first.profiles.map(p => p.model)).toEqual(["openai/gpt-6-luna", "anthropic/claude-sonnet-5.6", "openrouter/auto"]);
  expect(first.profiles[1]).toMatchObject({
    contextTokens: 1_000_000,
    workingTokens: 150_000,
    supports: { tools: true, images: true, reasoning: true },
  });

  // The preset keeps reasoning off for the fast model even though OpenRouter lists it.
  expect(first.profiles[0]!.supports.reasoning).toBe(false);
  // The listed output limit is not saved: a profile's limit is what every call would ask for.
  for (const profile of first.profiles) expect(profile).not.toHaveProperty("maxOutputTokens");

  // Named model taken from the list gets its real context, workingTokens and capabilities instead of 128,000.
  const namedRes = await a.request("POST", "quick-setup", { providerId: "or", complexModel: "deepseek/deepseek-r1" });
  expect(namedRes.status).toBe(200);
  const named = (await namedRes.json()) as { profiles: ModelProfile[] };
  expect(named.profiles[0]!.id).toBe(first.profiles[0]!.id);
  expect(named.profiles[1]!.id).toBe(first.profiles[1]!.id);
  expect(named.profiles[2]).toMatchObject({
    model: "deepseek/deepseek-r1",
    label: "DeepSeek R1 (or)",
    contextTokens: 163_840,
    workingTokens: 64_000,
    supports: { tools: true, images: false, reasoning: true },
  });

  // If the list cannot be read, quickSetup uses the preset as is.
  await provider(a.ctx.docs, "or_offline", "openrouter");
  fetcher.mockResolvedValueOnce(new Response("down", { status: 503 }));
  const offlineRes = await a.request("POST", "quick-setup", { providerId: "or_offline" });
  expect(offlineRes.status).toBe(200);
  const offline = (await offlineRes.json()) as { profiles: ModelProfile[] };
  expect(offline.profiles.map(p => p.model)).toEqual(["openai/gpt-6-luna", "anthropic/claude-sonnet-5.6", "anthropic/claude-opus-5.6"]);
  expect(offline.profiles.map(p => p.workingTokens)).toEqual([200_000, 200_000, 200_000]);
});
