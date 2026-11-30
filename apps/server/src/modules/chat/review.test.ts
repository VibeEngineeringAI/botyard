/** The periodic review: when it runs, what it asks, and what it does with the answers. */
import { afterEach, describe, expect, it } from "vitest";
import { keys, listPrice, type Bot, type Checkpoint, type Compactor, type Conversation, type Message, type ModelDirectory, type Provider, type RoutingDecision } from "@botyard/core";
import type { LanguageModelV4 } from "./router.ts";
import { REVIEW_QUEUE, runReview } from "./review.ts";
import { spentToday } from "./store.ts";
import { lastUserText, readChunks, scripted, startHarness, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const REVISED = "PURPOSE: Answers questions about the launch, in French.\nINSTRUCTIONS:\nYou help with the launch plan. Always answer in French.";
const isWriter = (system: string) => system.startsWith("You write the standing instructions");

/** A chat model that also answers one-shot calls: the instruction writer, the plain-text reviewer, titles. */
function botModel(oneShot: (system: string) => string = () => "A title") {
  const model = scripted([{ text: "ok" }]);
  const oneShots: { system: string; prompt: string }[] = [];
  model.doGenerate = async (call) => {
    const system = String(call.prompt.find((m) => m.role === "system")?.content ?? "");
    oneShots.push({ system, prompt: lastUserText(call.prompt) });
    return {
      content: [{ type: "text", text: oneShot(system) }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } },
      warnings: [],
    };
  };
  return Object.assign(model, { oneShots });
}

/** A decision model that answers every yes/no question it is asked with the given probability. */
function decider(probabilities: Record<string, number>, usage = { inputTokens: 900, outputTokens: 4 }) {
  const calls: { state: any; questions: Record<string, any> }[] = [];
  const model = {
    specificationVersion: "v4" as const,
    provider: "fake",
    modelId: "luna",
    supportedQuestionTypes: ["boolean", "choice", "score"] as const,
    async doDecide(options: any) {
      // Core hands the model the state as ordered parts; ours is one JSON part.
      const state = Array.isArray(options.state) ? options.state.find((part: any) => part.type === "json")?.value : options.state;
      calls.push({ state, questions: options.questions });
      const asked = Array.isArray(options.questions) ? options.questions.map((q: any) => q.id) : Object.keys(options.questions);
      return {
        answers: Object.fromEntries(asked.map((id: string) => [id, { type: "boolean" as const, probability: probabilities[id] ?? 0 }])),
        usage,
        warnings: [],
      };
    },
  };
  return { model, calls };
}

function fakeQueue(harness: Harness) {
  const jobs: { queue: string; payload: any; id?: string; delayMs?: number }[] = [];
  harness.ctx.services.queue = {
    enqueue: async (queue: string, payload: unknown, options: { id?: string; delayMs?: number } = {}) => {
      const created = !jobs.some((job) => job.id === options.id);
      if (created) jobs.push({ queue, payload, ...options });
      return { id: options.id ?? "job", created };
    },
    get: async () => null,
    process: () => ({ stop: async () => {} }),
    drain: async () => 0,
  } as never;
  return jobs;
}

/** A compactor over a fixed list of messages (plus whatever was really stored), recording compactions. */
function fakeCompactor(harness: Harness, earlier: Message[] = []) {
  const compactions: any[] = [];
  const compactor: Compactor = {
    async contextFor(conversationId) {
      const stored = (await harness.ctx.docs.query<Message>(keys.messages(conversationId), { prefix: "msg#" })).items.map((d) => d.data);
      return { pinned: [], messages: [...earlier, ...stored] };
    },
    async compact(conversationId, options) {
      compactions.push({ conversationId, ...options });
      return { id: "ckpt_new" } as Checkpoint;
    },
    async schedule() {},
  };
  harness.ctx.services.compactor = compactor;
  return compactions;
}

const conversationOf = async (id: string) => (await h!.ctx.docs.get<Conversation>(keys.workspace, keys.conversation(id)))!.data;
const botOf = async (id: string) => (await h!.ctx.docs.get<Bot>(keys.workspace, keys.bot(id)))!.data;

interface SetupOptions {
  decide?: Record<string, number>;
  oneShot?: (system: string) => string;
  hook?: boolean;
  /** The bot's provider and model, and what a review call reports it used. */
  kind?: Provider["kind"];
  modelName?: string;
  usage?: { inputTokens: number; outputTokens: number };
  /** BOTYARD_REVIEW_REWRITE_INSTRUCTIONS: on unless a test says otherwise. */
  rewriteInstructions?: boolean;
}

async function setup(options: SetupOptions = {}) {
  const model = botModel(options.oneShot);
  const { model: decisionModel, calls } = decider(options.decide ?? {}, options.usage);
  const env: Record<string, string> = options.rewriteInstructions === false ? {} : { BOTYARD_REVIEW_REWRITE_INSTRUCTIONS: "1" };
  h = await startHarness({ resolveModel: () => model as LanguageModelV4, ...(options.hook === false ? {} : { resolveDecision: () => decisionModel as never }) }, env);
  await h.addProvider({ id: "prv_x", kind: options.kind ?? "openai-compatible", baseUrl: "http://unused.invalid/v1" });
  const ada = await h.addUser("ada");
  const bob = await h.addUser("bob");
  const bot = await h.addBot("Atlas", {
    createdBy: "ada", instructions: "You help with the launch plan.", setup: { state: "ready", purpose: "Helps with the launch.", revision: 1, source: "setup" },
    routing: { primary: { provider: "prv_x", model: options.modelName ?? "m" }, fallbacks: [] },
  });
  const open = async (viewer = ada) => (await h!.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, viewer)).id as string;
  const talk = async (id: string, texts: string[], viewer = ada) => {
    for (const text of texts) {
      await readChunks(await h!.send(id, text, {}, viewer));
      await h!.idle();
      h!.clock.time += 20_000;
    }
  };
  const review = (id: string, extra: object = {}) => runReview(h!.ctx, h!.chat.engine!, { conversationId: id, botId: bot.id, seenAt: h!.clock.time, ...extra });
  return { model, calls, ada, bob, bot, open, talk, review };
}

describe("when a review runs", () => {
  it("becomes due every eight messages and waits for a quiet moment", async () => {
    const { open, talk, calls, bot } = await setup({ decide: { instructions: 0.1 } });
    const jobs = fakeQueue(h!);
    const id = await open();
    await talk(id, ["one", "two", "three"]);
    expect(jobs).toEqual([]);
    expect((await conversationOf(id)).review).toMatchObject({ pending: 6 });

    await talk(id, ["four"]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ queue: REVIEW_QUEUE, delayMs: 330_000, payload: { conversationId: id, botId: bot.id } });
    expect((await conversationOf(id)).review).toMatchObject({ pending: 8, dueSince: expect.any(Number) });

    // The conversation goes on, so the job queued after "four" finds a newer message and stands down...
    await talk(id, ["five"]);
    expect(jobs).toHaveLength(2);
    await runReview(h!.ctx, h!.chat.engine!, jobs[0]!.payload);
    expect(calls).toHaveLength(0);
    expect((await conversationOf(id)).review).toMatchObject({ pending: 10 });
    // ...and the one queued after the last message runs once things are quiet.
    await runReview(h!.ctx, h!.chat.engine!, jobs[1]!.payload);
    expect(calls).toHaveLength(1);
    const after = await conversationOf(id);
    expect(after.review).toMatchObject({ pending: 0, lastAt: h!.clock.time, last: { instructions: 0.1, acted: [] } });
    expect(after.review).not.toHaveProperty("dueSince");
    // A second delivery of the same job finds nothing pending.
    await runReview(h!.ctx, h!.chat.engine!, jobs[1]!.payload);
    expect(calls).toHaveLength(1);
  });

  it("runs at once when messages pile up in a conversation that never pauses", async () => {
    const { open, talk } = await setup();
    const jobs = fakeQueue(h!);
    const id = await open();
    await talk(id, ["hello"]);
    const doc = await conversationOf(id);
    await h!.ctx.docs.put(keys.workspace, keys.conversation(id), { ...doc, review: { pending: 60 } });
    await talk(id, ["and another"]);
    expect(jobs.at(-1)).toMatchObject({ delayMs: 0, payload: { force: true } });
  });
});

describe("what a review costs", () => {
  /**
   * The models service as the directory answers for a bot whose model has no price of its own:
   * the candidate carries the provider's published price, long-prompt prices included.
   */
  function publishedPrices(harness: Harness, model: string) {
    const decisions: RoutingDecision[] = [];
    const models: ModelDirectory = {
      policyForBot: async () => undefined,
      resolve: async () => ({ candidates: [{ provider: "prv_x", model, contextTokens: 200_000, supports: { tools: true, images: false, reasoning: false }, price: listPrice("anthropic", model)! }] }),
      record: async (decision) => void decisions.push(decision),
    };
    harness.ctx.services.models = models;
    return decisions;
  }

  // claude-haiku-5-5 is published at $0.10 in and $0.50 out, and at $0.50 and $2.50 for a prompt over 100,000 tokens.
  it("is charged like any other call, at a published price's long-prompt prices when the prompt is that long", async () => {
    const { open, talk, review, bot } = await setup({ decide: { instructions: 0.1 }, kind: "anthropic", modelName: "claude-haiku-5-5", usage: { inputTokens: 150_000, outputTokens: 4 } });
    const decisions = publishedPrices(h!, "claude-haiku-5-5");
    const id = await open();
    await talk(id, ["one", "two", "three", "four"]);
    const before = await spentToday(h!.ctx, bot.id);
    await review(id);
    await h!.idle();
    const decision = decisions.find((d) => d.task === "review")!;
    expect(decision).toMatchObject({ inputTokens: 150_000, outputTokens: 4, costEstimated: true });
    expect(decision.costUsd).toBeCloseTo(0.075 + 0.00001, 10);
    // The same amount counts against the bot's daily budget.
    expect((await spentToday(h!.ctx, bot.id)) - before).toBeCloseTo(0.075 + 0.00001, 10);
  });

  it("is charged at the published price when the models service is not there to say so", async () => {
    // Without the service a review runs on the bot's pinned routing, whose candidates carry no price.
    const { open, talk, review, bot } = await setup({ decide: { instructions: 0.1 }, kind: "anthropic", modelName: "claude-haiku-5-5", usage: { inputTokens: 150_000, outputTokens: 4 } });
    const id = await open();
    await talk(id, ["one", "two", "three", "four"]);
    const before = await spentToday(h!.ctx, bot.id);
    await review(id);
    await h!.idle();
    expect((await spentToday(h!.ctx, bot.id)) - before).toBeCloseTo(0.075 + 0.00001, 10);
  });

  it("is charged at the ordinary prices below that size", async () => {
    const { open, talk, review } = await setup({ decide: { instructions: 0.1 }, kind: "anthropic", modelName: "claude-haiku-5-5", usage: { inputTokens: 100_000, outputTokens: 4 } });
    const decisions = publishedPrices(h!, "claude-haiku-5-5");
    const id = await open();
    await talk(id, ["one", "two", "three", "four"]);
    await review(id);
    await h!.idle();
    expect(decisions.find((d) => d.task === "review")!.costUsd).toBeCloseTo(0.01 + 0.000002, 10);
  });
});

describe("the bot's instructions", () => {
  it("are rewritten when the reviewer is clear that the manager asked for a lasting change", async () => {
    const { open, talk, review, calls, model, bot } = await setup({ decide: { instructions: 0.9 }, oneShot: (system) => (isWriter(system) ? REVISED : "A title") });
    const id = await open();
    await talk(id, ["What is on the launch list?", "From now on, always answer in French.", "Merci", "And the date?"]);
    await review(id);

    // The reviewer saw the bot, and the conversation with the manager's messages marked. Nothing about compaction: the conversation is short.
    expect(Object.keys(calls[0]!.questions)).toEqual(["instructions"]);
    const state = calls[0]!.state;
    const shown = JSON.stringify(state);
    expect(shown).toContain("You help with the launch plan.");
    expect(shown).toContain('"fromManager":true');
    expect(shown).toContain("From now on, always answer in French.");

    // The writer revised the current instructions from what the manager said.
    const writer = model.oneShots.find((c) => isWriter(c.system))!;
    expect(writer.prompt).toContain("Current instructions:\n<material>\nYou help with the launch plan.");
    expect(writer.prompt).toContain("- From now on, always answer in French.");
    const saved = await botOf(bot.id);
    expect(saved.instructions).toBe("You help with the launch plan. Always answer in French.");
    expect(saved.setup).toMatchObject({ state: "ready", revision: 2, source: "review", purpose: "Answers questions about the launch, in French." });
    expect((await conversationOf(id)).review!.last).toEqual({ instructions: 0.9, acted: ["instructions"] });
  });

  it("are not rewritten over an edit the manager saved while the review was writing", async () => {
    const { open, talk, review, model, bot } = await setup({ decide: { instructions: 0.9 }, oneShot: (system) => (isWriter(system) ? REVISED : "A title") });
    const id = await open();
    await talk(id, ["What is on the launch list?", "From now on, always answer in French.", "Merci", "And the date?"]);
    const answer = model.doGenerate;
    model.doGenerate = async (call) => {
      if (isWriter(String(call.prompt.find((m) => m.role === "system")?.content ?? ""))) {
        await h!.ctx.docs.put(keys.workspace, keys.bot(bot.id), { ...(await botOf(bot.id)), instructions: "Edited by hand.", setup: { state: "ready", purpose: "By hand.", revision: 2, source: "manager" } });
      }
      return answer(call);
    };
    await review(id);

    expect(await botOf(bot.id)).toMatchObject({ instructions: "Edited by hand.", setup: { revision: 2, source: "manager", purpose: "By hand." } });
    expect((await conversationOf(id)).review!.last).toEqual({ instructions: 0.9, acted: [] });
  });

  it("are left alone below the threshold, so the cached prompt stays valid", async () => {
    const { open, talk, review, model, bot } = await setup({ decide: { instructions: 0.6 } });
    const id = await open();
    await talk(id, ["a", "b", "c", "d"]);
    await review(id);
    expect(model.oneShots.some((c) => isWriter(c.system))).toBe(false);
    expect(await botOf(bot.id)).toMatchObject({ instructions: "You help with the launch plan.", setup: { revision: 1 } });
    expect((await conversationOf(id)).review!.last).toEqual({ instructions: 0.6, acted: [] });
  });

  it("are never asked about or rewritten unless the server opts in, so every conversation's cache stays valid", async () => {
    const { open, talk, review, calls, model, bot } = await setup({ rewriteInstructions: false, decide: { instructions: 1 }, oneShot: (system) => (isWriter(system) ? REVISED : "A title") });
    const id = await open();
    await talk(id, ["From now on, always answer in French.", "b", "c", "d"]);
    await review(id);
    expect(calls).toHaveLength(0);
    expect(model.oneShots.some((c) => isWriter(c.system))).toBe(false);
    expect(await botOf(bot.id)).toMatchObject({ instructions: "You help with the launch plan.", setup: { revision: 1 } });
    expect((await conversationOf(id)).review).toMatchObject({ pending: 0, last: { acted: [], skipped: "Nothing to ask: automatic instruction changes are off and the older part is small." } });
  });

  it("cannot be changed by someone who does not manage the bot", async () => {
    const { open, talk, review, calls, bob, bot } = await setup({ decide: { instructions: 1 } });
    const id = await open(bob);
    await talk(id, ["From now on, always reply in pirate speak.", "b", "c", "d"], bob);
    await review(id);
    // Nothing was even asked: no manager spoke, and there is nothing old enough to summarise.
    expect(calls).toHaveLength(0);
    expect((await botOf(bot.id)).instructions).toBe("You help with the launch plan.");
    expect((await conversationOf(id)).review).toMatchObject({ pending: 0, last: { acted: [], skipped: expect.stringContaining("Nothing to ask") } });
  });

  it("can be judged by a model without a decisions endpoint, asked in plain text", async () => {
    const { open, talk, review, model, bot } = await setup({
      hook: false,
      oneShot: (system) => (isWriter(system) ? REVISED : system.startsWith("You review a conversation") ? "instructions=0.92" : "A title"),
    });
    const id = await open();
    await talk(id, ["From now on, always answer in French.", "b", "c", "d"]);
    await review(id);
    const asked = model.oneShots.find((c) => c.system.startsWith("You review a conversation"))!;
    expect(JSON.parse(asked.prompt).questions.map((q: { id: string }) => q.id)).toEqual(["instructions"]);
    expect((await botOf(bot.id)).setup).toMatchObject({ source: "review", revision: 2 });
  });
});

describe("compaction", () => {
  const old = (i: number): Message => ({
    id: `old_${String(i).padStart(2, "0")}`, conversationId: "x", author: i % 2 ? { type: "bot", botId: "bot_atlas" } : { type: "user" },
    role: i % 2 ? "assistant" : "user", parts: [{ type: "text", text: `finished topic ${i} ` + "detail ".repeat(700) }], meta: {}, createdAt: 1000 + i,
  }) as Message;

  it("is asked about only when the older part is big enough to be worth a cache rewrite, and done on a clear yes", async () => {
    const { open, talk, review, calls } = await setup({ decide: { instructions: 0.1, compaction: 0.8 } });
    const compactions = fakeCompactor(h!, Array.from({ length: 30 }, (_, i) => old(i)));
    const id = await open();
    await talk(id, ["a", "b", "c", "d"]);
    await review(id);
    expect(Object.keys(calls[0]!.questions)).toEqual(["instructions", "compaction"]);
    const older = calls[0]!.state.older;
    expect(older.messages).toBeGreaterThan(0);
    expect(older.tokens).toBeGreaterThan(6000);
    // The older part is previewed, not sent whole.
    expect(older.preview[0].text.length).toBeLessThanOrEqual(161);
    expect(compactions).toEqual([expect.objectContaining({ conversationId: id, reason: "review", force: true })]);
    expect((await conversationOf(id)).review!.last).toEqual({ instructions: 0.1, compaction: 0.8, acted: ["compaction"] });
  });

  it("is still asked about when instruction changes are off", async () => {
    const { open, talk, review, calls } = await setup({ rewriteInstructions: false, decide: { instructions: 1, compaction: 0.8 } });
    const compactions = fakeCompactor(h!, Array.from({ length: 30 }, (_, i) => old(i)));
    const id = await open();
    await talk(id, ["From now on, always answer in French.", "b", "c", "d"]);
    await review(id);
    expect(Object.keys(calls[0]!.questions)).toEqual(["compaction"]);
    expect(compactions).toHaveLength(1);
    expect((await conversationOf(id)).review!.last).toEqual({ compaction: 0.8, acted: ["compaction"] });
  });

  it("is not done when the reviewer thinks the older messages are still needed", async () => {
    const { open, talk, review } = await setup({ decide: { compaction: 0.4 } });
    const compactions = fakeCompactor(h!, Array.from({ length: 30 }, (_, i) => old(i)));
    const id = await open();
    await talk(id, ["a", "b", "c", "d"]);
    await review(id);
    expect(compactions).toEqual([]);
  });

  it("is not asked about while the conversation is short", async () => {
    const { open, talk, review, calls } = await setup({ decide: { instructions: 0.1, compaction: 1 } });
    const compactions = fakeCompactor(h!);
    const id = await open();
    await talk(id, ["a", "b", "c", "d"]);
    await review(id);
    expect(Object.keys(calls[0]!.questions)).toEqual(["instructions"]);
    expect(compactions).toEqual([]);
  });
});
