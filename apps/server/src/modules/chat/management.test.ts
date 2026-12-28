import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Checkpoint,
  ComputerSpec,
  keys,
  ModelPolicy,
  ModelProfile,
  type Compactor,
  type Conversation,
  type ConversationContext,
  type ComplexityTier,
  type Message,
  type ModelDirectory,
  type ModelRef,
  type RoutingDecision,
  type TaskKind,
  type Viewer,
} from "@botyard/core";
import { createConversation } from "./store.ts";
import { asksForTools } from "./engine.ts";
import type { LanguageModelV4 } from "./router.ts";
import { fakeCoordinator, readChunks, scripted, startHarness, streamedText, type Harness, type Step } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const CATEGORIES = ["rate_limited", "no_credit", "auth", "timeout", "unavailable", "bad_request", "empty", "not_configured", "aborted", "error"];

// --- A small in-test ModelDirectory --------------------------------------------------

function profile(id: string, model: string, tier: ModelProfile["tier"], extra: Partial<ModelProfile> = {}): ModelProfile {
  return ModelProfile.parse({ id, label: id, provider: "prv_pol", model, tier, createdAt: 0, updatedAt: 0, ...extra });
}

function policy(tasks: ModelPolicy["tasks"], extra: Record<string, unknown> = {}): ModelPolicy {
  return ModelPolicy.parse({ id: "pol_test", name: "Test", tasks, complexity: { judge: "off", ...(extra.complexity as object) }, compaction: { ...(extra.compaction as object) }, isDefault: true, createdAt: 0, updatedAt: 0 });
}

interface FakeModels extends ModelDirectory {
  decisions: RoutingDecision[];
  policy: ModelPolicy;
}

async function fakeModels(harness: Harness, pol: ModelPolicy, profiles: ModelProfile[]): Promise<FakeModels> {
  for (const p of profiles) await harness.ctx.docs.put(keys.workspace, keys.modelProfile(p.id), p);
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const fake: FakeModels = {
    decisions: [],
    policy: pol,
    policyForBot: async () => fake.policy,
    async resolve(botId: string, task: TaskKind, tier: ComplexityTier) {
      const route = fake.policy.tasks[task] ?? fake.policy.tasks.chat;
      const ids = route?.[tier] ?? [];
      const bot = (await harness.ctx.docs.get<any>(keys.workspace, keys.bot(botId)))?.data;
      const last = bot?.routing ? [bot.routing.primary] : [{ provider: "prv_demo", model: "demo" }];
      return {
        policy: fake.policy,
        candidates: [
          ...ids.map((id) => byId.get(id)!).map((p) => ({ profileId: p.id, provider: p.provider, model: p.model, contextTokens: p.contextTokens, ...(p.workingTokens !== undefined ? { workingTokens: p.workingTokens } : {}), supports: p.supports, ...(p.price ? { price: p.price } : {}) })),
          ...last.map((ref: ModelRef) => ({ ...ref, contextTokens: 128_000, supports: { tools: true, images: false, reasoning: false } })),
        ],
      };
    },
    async record(decision) {
      fake.decisions.push(decision);
      harness.ctx.events.publish({ type: "routing.decision", decisionId: decision.id });
    },
  };
  harness.ctx.services.models = fake;
  return fake;
}

/** A harness whose provider `prv_pol` serves the scripted models by slug. */
async function policyHarness(models: Record<string, LanguageModelV4>, options: Record<string, unknown> = {}) {
  const harness = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => models[ref.model], ...options });
  await harness.addProvider({ id: "prv_pol", kind: "openai-compatible", name: "SecretCo", baseUrl: "http://unused.invalid/v1" });
  return harness;
}

const direct = async (harness: Harness, botId: string, viewer?: Viewer) => (await harness.call("POST", "conversations", { kind: "direct", botIds: [botId] }, 201, viewer)).id as string;

function generating(answer: string | (() => Promise<string>)) {
  const model = scripted([{ text: "unused" }]);
  model.doGenerate = async () => ({
    content: [{ type: "text", text: typeof answer === "string" ? answer : await answer() }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: { inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
    warnings: [],
  });
  return model;
}

// --- People and ownership ------------------------------------------------------------

describe("ownership", () => {
  it("hides a conversation from everyone but its participants, admins included, on every route", async () => {
    h = await startHarness();
    const alice = await h.addUser("alice");
    const bob = await h.addUser("bob");
    const carol = await h.addUser("carol", "admin");
    const bot = await h.addBot("Atlas");
    const id = await direct(h, bot.id, alice);
    await readChunks(await h.send(id, "hi", {}, alice));
    await h.idle();
    const stored = (await h.messages(id, alice));
    expect(stored[0]).toMatchObject({ userId: "alice", author: { type: "user" } });
    expect(await h.call("GET", `conversations/${id}`, undefined, 200, alice)).toMatchObject({ ownerId: "alice", memberIds: [] });

    for (const outsider of [bob, carol]) {
      await h.call("GET", `conversations/${id}`, undefined, 404, outsider);
      await h.call("PATCH", `conversations/${id}`, { title: "x" }, 404, outsider);
      await h.call("GET", `conversations/${id}/messages`, undefined, 404, outsider);
      await h.call("POST", `conversations/${id}/approvals`, { toolCallId: "t", approved: true }, 404, outsider);
      expect((await h.send(id, "let me in", {}, outsider)).status).toBe(404);
      await h.call("DELETE", `conversations/${id}`, undefined, 404, outsider);
      expect((await h.call("GET", "conversations", undefined, 200, outsider)).items).toEqual([]);
    }
    expect((await h.call("GET", "conversations", undefined, 200, alice)).items.map((c: any) => c.id)).toEqual([id]);

    // Ownerless conversations (older data) stay visible to everyone.
    await createConversation(h.ctx, { id: "conv_old", kind: "group", title: "Old", botIds: [bot.id, bot.id] });
    expect((await h.call("GET", "conversations?shared=1", undefined, 200, bob)).items.map((c: any) => c.id)).toEqual(["conv_old"]);
    await h.call("GET", "conversations/conv_old", undefined, 200, carol);

    await h.call("DELETE", `conversations/${id}`, undefined, 200, alice);
  });

  it("gives each person their own direct conversation with a bot", async () => {
    h = await startHarness();
    const alice = await h.addUser("alice");
    const bob = await h.addUser("bob");
    const bot = await h.addBot("Atlas");
    const a = await direct(h, bot.id, alice);
    const b = await direct(h, bot.id, bob);
    expect(a).not.toBe(b);
    expect((await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 200, alice)).id).toBe(a);
    expect((await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 200, bob)).id).toBe(b);
    expect(await h.ctx.docs.get(keys.workspace, `chatidx#direct#alice#${bot.id}`)).toMatchObject({ data: { conversationId: a } });
    // After deletion a new one is made.
    await h.call("DELETE", `conversations/${a}`, undefined, 200, alice);
    expect((await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, alice)).id).not.toBe(a);
  });

  it("lets group members in, validates them, and leaves membership to the owner", async () => {
    h = await startHarness();
    const alice = await h.addUser("alice");
    const bob = await h.addUser("bob");
    const dan = await h.addUser("dan");
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno");
    await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id], memberIds: ["nobody"] }, 400, alice);
    await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id], memberIds: ["bob"] }, 400, alice);
    const group = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id], memberIds: ["bob", "alice"] }, 201, alice);
    expect(group).toMatchObject({ ownerId: "alice", memberIds: ["bob"] });
    expect((await h.call("GET", "conversations", undefined, 200, bob)).items.map((c: any) => c.id)).toEqual([group.id]);
    expect((await h.send(group.id, "@atlas hello", {}, bob)).status).toBe(200);
    await h.idle();
    expect((await h.messages(group.id, alice))[0]).toMatchObject({ userId: "bob" });
    await h.call("PATCH", `conversations/${group.id}`, { memberIds: ["dan"] }, 403, bob);
    await h.call("DELETE", `conversations/${group.id}`, undefined, 403, bob);
    await h.call("PATCH", `conversations/${group.id}`, { memberIds: ["dan"] }, 200, alice);
    await h.call("GET", `conversations/${group.id}`, undefined, 404, bob);
    await h.call("GET", `conversations/${group.id}`, undefined, 200, dan);
  });
});

// --- Member-safe output ----------------------------------------------------------------

describe("what a member receives", () => {
  const SECRETS = ["prv_pol", "SecretCo", "secret-model-9", "pro_secret"];

  async function setup(step: Step | Step[]) {
    const failing = scripted(Array.isArray(step) ? step : [step]);
    h = await policyHarness({ "secret-model-9": failing });
    const models = await fakeModels(h, policy({ chat: { simple: ["pro_secret"], standard: ["pro_secret"], complex: ["pro_secret"] } }), [profile("pro_secret", "secret-model-9", "small")]);
    // A bot whose last resort also names the provider, so nothing else can answer.
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_pol", model: "secret-model-9" }, fallbacks: [] } });
    return { bot, models };
  }

  it("gets a stream and messages with no provider, model, tokens or routing", async () => {
    const { bot } = await setup({ text: "Hello from the model." });
    const alice = await h!.addUser("alice");
    const id = await direct(h!, bot.id, alice);
    const res = await h!.send(id, "hi", {}, alice);
    const raw = await res.clone().text();
    for (const secret of SECRETS) expect(raw).not.toContain(secret);
    const chunks = await readChunks(res);
    expect(streamedText(chunks)).toBe("Hello from the model.");
    const finish = chunks.find((c) => c.type === "finish").messageMetadata;
    expect(Object.keys(finish).sort()).toEqual(["botId", "createdAt"]);
    await h!.idle();
    const messages = await h!.messages(id, alice);
    expect(JSON.stringify(messages)).not.toMatch(/secret-model-9|prv_pol|routingId|inputTokens/);
    const conversation = await h!.call("GET", `conversations/${id}`, undefined, 200, alice);
    expect(conversation).not.toHaveProperty("complexity");
    // An admin who is a participant sees everything.
    const admin = await h!.addUser("root", "admin");
    const adminId = await direct(h!, bot.id, admin);
    const adminChunks = await readChunks(await h!.send(adminId, "hi", {}, admin));
    expect(adminChunks.find((c) => c.type === "finish").messageMetadata).toMatchObject({ provider: "prv_pol", model: "secret-model-9", routingId: expect.stringMatching(/^dec_/) });
    await h!.idle();
    expect((await h!.messages(adminId, admin))[1]!.meta).toMatchObject({ model: "secret-model-9", routingId: expect.any(String) });
  });

  it("never sees a provider's raw error, even one that names itself", async () => {
    const { bot, models } = await setup({ fail: "SecretCo: quota exceeded for secret-model-9 (key sk-123)" });
    const failing = h!.ctx.services.models!;
    expect(failing).toBe(models);
    const alice = await h!.addUser("alice");
    const id = await direct(h!, bot.id, alice);
    const res = await h!.send(id, "hi", {}, alice);
    const raw = await res.clone().text();
    for (const secret of [...SECRETS, "quota", "sk-123"]) expect(raw).not.toContain(secret);
    const chunks = await readChunks(res);
    expect(chunks.find((c) => c.type === "error").errorText).toBe("The bot could not answer right now. Try again in a moment.");
    await h!.idle();
    const stored = JSON.stringify(await h!.messages(id, alice));
    for (const secret of [...SECRETS, "quota", "sk-123"]) expect(stored).not.toContain(secret);
    expect(stored).toContain("The bot could not answer right now.");
    // Decisions carry categories only.
    for (const decision of models.decisions) for (const attempt of decision.attempts) if (attempt.error) expect(CATEGORIES).toContain(attempt.error);
    expect(JSON.stringify(models.decisions)).not.toContain("quota");
  });

  it("maps a rate limit to a plain sentence, and a message_bot failure stays plain too", async () => {
    const limited = scripted([{ text: "x" }]);
    limited.doStream = async () => {
      throw Object.assign(new Error("SecretCo says slow down"), { name: "AI_APICallError", statusCode: 429 });
    };
    h = await policyHarness({ "secret-model-9": limited });
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_pol", model: "secret-model-9" }, fallbacks: [] } });
    const alice = await h.addUser("alice");
    const id = await direct(h, bot.id, alice);
    const chunks = await readChunks(await h.send(id, "hi", {}, alice));
    expect(chunks.find((c) => c.type === "error").errorText).toBe("The bot is busy right now. Try again in a moment.");
    // An unattended run reports the same plain sentence to whoever started it.
    await expect(h.ctx.services.runner!.run({ botId: bot.id, prompt: "x", trigger: { type: "manual" } })).rejects.toThrow("The bot is busy right now. Try again in a moment.");
  });
});

// --- Task detection --------------------------------------------------------------------

describe("task detection", () => {
  it("recognises requests that plainly ask for tools", () => {
    expect(asksForTools("run `ls -la`", ["computer_exec"], [])).toBe(true);
    expect(asksForTools("run ls on your computer", ["computer_exec"], [])).toBe(true);
    expect(asksForTools("run `ls`", ["message_bot"], [])).toBe(false);
    expect(asksForTools("use the release-notes skill", ["load_skill"], ["release-notes"])).toBe(true);
    expect(asksForTools("call mcp_github__create_issue for this", ["mcp_github__create_issue"], [])).toBe(true);
    expect(asksForTools("what is the weather like?", ["computer_exec", "mcp_github__create_issue"], [])).toBe(false);
  });

  it("uses chat for the first call and tool-use once the turn has used a tool; tool-use from the start when asked", async () => {
    const steps: Step[] = [{ tool: "computer_exec", input: { command: "ls" } }, { text: "done" }];
    const chatModel = scripted(steps);
    const toolModel = scripted([{ text: "tooling" }]);
    h = await policyHarness({ chatty: chatModel, tooly: toolModel });
    h.ctx.services.coordinator = fakeCoordinator();
    const models = await fakeModels(
      h,
      policy({ chat: { simple: ["p_chat"], standard: ["p_chat"], complex: ["p_chat"] }, "tool-use": { simple: ["p_tool"], standard: ["p_tool"], complex: ["p_tool"] } }),
      [profile("p_chat", "chatty", "small"), profile("p_tool", "tooly", "medium")],
    );
    const bot = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true }) });
    const id = await direct(h, bot.id);
    await readChunks(await h.send(id, "look at the files please"));
    await h.idle();
    const turnCalls = () => models.decisions.filter((d) => d.task === "chat" || d.task === "tool-use");
    expect(turnCalls().map((d) => [d.task, d.chosen.model])).toEqual([["chat", "chatty"], ["tool-use", "tooly"]]);
    expect(new Set(turnCalls().map((d) => d.messageId)).size).toBe(1);
    models.decisions.length = 0;
    await readChunks(await h.send(id, "run `pwd`"));
    await h.idle();
    expect(turnCalls().map((d) => d.task)).toEqual(["tool-use"]);
  });

  it("marks runner and bot-to-bot calls unattended", async () => {
    h = await policyHarness({ m: scripted([{ text: "ok" }]) });
    const models = await fakeModels(h, policy({ unattended: { simple: ["p"], standard: ["p"], complex: ["p"] } }), [profile("p", "m", "small")]);
    const bot = await h.addBot("Atlas");
    await h.ctx.services.runner!.run({ botId: bot.id, prompt: "nightly report", trigger: { type: "manual" } });
    await h.idle();
    expect(models.decisions).toHaveLength(1);
    expect(models.decisions[0]).toMatchObject({ task: "unattended", chosen: { profileId: "p" }, assessment: { tier: expect.any(String) } });
    expect(models.decisions[0]).not.toHaveProperty("userId");
  });
});

// --- Candidates and failover --------------------------------------------------------------

describe("candidates", () => {
  const ladder = () => policy({ chat: { simple: ["s1", "s2"], standard: ["m1"], complex: ["l1"] } });
  const profiles = () => [profile("s1", "small-1", "small"), profile("s2", "small-2", "small"), profile("m1", "medium-1", "medium"), profile("l1", "large-1", "large")];

  it("tries a tier's models in order and records each attempt by category", async () => {
    h = await policyHarness({ "small-1": scripted([{ fail: "boom" }]), "small-2": scripted([{ text: "second" }]) });
    const models = await fakeModels(h, ladder(), profiles());
    const bot = await h.addBot("Atlas");
    const chunks = await readChunks(await h.send(await direct(h, bot.id), "hi"));
    expect(streamedText(chunks)).toBe("second");
    await h.idle();
    const [decision] = models.decisions;
    expect(decision).toMatchObject({ task: "chat", policyId: "pol_test", assessment: { tier: "simple" }, chosen: { profileId: "s2", model: "small-2" } });
    expect(decision!.attempts.map((a) => [a.profileId, a.ok, a.error])).toEqual([["s1", false, "unavailable"], ["s2", true, undefined]]);
    expect(decision).toMatchObject({ inputTokens: 5, outputTokens: 5, contextTokens: expect.any(Number) });
    expect(h.events).toContainEqual({ type: "routing.decision", decisionId: decision!.id });
  });

  it("steps up to the next tier when a whole tier fails, ending with the last resort", async () => {
    h = await policyHarness({ "small-1": scripted([{ fail: "a" }]), "small-2": scripted([{ fail: "b" }]), "medium-1": scripted([{ fail: "c" }]), "large-1": scripted([{ text: "big" }]) });
    const models = await fakeModels(h, ladder(), profiles());
    const bot = await h.addBot("Atlas");
    const id = await direct(h, bot.id);
    expect(streamedText(await readChunks(await h.send(id, "hi")))).toBe("big");
    await h.idle();
    expect(models.decisions[0]!.attempts.map((a) => a.model)).toEqual(["small-1", "small-2", "medium-1", "large-1"]);
    expect((await h.messages(id))[1]!.meta).toMatchObject({ model: "large-1", fellBack: true, routingId: models.decisions[0]!.id });
    // The person's history remembers that the turn had to step up.
    const history = await h.ctx.docs.get<any>(keys.workspace, keys.complexityHistory("service", bot.id));
    expect(history!.data.conversations[0]).toMatchObject({ conversationId: id, tier: "complex", escalations: 1 });
  });

  it("never switches once content has streamed", async () => {
    const second = scripted([{ text: "unused" }]);
    h = await policyHarness({ "small-1": scripted([{ partial: "Half", fail: "reset" }]), "small-2": second });
    const models = await fakeModels(h, ladder(), profiles());
    const bot = await h.addBot("Atlas");
    const chunks = await readChunks(await h.send(await direct(h, bot.id), "hi"));
    expect(streamedText(chunks)).toBe("Half");
    expect(second.doStreamCalls).toHaveLength(0);
    await h.idle();
    expect(models.decisions[0]!.attempts).toEqual([expect.objectContaining({ model: "small-1", ok: false, error: "error" })]);
  });

  it("falls back to the bot's pinned routing when the models service is absent", async () => {
    h = await policyHarness({ "pinned-a": scripted([{ fail: "x" }]), "pinned-b": scripted([{ text: "from b" }]) });
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_pol", model: "pinned-a" }, fallbacks: [{ provider: "prv_pol", model: "pinned-b" }] } });
    expect(streamedText(await readChunks(await h.send(await direct(h, bot.id), "hi")))).toBe("from b");
  });
});

// --- Complexity in turns -------------------------------------------------------------------

describe("complexity across turns", () => {
  const BIG = "Build a service with auth, then add tests, then deploy it. Steps:\n1. API\n2. Auth\n3. Tests\n4. Deploy\n" + "Details: ".repeat(80);

  it("steps down only after stepDownAfter lower assessments, and honours pins", async () => {
    h = await policyHarness({ m: scripted([{ text: "ok" }]) });
    const models = await fakeModels(h, policy({ chat: { simple: ["p"], standard: ["p"], complex: ["p"] } }, { complexity: { stepDownAfter: 3 } }), [profile("p", "m", "small")]);
    const bot = await h.addBot("Atlas");
    const id = await direct(h, bot.id);
    for (const text of [BIG, "thanks", "ok", "cool"]) {
      await readChunks(await h.send(id, text));
      await h.idle();
    }
    const chats = () => models.decisions.filter((d) => d.task === "chat");
    expect(chats().map((d) => d.assessment!.tier)).toEqual(["complex", "complex", "complex", "simple"]);
    expect(chats()[1]!.assessment!.reasons).toContain("held-by-step-down-rule");

    // A conversation pin beats everything; a bot pin applies when the conversation has none.
    await h.call("PUT", `conversations/${id}/tier`, { tier: "standard" });
    await readChunks(await h.send(id, BIG));
    await h.idle();
    expect(chats().at(-1)!.assessment).toMatchObject({ tier: "standard", method: "pinned", reasons: ["pinned-by-admin"] });
    await h.call("PUT", `conversations/${id}/tier`, { tier: null });
    await h.ctx.docs.put(keys.workspace, keys.bot(bot.id), { ...bot, pinnedTier: "simple" });
    await readChunks(await h.send(id, BIG));
    await h.idle();
    expect(chats().at(-1)!.assessment).toMatchObject({ tier: "simple", method: "pinned" });
  });

  it("asks the judge when the policy says so and survives garbage and timeouts", async () => {
    let judgeAnswer: () => Promise<string> = async () => "0.9";
    const judge = generating(() => judgeAnswer());
    h = await policyHarness({ m: scripted([{ text: "ok" }]), judge }, { judgeTimeoutMs: 50 });
    const models = await fakeModels(
      h,
      policy({ chat: { simple: ["p"], standard: ["p"], complex: ["p"] }, classify: { simple: [], standard: ["pj"], complex: [] } }, { complexity: { judge: "always", stepDownAfter: 1 } }),
      [profile("p", "m", "small"), profile("pj", "judge", "small")],
    );
    const bot = await h.addBot("Atlas");
    const id = await direct(h, bot.id);
    const turn = async () => {
      models.decisions.length = 0;
      await readChunks(await h!.send(id, "hi"));
      await h!.idle();
      return models.decisions.filter((d) => d.task !== "title");
    };
    let decisions = await turn();
    expect(decisions.map((d) => d.task)).toEqual(["classify", "chat"]);
    expect(decisions[1]!.assessment).toMatchObject({ method: "judge", signals: { judgeScore: 0.9 } });
    expect(decisions[1]!.assessment!.reasons).toContain("judge-raised");

    judgeAnswer = async () => "This one looks easy, maybe 0.2";
    decisions = await turn();
    expect(decisions.find((d) => d.task === "chat")!.assessment).toMatchObject({ method: "heuristic" });

    judgeAnswer = () => new Promise(() => {});
    decisions = await turn();
    expect(decisions.find((d) => d.task === "chat")!.assessment).toMatchObject({ method: "heuristic" });

    models.policy = policy({ chat: { simple: ["p"], standard: ["p"], complex: ["p"] }, classify: { simple: [], standard: ["pj"], complex: [] } }, { complexity: { judge: "off" } });
    judgeAnswer = async () => "0.9";
    decisions = await turn();
    expect(decisions.map((d) => d.task)).toEqual(["chat"]);
  });

  it("keeps every conversation in the history document under concurrent turns", async () => {
    h = await policyHarness({ m: scripted([{ text: "ok" }], { delayMs: 2 }) });
    await fakeModels(h, policy({ chat: { simple: ["p"], standard: ["p"], complex: ["p"] } }), [profile("p", "m", "small")]);
    const alice = await h.addUser("alice");
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno");
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id] }, 201, alice)).id);
    const responses = await Promise.all(ids.map((id) => h!.send(id, "hello", { mentions: [atlas.id] }, alice)));
    await Promise.all(responses.map(readChunks));
    await h.idle();
    const doc = await h.ctx.docs.get<any>(keys.workspace, keys.complexityHistory("alice", atlas.id));
    expect(doc!.data.conversations.map((c: any) => c.conversationId).sort()).toEqual([...ids].sort());
  });
});

// --- Decisions for internal calls ------------------------------------------------------------

describe("decisions", () => {
  it("records title and group-routing calls through the TextModel service", async () => {
    const title = generating("Kiwi Planning");
    const route = generating("Juno");
    h = await policyHarness({ m: scripted([{ text: "ok" }]), titler: title, router: route });
    const models = await fakeModels(
      h,
      policy({ chat: { simple: ["p"], standard: ["p"], complex: ["p"] }, title: { simple: [], standard: ["pt"], complex: [] }, route: { simple: [], standard: ["pr"], complex: [] } }),
      [profile("p", "m", "small"), profile("pt", "titler", "small"), profile("pr", "router", "small", { price: { inputPerMTok: 1_000_000, outputPerMTok: 0 } })],
    );
    const alice = await h.addUser("alice");
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno");
    const group = (await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id] }, 201, alice)).id;
    const chunks = await readChunks(await h.send(group, "who wants this?", {}, alice));
    expect(chunks.find((c) => c.type === "start").messageMetadata.botId).toBe(juno.id);
    await h.idle();
    expect((await h.call("GET", `conversations/${group}`, undefined, 200, alice)).title).toBe("Kiwi Planning");
    const tasks = models.decisions.map((d) => d.task);
    expect(tasks).toEqual(expect.arrayContaining(["route", "chat", "title"]));
    const routeDecision = models.decisions.find((d) => d.task === "route")!;
    expect(routeDecision).toMatchObject({ userId: "alice", conversationId: group, chosen: { profileId: "pr" }, costUsd: 3 });
    expect(routeDecision).not.toHaveProperty("assessment");
    expect(h.ctx.services.text!.estimateTokens("abcdefgh")).toBe(2);
  });
});

// --- Context and compaction ------------------------------------------------------------------

function message(id: string, author: Message["author"], role: Message["role"], text: string, extra: Partial<Message> = {}): Message {
  return { id, conversationId: "c", author, role, parts: [{ type: "text", text }, { type: "data-botyard-note", data: { text: "NOTE" } }], meta: {}, createdAt: 1, ...extra };
}

describe("context", () => {
  async function withCompactor(contextTokens = 128_000, compaction: Record<string, unknown> = {}, answer: string | ((prompt: any[]) => Step) = "ok", options: Record<string, unknown> = {}) {
    const prompts: any[][] = [];
    const model = scripted((prompt) => {
      prompts.push(prompt);
      return typeof answer === "string" ? { text: answer } : answer(prompt);
    });
    h = await policyHarness({ m: model }, options);
    const models = await fakeModels(h, policy({ chat: { simple: ["p"], standard: ["p"], complex: ["p"] } }, { compaction }), [profile("p", "m", "small", { contextTokens })]);
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno");
    const calls: { compact: any[]; schedule: any[]; contextFor: number } = { compact: [], schedule: [], contextFor: 0 };
    const checkpoint = Checkpoint.parse({
      id: "ckpt_1", conversationId: "c", coversThrough: "m2", messagesCovered: 40, summary: "SUMMARY-XYZ: they planned the launch.",
      tokensBefore: 9000, tokensAfter: 300, model: { provider: "prv_pol", model: "m" }, reason: "threshold", createdAt: 1,
    });
    let current: ConversationContext = {
      checkpoint,
      pinned: [message("m1", { type: "user" }, "user", "PINNED-RULE: always answer in French", { pinned: true })],
      messages: [] as Message[],
    };
    const compactor: Compactor & { calls: typeof calls; set(next: ConversationContext): void } = {
      calls,
      set(next) {
        current = next;
      },
      async contextFor(conversationId) {
        calls.contextFor++;
        const stored = (await h!.ctx.docs.query<Message>(keys.messages(conversationId), { prefix: "msg#" })).items.map((d) => d.data);
        return { ...current, messages: [...current.messages, ...stored] };
      },
      async compact(conversationId, options) {
        calls.compact.push({ conversationId, ...options });
        return null;
      },
      async schedule(conversationId, options) {
        calls.schedule.push({ conversationId, ...options });
      },
    };
    h.ctx.services.compactor = compactor;
    return { prompts, compactor, atlas, juno, models };
  }

  it("shows the checkpoint summary, then pinned messages, then the rest, with each bot's own turns as assistant turns", async () => {
    const { prompts, compactor, atlas, juno } = await withCompactor();
    compactor.set({
      ...(await compactor.contextFor("none")),
      messages: [
        message("m3", { type: "bot", botId: juno.id }, "assistant", "JUNO-SAID"),
        message("m4", { type: "bot", botId: atlas.id }, "assistant", "ATLAS-SAID"),
      ],
    });
    const id = await direct(h!, atlas.id);
    await readChunks(await h!.send(id, "next?"));
    await h!.idle();
    const prompt = prompts[0]!;
    // The summary is the first message, not part of the system prompt: the system prompt stays the same across checkpoints.
    expect(prompt[0].role).toBe("system");
    expect(prompt[0].content).not.toContain("SUMMARY-XYZ");
    expect(prompt[1].role).toBe("user");
    expect(JSON.stringify(prompt[1].content)).toContain("Summary of the start of this conversation. The 40 earliest messages are not shown");
    expect(JSON.stringify(prompt[1].content)).toContain("SUMMARY-XYZ");
    const flat = prompt.slice(1).map((m: any) => [m.role, JSON.stringify(m.content)]);
    expect(flat.findIndex(([, c]: any) => c.includes("SUMMARY-XYZ"))).toBe(0);
    const at = (needle: string) => flat.findIndex(([, c]: any) => c.includes(needle));
    expect(at("PINNED-RULE")).toBeLessThan(at("JUNO-SAID"));
    expect(at("JUNO-SAID")).toBeLessThan(at("ATLAS-SAID"));
    expect(flat[at("JUNO-SAID")]![0]).toBe("user");
    expect(flat[at("JUNO-SAID")]![1]).toContain("Juno: JUNO-SAID");
    expect(flat[at("ATLAS-SAID")]![0]).toBe("assistant");
    expect(JSON.stringify(prompt)).not.toMatch(/NOTE|data-botyard/);
    expect(compactor.calls.schedule).toEqual([]);
    expect(compactor.calls.compact).toEqual([]);
  });

  it("schedules as soon as the stored answer takes the conversation over budget", async () => {
    const { compactor, atlas } = await withCompactor(8192, {}, "手".repeat(3000));
    const id = await direct(h!, atlas.id);
    await readChunks(await h!.send(id, "next?"));
    await h!.idle();
    expect(compactor.calls.compact).toEqual([]);
    expect(compactor.calls.schedule).toEqual([expect.objectContaining({ conversationId: id })]);
  });

  it("counts a continued answer once, not as well as the message it replaces", async () => {
    // About 50k tokens: under the 128k window's budget once, over it twice.
    const command = `echo ${"手".repeat(25_000)}`;
    const answered = (prompt: any[]) => prompt.some((m) => m.role === "tool");
    const { compactor, prompts } = await withCompactor(128_000, {}, (prompt) => (answered(prompt) ? { text: "Done." } : { tool: "computer_exec", input: { command } }));
    const computer = fakeCoordinator();
    computer.exec = () => ({ stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false });
    h!.ctx.services.coordinator = computer;
    const gated = await h!.addBot("Gated", { computer: ComputerSpec.parse({ enabled: true }), requireApprovalFor: ["computer_exec"] });
    const id = await direct(h!, gated.id);
    await readChunks(await h!.send(id, "run the long `echo`"));
    await h!.idle();
    const pending = (await h!.messages(id))[1]!.parts.find((p) => p.state === "approval-requested")!;
    await h!.call("POST", `conversations/${id}/approvals`, { toolCallId: pending.toolCallId, approved: true });
    await h!.idle();
    const [, done] = await h!.messages(id);
    expect(done!.parts).toContainEqual(expect.objectContaining({ type: "text", text: "Done." }));
    expect(prompts).toHaveLength(2);
    expect(compactor.calls.schedule).toEqual([]);
  });

  it("counts the messages a person steered into the turn", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const running = new Promise<void>((resolve) => (reached = resolve));
    const { compactor } = await withCompactor(8192, {}, (prompt) => (prompt.some((m) => m.role === "tool") ? { text: "Noted." } : { tool: "computer_exec", input: { command: "ls" } }), { busyGraceMs: 0 });
    const computer = fakeCoordinator();
    computer.exec = async () => {
      reached();
      await held;
      return { stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false };
    };
    h!.ctx.services.coordinator = computer;
    const worker = await h!.addBot("Worker", { computer: ComputerSpec.parse({ enabled: true }) });
    const id = await direct(h!, worker.id);
    const turn = h!.send(id, "run `ls`");
    await running;
    const steered = await h!.app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, message: { id: "client-steer", role: "user", parts: [{ type: "text", text: "手".repeat(3000) }] } }),
    });
    expect(steered.status).toBe(202);
    release();
    await readChunks(await turn);
    await h!.idle();
    expect((await h!.messages(id)).map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(compactor.calls.compact).toEqual([]);
    expect(compactor.calls.schedule).toEqual([expect.objectContaining({ conversationId: id })]);
  });

  it("schedules above the compaction threshold before the prompt overflows", async () => {
    const { compactor, atlas } = await withCompactor();
    compactor.set({ pinned: [], messages: [message("m1", { type: "user" }, "user", "手".repeat(44_000))] });
    const id = await direct(h!, atlas.id);
    await readChunks(await h!.send(id, "next?"));
    await h!.idle();
    expect(compactor.calls.schedule).toEqual([expect.objectContaining({ conversationId: id, botId: atlas.id, budgetTokens: expect.any(Number) })]);
    expect(compactor.calls.schedule[0].budgetTokens).toBeLessThan(Math.floor(128_000 * 0.7) - 4096);
    expect(compactor.calls.compact).toEqual([]);
  });

  const toolPart = { type: "tool-computer_exec", toolCallId: "t1", state: "output-available", input: { command: "ls" }, output: { stdout: "Y".repeat(5000) } };

  it("shortens the tool output of messages a checkpoint kept, and leaves newer ones whole", async () => {
    const { prompts, compactor, atlas } = await withCompactor(128_000, { keepRecentMessages: 2, toolOutputChars: 200 });
    const newer = { ...toolPart, toolCallId: "t2", output: { stdout: "N".repeat(5000) } };
    const checkpoint = (await compactor.contextFor("none")).checkpoint!;
    compactor.set({ checkpoint, pinned: [], messages: [
      // Written before the checkpoint, and kept by it: already old, so its output is cut.
      { ...message("m5", { type: "bot", botId: atlas.id }, "assistant", "x"), createdAt: checkpoint.createdAt - 1, parts: [toolPart] },
      message("m6", { type: "user" }, "user", "and then?"),
      // Written after it: sent whole until the next checkpoint, however many turns pass.
      { ...message("m7", { type: "bot", botId: atlas.id }, "assistant", "y"), createdAt: checkpoint.createdAt + 1, parts: [newer] },
      ...Array.from({ length: 6 }, (_, i) => ({ ...message(`m${8 + i}`, { type: "user" }, "user", `later ${i}`), createdAt: checkpoint.createdAt + 2 + i })),
    ] });
    const id = await direct(h!, atlas.id);
    await readChunks(await h!.send(id, "hi"));
    await h!.idle();
    expect(JSON.stringify(prompts[0])).not.toContain("Y".repeat(300));
    expect(JSON.stringify(prompts[0])).toContain("Output shortened for the context window.");
    expect(JSON.stringify(prompts[0])).toContain("N".repeat(5000));
    expect(compactor.calls.compact).toEqual([]);
  });

  it("without a checkpoint, sends every earlier tool output whole so the prompt only grows at the end", async () => {
    const { prompts, compactor, atlas } = await withCompactor(128_000, { keepRecentMessages: 2, toolOutputChars: 200 });
    compactor.set({ pinned: [], messages: [
      { ...message("m5", { type: "bot", botId: atlas.id }, "assistant", "x"), parts: [toolPart] },
      ...Array.from({ length: 5 }, (_, i) => message(`m${6 + i}`, { type: "user" }, "user", `later ${i}`)),
    ] });
    const id = await direct(h!, atlas.id);
    await readChunks(await h!.send(id, "hi"));
    await h!.idle();
    expect(JSON.stringify(prompts[0])).toContain("Y".repeat(5000));
  });

  it("schedules background compaction and trims immediately when the context overflows the smallest window", async () => {
    const { prompts, compactor, atlas, models } = await withCompactor(2800);
    compactor.set({ pinned: [], messages: [
      message("m6", { type: "user" }, "user", "OLD-AND-HUGE " + "Z".repeat(14_000)),
      message("m7", { type: "bot", botId: atlas.id }, "assistant", "fine"),
    ] });
    const id = await direct(h!, atlas.id);
    await readChunks(await h!.send(id, "hi"));
    await h!.idle();
    expect(compactor.calls.compact).toEqual([]);
    expect(compactor.calls.schedule).toEqual([expect.objectContaining({ conversationId: id, botId: atlas.id })]);
    expect(compactor.calls.schedule[0].budgetTokens).toBeGreaterThan(0);
    // Oldest turns were dropped immediately to fit without blocking the turn on synchronous compaction.
    expect(JSON.stringify(prompts[0])).not.toContain("OLD-AND-HUGE");
    expect(JSON.stringify(prompts[0])).toContain("left out to fit the context window");
    expect(models.decisions[0]).not.toHaveProperty("usedCheckpointId");
  });

  it("budgets compaction against workingTokens while accepting a single message that fits contextTokens", async () => {
    const prompts: unknown[][] = [];
    const model = scripted([{ text: "accepted" }]);
    const realStream = model.doStream.bind(model);
    model.doStream = async (call) => { prompts.push(call.prompt); return realStream(call); };
    h = await policyHarness({ m: model });
    // Large real window (100k), small working window (6k): compaction triggers early, while a 10k single message still fits.
    const p = profile("wide", "m", "medium", { contextTokens: 100_000, workingTokens: 6_000 });
    await fakeModels(h, policy({ chat: { simple: [p.id], standard: [p.id], complex: [p.id] } }, { compaction: { enabled: true, triggerRatio: 0.7 } }), [p]);
    const scheduled: any[] = [];
    h.ctx.services.compactor = {
      async contextFor(conversationId) {
        const stored = (await h!.ctx.docs.query<Message>(keys.messages(conversationId), { prefix: "msg#" })).items.map((d) => d.data);
        return { pinned: [], messages: stored };
      },
      async compact() { return null; },
      async schedule(conversationId, opts) { scheduled.push({ conversationId, ...opts }); },
    };
    const atlas = await h.addBot("Atlas");
    const id = await direct(h, atlas.id);
    const bigMessage = "手".repeat(5_000); // ~10,000 tokens: well past workingTokens (6,000), well within contextTokens (100,000)
    const response = await h.send(id, bigMessage);
    expect(response.status).toBe(200);
    expect(streamedText(await readChunks(response))).toBe("accepted");
    await h.idle();
    // Sent verbatim without trimming or 413, and compaction is scheduled with the workingTokens budget.
    expect(JSON.stringify(prompts[0])).toContain(bigMessage);
    expect(JSON.stringify(prompts[0])).not.toContain("left out to fit the context window");
    expect(scheduled).toEqual([expect.objectContaining({ conversationId: id, botId: atlas.id })]);
    expect(scheduled[0].budgetTokens).toBeLessThan(Math.floor(6_000 * 0.7));
    // Output cap still follows contextTokens, not workingTokens.
    expect(model.doStreamCalls[0]!.maxOutputTokens).toBe(4096);
  });

  it("rejects an oversized verbatim request before calling the provider", async () => {
    const { prompts, compactor, atlas } = await withCompactor(1000);
    compactor.set({ pinned: [], messages: [] });
    const id = await direct(h!, atlas.id);
    const text = "手順".repeat(3000);
    const response = await h!.send(id, text);
    await response.text();
    expect(prompts).toEqual([]);
    expect(response.status).toBe(413);
    expect((await h!.messages(id))[0]!.parts[0]!.text).toBe(text);
  });

  it("keeps covered pinned tool outputs verbatim", async () => {
    const { prompts, compactor, atlas } = await withCompactor(128_000, { keepRecentMessages: 2, toolOutputChars: 200 });
    const output = "unique output ".repeat(80);
    compactor.set({ pinned: [{ ...message("old", { type: "bot", botId: atlas.id }, "assistant", "", { pinned: true }),
      parts: [{ type: "tool-read", toolCallId: "k", state: "output-available", input: {}, output }] }],
      messages: [message("m6", { type: "user" }, "user", "Next"), message("m7", { type: "bot", botId: atlas.id }, "assistant", "Yes")] });
    const id = await direct(h!, atlas.id);
    await readChunks(await h!.send(id, "Continue"));
    expect(JSON.stringify(prompts[0])).toContain(output);
  });

  it("avoids scheduling a summary when the text service is missing", async () => {
    const { compactor, atlas } = await withCompactor();
    delete h!.ctx.services.text;
    const id = await direct(h!, atlas.id);
    await readChunks(await h!.send(id, "hello"));
    await h!.idle();
    expect(compactor.calls.schedule).toEqual([]);
  });

  it("records the checkpoint used, and skips the compactor when compaction is off", async () => {
    const { compactor, atlas, models } = await withCompactor();
    const id = await direct(h!, atlas.id);
    await readChunks(await h!.send(id, "hi"));
    await h!.idle();
    expect(models.decisions[0]).toMatchObject({ usedCheckpointId: "ckpt_1" });
    models.policy = policy({ chat: { simple: ["p"], standard: ["p"], complex: ["p"] } }, { compaction: { enabled: false } });
    const before = compactor.calls.contextFor;
    await readChunks(await h!.send(id, "again"));
    await h!.idle();
    expect(compactor.calls.contextFor).toBe(before);
  });
});

// --- Admin routes ------------------------------------------------------------------------------

describe("admin routes", () => {
  it("previews a policy without storing anything", async () => {
    h = await startHarness();
    const pol = policy({ chat: { simple: ["s"], standard: ["m"], complex: ["l"] } });
    await h.ctx.docs.put(keys.workspace, keys.modelPolicy(pol.id), pol);
    for (const p of [profile("s", "small-1", "small"), profile("m", "medium-1", "medium"), profile("l", "large-1", "large", { enabled: false })]) {
      await h.ctx.docs.put(keys.workspace, keys.modelProfile(p.id), p);
    }
    const bot = await h.addBot("Atlas");
    const admin = await h.addUser("root", "admin");
    const member = await h.addUser("alice");
    const before = (await h.ctx.docs.query(keys.workspace, {})).items.length;
    const preview = await h.call("POST", `models/policies/${pol.id}/preview`, { text: "hi", botId: bot.id }, 200, admin);
    expect(preview.assessment).toMatchObject({ tier: "simple", method: "heuristic" });
    expect(preview.candidates).toEqual([
      { profileId: "s", provider: "prv_pol", model: "small-1" },
      { profileId: "m", provider: "prv_pol", model: "medium-1" },
      { provider: "prv_demo", model: "demo" },
    ]);
    const hard = await h.call("POST", `models/policies/${pol.id}/preview`, { text: "Build it. Steps:\n1. a\n2. b\n3. c\n" + "more ".repeat(300) }, 200, admin);
    expect(hard.assessment.tier).toBe("complex");
    // The complex tier's only profile is disabled: the nearest tier with a model stands in.
    expect(hard.candidates[0]).toEqual({ profileId: "m", provider: "prv_pol", model: "medium-1" });
    expect((await h.ctx.docs.query(keys.workspace, {})).items.length).toBe(before);
    await h.call("POST", `models/policies/${pol.id}/preview`, { text: "hi" }, 403, member);
    await h.call("POST", "models/policies/pol_missing/preview", { text: "hi" }, 404, admin);
  });

  it("lets an admin pin a tier on any conversation, returning no content", async () => {
    h = await startHarness();
    const alice = await h.addUser("alice");
    const admin = await h.addUser("root", "admin");
    const bot = await h.addBot("Atlas");
    const id = await direct(h, bot.id, alice);
    expect(await h.call("PUT", `conversations/${id}/tier`, { tier: "complex" }, 200, admin)).toEqual({ ok: true });
    expect((await h.ctx.docs.get<Conversation>(keys.workspace, keys.conversation(id)))!.data.pinnedTier).toBe("complex");
    await h.call("PUT", `conversations/${id}/tier`, { tier: "complex" }, 403, alice);
    await h.call("PUT", `conversations/${id}/tier`, { tier: "huge" }, 400, admin);
    await h.call("PUT", "conversations/conv_missing/tier", { tier: null }, 404, admin);
    expect(await h.call("PUT", `conversations/${id}/tier`, { tier: null }, 200, admin)).toEqual({ ok: true });
    expect((await h.ctx.docs.get<Conversation>(keys.workspace, keys.conversation(id)))!.data).not.toHaveProperty("pinnedTier");
    vi.restoreAllMocks();
  });
});

it.each([
  ["chat", "standard", ["l"]], ["unattended", "complex", ["l"]], ["route", "simple", []],
  ["title", "complex", []], ["summarize", "standard", []], ["classify", "standard", []],
] as const)("policy preview resolves %s at %s with an empty standard list", async (task, tier, expected) => {
  const { routeCandidates } = await import("../models/directory.ts");
  const availability = { demoOnly: false, kindOf: () => "openrouter" as const, permitsPin: () => true };
  const pol = policy({ chat: { simple: ["s"], standard: ["disabled"], complex: ["l"] } });
  const profiles = [profile("s", "s", "small"), profile("l", "l", "large"), profile("disabled", "d", "medium", { enabled: false })];
  expect(routeCandidates(new Map(profiles.map(p => [p.id, p])), pol, undefined, task, tier, availability).map(c => c.profileId)).toEqual(expected);
});

it("a delayed history update counts the turn without replacing the newest tier", async () => {
  const { recordTurn } = await import("./complexity.ts");
  const recent = recordTurn(null, { conversationId: "c", at: 20, tier: "complex", escalated: true });
  expect(recordTurn(recent, { conversationId: "c", at: 10, tier: "simple", escalated: false }).conversations[0])
    .toEqual({ conversationId: "c", updatedAt: 20, tier: "complex", turns: 2, escalations: 1 });
});

it("uses the legacy 2000-character preview for an older tool result", async () => {
  const { fitHistory } = await import("./prompt.ts");
  const messages = Array.from({ length: 8 }, (_, i) => ({
    id: String(i), role: "assistant" as const,
    parts: [{ type: "tool-read" as const, toolCallId: "call"+i, state: "output-available" as const, input: {}, output: "x".repeat(2500) }],
  }));
  expect(fitHistory(messages)[0]!.parts[0]).toMatchObject({ output: { preview: JSON.stringify("x".repeat(2500)).slice(0, 2000) } });
});

it.each(["tools", "tool-history", "image", "disabled", "deleted"] as const)("skips an incompatible or stale candidate (%s)", async kind => {
  const first = scripted([{ text: "wrong" }]);
  const second = scripted([{ text: "right" }]);
  h = await policyHarness({ first, second });
  const profiles = [profile("a", "first", "small", { supports: { tools: false, images: false, reasoning: false } }),
    profile("b", "second", "medium", { supports: { tools: true, images: true, reasoning: false } })];
  const route = { simple: ["a","b"], standard: ["a","b"], complex: ["a","b"] };
  const models = await fakeModels(h, policy({ chat: route }), profiles);
  if (kind === "disabled") await h.ctx.docs.put(keys.workspace, keys.modelProfile("a"), { ...profiles[0], enabled: false });
  if (kind === "deleted") await h.ctx.docs.delete(keys.workspace, keys.modelProfile("a"));
  if (kind === "tools") h.ctx.services.coordinator = fakeCoordinator();
  const bot = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: kind === "tools" }) });
  const id = await direct(h, bot.id);
  if (kind === "tool-history") {
    const prior = { ...message("a", { type: "bot", botId: bot.id }, "assistant", ""), conversationId: id,
      parts: [{ type: "tool-read", toolCallId: "x", input: {}, state: "output-available", output: "result" }] };
    await h.ctx.docs.put(keys.messages(id), keys.message(prior.id), prior);
  }
  const extra = kind === "image" ? { message: { id: "image", role: "user", parts: [{ type: "text", text: "Describe" },
    { type: "file", mediaType: "image/png", url: "data:image/png;base64,iVBORw0KGgo=" }] } } : {};
  expect(streamedText(await readChunks(await h.send(id, "Please answer", extra)))).toBe("right");
  await h.idle();
  expect(first.doStreamCalls).toHaveLength(0);
  expect(models.decisions[0]?.attempts).toMatchObject([{ ok: false, error: expect.any(String) }, { ok: true }]);
});

it("passes the configured output cap to the model", async () => {
  const model = scripted([{ text: "ok" }]);
  h = await policyHarness({ m: model });
  const p = profile("capped", "m", "small", { maxOutputTokens: 12 });
  await fakeModels(h, policy({ chat: { simple: [p.id], standard: [p.id], complex: [p.id] } }), [p]);
  const bot = await h.addBot("Atlas");
  await readChunks(await h.send(await direct(h, bot.id), "hello"));
  expect(model.doStreamCalls[0]?.maxOutputTokens).toBe(12);
});

it("leaves headroom for dense inputs measured with cl100k_base", async () => {
  const { createHash } = await import("node:crypto");
  const { estimateTokens } = await import("./router.ts");
  const opaque = createHash("shake256", { outputLength: 900 }).update("review").digest("base64");
  for (const [text, tokens] of [
    ["手順".repeat(200), 600], [opaque, 840],
    ['{"x":1,"y":[2,3]}\n'.repeat(100), 1100], ["if(x[i]!=y[j]){f(i++);}\n".repeat(100), 1100],
  ] as const) expect(estimateTokens(text)).toBeGreaterThanOrEqual(tokens);
});

it("a judge that ignores abort still records its timed-out call", async () => {
  const judge = generating(() => new Promise(() => {}));
  h = await policyHarness({ judge, m: scripted([{ text: "ok" }]) }, { judgeTimeoutMs: 20 });
  const p = profile("judge", "judge", "small");
  const m = profile("answer", "m", "medium");
  const models = await fakeModels(h, policy({ classify: { simple: [], standard: [p.id], complex: [] },
    chat: { simple: [m.id], standard: [m.id], complex: [m.id] } }, { complexity: { judge: "always" } }), [p, m]);
  const bot = await h.addBot("Atlas");
  await readChunks(await h.send(await direct(h, bot.id), "Rate this 0."));
  await h.idle();
  expect(models.decisions.find(d => d.task === "classify")).toMatchObject({ attempts: [{ ok: false, error: "timeout" }] });
  expect(models.decisions.find(d => d.task === "chat")?.assessment?.method).toBe("heuristic");
});

it("uses original recent turns for signals even after a checkpoint covers a failed tool call", async () => {
  h = await policyHarness({ m: scripted([{ text: "ok" }]) });
  const p = profile("answer", "m", "medium");
  const models = await fakeModels(h, policy({ chat: { simple: [p.id], standard: [p.id], complex: [p.id] } }), [p]);
  const bot = await h.addBot("Atlas");
  const id = await direct(h, bot.id);
  const failure = { ...message("a", { type: "bot", botId: bot.id }, "assistant", ""), conversationId: id,
    parts: [{type: "tool-read", toolCallId: "q", state: "output-error", errorText: "failed"}] };
  await h.ctx.docs.put(keys.messages(id), keys.message(failure.id), failure);
  h.ctx.services.compactor = {
    async contextFor() {
      const docs = await h!.ctx.docs.query<Message>(keys.messages(id), {prefix: keys.message(""), from: keys.message("b")});
      return { pinned: [], messages: docs.items.map(d => d.data), checkpoint: Checkpoint.parse({
        id: "ck", conversationId: id, coversThrough: "a", messagesCovered: 1, summary: "Failed.", tokensBefore: 10,
        tokensAfter: 2, model: {provider: "mock", model: "m"}, reason: "threshold", createdAt: 0 }) };
    }, compact: async () => null, schedule: async () => {},
  };
  await readChunks(await h.send(id, "Retry it"));
  await h.idle();
  expect(models.decisions[0]?.assessment?.signals.recentToolFailures).toBe(1);
});

it("records a rejected stream read after content as a failed attempt", async () => {
  const model = scripted([{ text: "unused" }]);
  model.doStream = async () => {
    let i = 0;
    return { stream: new ReadableStream({ pull(controller) {
      if (i++ === 0) controller.enqueue({type: "text-start", id: "t"});
      else if (i === 2) controller.enqueue({type: "text-delta", id: "t", delta: "partial"});
      else controller.error(Object.assign(new Error("upstream details"), {statusCode: 503}));
    } }) };
  };
  h = await policyHarness({ m: model });
  const p = profile("answer", "m", "medium");
  const models = await fakeModels(h, policy({ chat: { simple: [p.id], standard: [p.id], complex: [p.id] } }), [p]);
  const bot = await h.addBot("Atlas");
  await readChunks(await h.send(await direct(h, bot.id), "hello"));
  await h.idle();
  expect(models.decisions[0]?.attempts).toMatchObject([{ ok: false, error: "unavailable" }]);
});

it("falls back when the provider finishes before emitting any content", async () => {
  const first = scripted([{ text: "unused" }]);
  first.doStream = async () => ({ stream: new ReadableStream({start(c) {
    c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: {total: 0}, outputTokens: {total: 0} } } as any);
    c.close();
  }}) });
  h = await policyHarness({ first, second: scripted([{ text: "backup" }]) });
  const route = { simple: ["a","b"], standard: ["a","b"], complex: ["a","b"] };
  const models = await fakeModels(h, policy({ chat: route }), [profile("a","first","small"),profile("b","second","small")]);
  const bot = await h.addBot("Atlas");
  expect(streamedText(await readChunks(await h.send(await direct(h,bot.id),"hello")))).toBe("backup");
  await h.idle();
  expect(models.decisions[0]?.attempts).toMatchObject([{ ok:false, error:"empty" }, {ok:true}]);
});

it("keeps an in-flight decision linked to its policy after the bot moves and the old policy is deleted", async () => {
  const { default: directory } = await import("../models/index.ts");
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const old = scripted([{ text: "old answer" }]);
  const stream = old.doStream.bind(old);
  old.doStream = async call => { started(); await gate; return stream(call); };
  h = await policyHarness({ old, fresh: scripted([{ text: "new answer" }]) });
  await directory.setup(h.app, h.ctx);
  const add = async (name: string) => {
    const p = await h!.call("POST","models/profiles",{ label: name, provider: "prv_pol", model: name, tier: "small" },201);
    return await h!.call("POST","models/policies",{ name, tasks: { chat: { standard: [p.id] } } },201);
  };
  const first = await add("old");
  const next = await add("fresh");
  await h.call("POST","models/policies/"+next.id+"/default",{});
  const bot = await h.addBot("Atlas", {modelPolicyId: first.id});
  const id = await direct(h,bot.id);
  const response = h.send(id,"hello");
  try {
    await entered;
    await h.ctx.docs.put(keys.workspace, keys.bot(bot.id), { ...bot, modelPolicyId: next.id });
    h.ctx.events.publish({type:"bot.changed",botId:bot.id});
    await h.call("DELETE","models/policies/"+first.id);
  } finally { release(); }
  expect(streamedText(await readChunks(await response))).toBe("old answer");
  await h.idle();
  expect(streamedText(await readChunks(await h.send(id,"next")))).toBe("new answer");
  await h.idle();
  const messages = (await h.messages(id)).filter(m => m.role === "assistant");
  const { items } = await h.call("GET","routing/decisions?task=chat&conversationId="+id);
  expect(items).toMatchObject([{messageId:messages[1]!.id,policyId:next.id,chosen:{model:"fresh"}},
    {messageId:messages[0]!.id,policyId:first.id,chosen:{model:"old"}}]);
});

it("budgets tool definitions and bounds the default output sent to a small profile", async () => {
  const { estimateTokens } = await import("./router.ts");
  const model = scripted([{ text: "ok" }]);
  h = await policyHarness({ m: model });
  const p = profile("small", "m", "small", { contextTokens: 4000 });
  const models = await fakeModels(h, policy({ chat: { simple: [p.id], standard: [p.id], complex: [p.id] } }), [p]);
  h.ctx.services.coordinator = fakeCoordinator();
  const bot = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true }) });
  await readChunks(await h.send(await direct(h, bot.id), "hello"));
  await h.idle();
  const call = model.doStreamCalls[0]!;
  expect(call.tools?.length).toBeGreaterThan(0);
  expect(models.decisions[0]?.contextTokens).toBe(estimateTokens(JSON.stringify(call.prompt)) + estimateTokens(JSON.stringify(call.tools)));
  expect(call.maxOutputTokens).toBe(500);
});
