import { afterEach, describe, expect, it, vi } from "vitest";
import { keys, ModelPolicy, ModelProfile, type ModelDirectory, type ModelRef } from "@botyard/core";
import { lastUserText, readChunks, scripted, startHarness, streamedText, type Harness, type Step } from "./test-helpers.ts";
import { describeModelError, errorCategory, estimateCharge, estimateTokens, FailoverModel, memberErrorSentence, REASONING_OUTPUT_FLOOR, type CallOptions, type CallRecord, type Candidate, type LanguageModelV4 } from "./router.ts";
import { smallestWindow, smallestWorkingWindow } from "./routing.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** An OpenAI-style streaming chat completion. */
function sse(text: string, extraUsage: Record<string, unknown> = {}): Response {
  const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: "m" };
  const lines = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, ...extraUsage } },
  ];
  const body = lines.map((line) => `data: ${JSON.stringify(line)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const eventStream = (events: object[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const json = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/** An Anthropic Messages answer, streamed and whole. */
function anthropicStream(text: string): Response {
  return eventStream([
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ]);
}
function anthropicMessage(text: string): Response {
  return json({ id: "msg_2", type: "message", role: "assistant", model: "m", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 3 } });
}

/** An OpenAI Responses answer, streamed and whole. */
function openaiStream(text: string): Response {
  const usage = { input_tokens: 7, output_tokens: 3, total_tokens: 10 };
  return eventStream([
    { type: "response.created", response: { id: "resp_1", created_at: 1, model: "m" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "item_1" } },
    { type: "response.output_text.delta", item_id: "item_1", output_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "item_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] } },
    { type: "response.completed", response: { id: "resp_1", created_at: 1, model: "m", status: "completed", usage } },
  ]);
}
function openaiResponse(text: string): Response {
  return json({
    id: "resp_2", object: "response", created_at: 1, model: "m", status: "completed",
    output: [{ type: "message", id: "item_2", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
    usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
  });
}

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: any;
}

function mockHttp(handler: (seen: Seen) => Response): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const entry = { url, headers, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    seen.push(entry);
    return handler(entry);
  }) as typeof fetch;
  return { fetch: fetchFn, seen };
}

async function direct(harness: Harness, botId: string): Promise<string> {
  return (await harness.call("POST", "conversations", { kind: "direct", botIds: [botId] }, 201)).id;
}

function scriptedRouter(models: Record<string, LanguageModelV4>) {
  return (_provider: unknown, ref: ModelRef) => models[ref.model];
}

describe("model routing", () => {
  it("streams a reply with metadata and stores it", async () => {
    h = await startHarness();
    const bot = await h.addBot("Atlas", { role: "Research" });
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "What should we look into?"));
    const start = chunks.find((c) => c.type === "start");
    expect(start.messageMetadata).toEqual({ botId: bot.id, createdAt: h.clock.time, provider: "prv_demo", model: "demo", routing: { task: "chat", tier: "standard" } });
    const finish = chunks.find((c) => c.type === "finish");
    expect(finish.messageMetadata).toMatchObject({ botId: bot.id, provider: "prv_demo", model: "demo", fellBack: false, inputTokens: expect.any(Number) });
    expect(streamedText(chunks)).toContain("Atlas here.");
    expect(streamedText(chunks)).toContain("demo mode");

    const [user, answer] = await h.messages(id);
    expect(user).toMatchObject({ role: "user", author: { type: "user" } });
    expect(user!.parts).toContainEqual({ type: "text", text: "What should we look into?" });
    expect(answer).toMatchObject({
      id: start.messageId,
      role: "assistant",
      author: { type: "bot", botId: bot.id },
      meta: { provider: "prv_demo", model: "demo", fellBack: false },
    });
    expect(answer!.parts.find((p) => p.type === "text")).toMatchObject({ text: streamedText(chunks), state: "done" });
    expect(h.events).toContainEqual({ type: "message.created", conversationId: id, messageId: answer!.id });
    const conversation = await h.call("GET", `conversations/${id}`);
    expect(conversation).toMatchObject({ title: "What should we look into", lastMessageAt: h.clock.time, lastMessagePreview: expect.stringContaining("Atlas here.") });
  });

  it("sends the stored history to the model, with only the newest message from the client", async () => {
    const model = scripted([{ text: "first answer" }, { text: "second answer" }]);
    h = await startHarness({ resolveModel: scriptedRouter({ m: model }) });
    await h.addProvider({ id: "prv_x", kind: "openai-compatible", baseUrl: "http://unused.invalid/v1" });
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_x", model: "m" }, fallbacks: [] } });
    const id = await direct(h, bot.id);
    await readChunks(await h.send(id, "remember the word kiwi"));
    await h.idle();
    await readChunks(await h.send(id, "what was the word?"));
    const prompt = model.doStreamCalls[1]!.prompt;
    expect(prompt.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(JSON.stringify(prompt[1])).toContain("remember the word kiwi");
    expect(JSON.stringify(prompt[2])).toContain("first answer");
    expect(lastUserText(prompt)).toBe("what was the word?");
    expect(String(prompt[0]!.content)).toContain("You are Atlas");
  });

  it("fails over to a fallback when the primary errors before any content (real openai-compatible provider over mocked HTTP)", async () => {
    const http = mockHttp((req) =>
      req.body.model === "broken" ? new Response(JSON.stringify({ error: { message: "upstream exploded" } }), { status: 503 }) : sse("hello from the fallback"),
    );
    h = await startHarness({ fetch: http.fetch });
    await h.addProvider({ id: "prv_local", kind: "openai-compatible", baseUrl: "http://llm.test/v1", headers: { "x-team": "botyard" } }, "sk-local-secret");
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_local", model: "broken" }, fallbacks: [{ provider: "prv_local", model: "good" }] } });
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "hi"));
    expect(chunks.some((c) => c.type === "error")).toBe(false);
    expect(streamedText(chunks)).toBe("hello from the fallback");
    expect(chunks.find((c) => c.type === "finish").messageMetadata).toMatchObject({ provider: "prv_local", model: "good", fellBack: true, inputTokens: 7, outputTokens: 3 });
    expect(http.seen.map((s) => s.body.model)).toEqual(["broken", "good"]);
    expect(http.seen[0]).toMatchObject({ url: "http://llm.test/v1/chat/completions", headers: { authorization: "Bearer sk-local-secret", "x-team": "botyard" } });
    const answer = (await h.messages(id))[1]!;
    expect(answer.meta).toMatchObject({ provider: "prv_local", model: "good", fellBack: true, inputTokens: 7, outputTokens: 3 });
  });

  it("answers text turns through xAI's and Google's OpenAI-compatible endpoints", async () => {
    const http = mockHttp(() => sse("hello"));
    h = await startHarness({ fetch: http.fetch });
    await h.addProvider({ id: "prv_xai", kind: "xai" }, "xai-secret");
    await h.addProvider({ id: "prv_google", kind: "google" }, "g-secret");
    const grok = await h.addBot("Grok", { routing: { primary: { provider: "prv_xai", model: "grok-5" }, fallbacks: [] } });
    const gem = await h.addBot("Gem", { routing: { primary: { provider: "prv_google", model: "gemini-3-pro" }, fallbacks: [] } });
    expect(streamedText(await readChunks(await h.send(await direct(h, grok.id), "hi")))).toBe("hello");
    expect(streamedText(await readChunks(await h.send(await direct(h, gem.id), "hi")))).toBe("hello");
    const turns = http.seen.filter((s) => s.body.stream);
    expect(turns[0]).toMatchObject({ url: "https://api.x.ai/v1/chat/completions", headers: { authorization: "Bearer xai-secret" }, body: { model: "grok-5" } });
    expect(turns[1]).toMatchObject({ url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", headers: { authorization: "Bearer g-secret" }, body: { model: "gemini-3-pro" } });
  });

  it("does not fail over once content has streamed, and stores what was produced as incomplete", async () => {
    const fallback = scripted([{ text: "should not be used" }]);
    h = await startHarness({ resolveModel: scriptedRouter({ a: scripted([{ partial: "Half an answ", fail: "connection reset" }]), b: fallback }) });
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "a" }, fallbacks: [{ provider: "prv_demo", model: "b" }] } });
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "hi"));
    expect(streamedText(chunks)).toBe("Half an answ");
    expect(chunks.find((c) => c.type === "error").errorText).toContain("connection reset");
    expect(fallback.doStreamCalls).toHaveLength(0);
    const answer = (await h.messages(id))[1]!;
    expect(answer.parts.find((p) => p.type === "text")).toMatchObject({ text: "Half an answ" });
    expect(answer.parts.at(-1)).toMatchObject({ type: "data-botyard-status", data: { incomplete: true, reason: "error", error: expect.stringContaining("connection reset") } });
    expect(answer.meta).toMatchObject({ model: "a", fellBack: false, incomplete: true });
  });

  it("fails over when the primary gives no first chunk in time", async () => {
    h = await startHarness({ firstChunkTimeoutMs: 50, resolveModel: scriptedRouter({ slow: scripted([{ hang: true }]), quick: scripted([{ text: "quick one" }]) }) });
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "slow" }, fallbacks: [{ provider: "prv_demo", model: "quick" }] } });
    const chunks = await readChunks(await h.send(await direct(h, bot.id), "hi"));
    expect(streamedText(chunks)).toBe("quick one");
    expect(chunks.find((c) => c.type === "finish").messageMetadata).toMatchObject({ model: "quick", fellBack: true });
  });

  it("reports a missing provider in the stream, and skips it when a fallback exists", async () => {
    h = await startHarness();
    const lonely = await h.addBot("Lonely", { routing: { primary: { provider: "prv_gone", model: "x" }, fallbacks: [] } });
    const id = await direct(h, lonely.id);
    const chunks = await readChunks(await h.send(id, "hi"));
    expect(chunks.find((c) => c.type === "error").errorText).toBe(
      'No model could answer. The model provider "prv_gone" does not exist. Pick another model in the bot\'s routing.',
    );
    const stored = (await h.messages(id))[1]!;
    expect(stored.parts.at(-1)).toMatchObject({ type: "data-botyard-status", data: { incomplete: true, reason: "error" } });

    const covered = await h.addBot("Covered", { routing: { primary: { provider: "prv_gone", model: "x" }, fallbacks: [{ provider: "prv_demo", model: "demo" }] } });
    const ok = await readChunks(await h.send(await direct(h, covered.id), "hi"));
    expect(ok.some((c) => c.type === "error")).toBe(false);
    expect(ok.find((c) => c.type === "finish").messageMetadata).toMatchObject({ provider: "prv_demo", fellBack: true });
  });

  it("calls Anthropic's own API with the key in x-api-key, and gives short utility calls room to reason", async () => {
    const http = mockHttp((req) => (req.body.stream ? anthropicStream("hello from Claude") : anthropicMessage("A short title")));
    h = await startHarness({ fetch: http.fetch });
    await h.addProvider({ id: "prv_ant", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1" }, "sk-ant-secret");
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_ant", model: "claude-haiku-5-5" }, fallbacks: [] } });
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "hi"));
    expect(chunks.some((c) => c.type === "error")).toBe(false);
    expect(streamedText(chunks)).toBe("hello from Claude");
    // 9 fresh input tokens, 800 read from the cache and 100 written to it.
    expect(chunks.find((c) => c.type === "finish").messageMetadata).toMatchObject({ provider: "prv_ant", model: "claude-haiku-5-5", inputTokens: 909, cacheReadTokens: 800, outputTokens: 4 });
    await h.idle();
    const turn = http.seen.find((s) => s.body.stream)!;
    expect(turn.url).toBe("https://api.anthropic.com/v1/messages");
    expect(turn.headers).toMatchObject({ "x-api-key": "sk-ant-secret", "anthropic-version": expect.any(String) });
    expect(turn.headers.authorization).toBeUndefined();
    expect(turn.body).toMatchObject({ model: "claude-haiku-5-5", messages: [{ role: "user" }] });
    expect(JSON.stringify(turn.body.system)).toContain("You are Atlas");
    // The title is asked for with a 40-token limit; on a model that reasons, that would leave no room for the title.
    const title = http.seen.find((s) => !s.body.stream)!;
    expect(title.body.max_tokens).toBe(REASONING_OUTPUT_FLOOR);
    expect(await h.call("GET", `conversations/${id}`)).toMatchObject({ title: "A short title" });
  });

  it("calls OpenAI's Responses API without asking OpenAI to keep the exchange", async () => {
    const http = mockHttp((req) => (req.body.stream ? openaiStream("hello from OpenAI") : openaiResponse("A short title")));
    h = await startHarness({ fetch: http.fetch });
    await h.addProvider({ id: "prv_oai", kind: "openai", baseUrl: "https://api.openai.com/v1" }, "sk-openai-secret");
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_oai", model: "gpt-6.2-astra" }, fallbacks: [] } });
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "hi"));
    expect(chunks.some((c) => c.type === "error")).toBe(false);
    expect(streamedText(chunks)).toBe("hello from OpenAI");
    expect(chunks.find((c) => c.type === "finish").messageMetadata).toMatchObject({ provider: "prv_oai", model: "gpt-6.2-astra", inputTokens: 7, outputTokens: 3 });
    await h.idle();
    const turn = http.seen.find((s) => s.body.stream)!;
    expect(turn.url).toBe("https://api.openai.com/v1/responses");
    expect(turn.headers.authorization).toBe("Bearer sk-openai-secret");
    expect(turn.body).toMatchObject({ model: "gpt-6.2-astra", store: false });
    expect(JSON.stringify(turn.body)).toContain("You are Atlas");
    const title = http.seen.find((s) => !s.body.stream)!;
    expect(title.body).toMatchObject({ store: false, max_output_tokens: REASONING_OUTPUT_FLOOR });
    expect(await h.call("GET", `conversations/${id}`)).toMatchObject({ title: "A short title" });
    // No price was set anywhere: both calls are charged at OpenAI's published price for the model
    // ($8 in, $40 out per million), so the bot's daily budget counts them. 7 + 5 tokens in, 3 + 3 out.
    expect((await h.ctx.docs.get<{ usd: number }>(keys.workspace, `spend#${bot.id}#${new Date(h.clock.time).toISOString().slice(0, 10)}`))?.data.usd).toBeCloseTo((12 * 8 + 6 * 40) / 1_000_000, 10);
  });

  it("calls OpenRouter with the bot's routing preferences, records the reported cost and enforces maxDailyUsd", async () => {
    const http = mockHttp(() => sse("routed", { cost: 0.6 }));
    h = await startHarness({ fetch: http.fetch });
    await h.addProvider({ id: "prv_or", kind: "openrouter", baseUrl: "https://openrouter.test/api/v1" }, "sk-or-secret");
    const bot = await h.addBot("Atlas", {
      routing: {
        primary: { provider: "prv_or", model: "anthropic/claude-sonnet-5.5" },
        fallbacks: [],
        maxDailyUsd: 1,
        openrouter: { sort: "price", only: ["anthropic"], allowFallbacks: false, dataCollection: "deny" },
      },
    });
    const id = await direct(h, bot.id);
    expect(streamedText(await readChunks(await h.send(id, "one")))).toBe("routed");
    const request = http.seen[0]!;
    expect(request.url).toBe("https://openrouter.test/api/v1/chat/completions");
    expect(request.headers.authorization).toBe("Bearer sk-or-secret");
    expect(request.body).toMatchObject({
      model: "anthropic/claude-sonnet-5.5",
      stream: true,
      usage: { include: true },
      provider: { sort: "price", only: ["anthropic"], allow_fallbacks: false, data_collection: "deny" },
    });
    await h.idle();
    expect((await h.ctx.docs.get<{ usd: number }>(keys.workspace, `spend#${bot.id}#${new Date(h.clock.time).toISOString().slice(0, 10)}`))?.data.usd).toBeCloseTo(0.6);
    await readChunks(await h.send(id, "two"));
    await h.idle();
    const refused = await h.send(id, "three");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: { code: "budget_exceeded", message: expect.stringContaining("daily budget of $1.00") } });
    // The next UTC day the budget is fresh.
    h.clock.time += 86_400_000;
    expect((await h.send(id, "four")).status).toBe(200);
  });

  it("uses the cheap model for titles when it is a real model", async () => {
    const cheap = scripted([{ text: "Kiwi Planning" }]);
    cheap.doGenerate = async () => ({
      content: [{ type: "text", text: "“Kiwi Planning.”" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
      warnings: [],
    });
    h = await startHarness({ resolveModel: scriptedRouter({ cheap, main: scripted([{ text: "ok" }]) }) });
    await h.addProvider({ id: "prv_x", kind: "openai-compatible", baseUrl: "http://unused.invalid/v1" });
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_x", model: "main" }, cheap: { provider: "prv_x", model: "cheap" }, fallbacks: [] } });
    const id = await direct(h, bot.id);
    await readChunks(await h.send(id, "let's plan the kiwi harvest"));
    await h.idle();
    expect((await h.call("GET", `conversations/${id}`)).title).toBe("Kiwi Planning");
    expect(h.events).toContainEqual({ type: "conversation.changed", conversationId: id });
  });
});

describe("titles", () => {
  it("releases the conversation before the title model answers", async () => {
    const { isLocked } = await import("./store.ts");
    let answer!: () => void;
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    const cheap = scripted([{ text: "unused" }]);
    cheap.doGenerate = async () => {
      await gate;
      return {
        content: [{ type: "text", text: "Kiwi Planning" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
        warnings: [],
      };
    };
    h = await startHarness({ resolveModel: scriptedRouter({ cheap, main: scripted([{ text: "ok" }, { text: "again" }]) }) });
    await h.addProvider({ id: "prv_x", kind: "openai-compatible", baseUrl: "http://unused.invalid/v1" });
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_x", model: "main" }, cheap: { provider: "prv_x", model: "cheap" }, fallbacks: [] } });
    const id = await direct(h, bot.id);
    await readChunks(await h.send(id, "let's plan the kiwi harvest"));
    await vi.waitFor(async () => expect(await isLocked(h!.ctx, id)).toBe(false));
    expect((await h.call("GET", `conversations/${id}`)).title).toBe("");
    expect((await h.send(id, "and the apples")).status).toBe(200);
    answer();
    await h.idle();
    expect((await h.call("GET", `conversations/${id}`)).title).toBe("Kiwi Planning");
  });
});

describe("model errors", () => {
  it("tells an unreachable provider apart from one that rejected the request", async () => {
    const { APICallError } = await import("ai");
    const { describeModelError } = await import("./router.ts");
    const unreachable = new APICallError({ message: "Cannot connect to API: connect ECONNREFUSED", url: "http://127.0.0.1:9/v1", requestBodyValues: {}, isRetryable: true });
    expect(describeModelError(unreachable)).toBe("The provider could not be reached.");
    const rejected = new APICallError({ message: "Unauthorized: Bearer sk-secret", url: "http://x/v1", requestBodyValues: {}, statusCode: 401 });
    expect(describeModelError(rejected)).toBe("The provider rejected the request (HTTP 401).");
  });
});

describe("history window", () => {
  it("drops the oldest turns to fit and tells the model", async () => {
    const { fitHistory } = await import("./prompt.ts");
    const big = "x".repeat(400);
    const messages = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", parts: [{ type: "text", text: `${i}${big}` }] })) as any;
    const fitted = fitHistory(messages, 1_500);
    expect(fitted[0]).toMatchObject({ role: "user", parts: [{ text: expect.stringContaining("7 earlier messages were left out") }] });
    expect(fitted.slice(1).map((m) => m.id)).toEqual(["m7", "m8", "m9"]);
    expect(fitHistory(messages.slice(0, 2), 100_000)).toHaveLength(2);
  });
});

export type { Step };

it("records the client id so repeated user messages can be reconciled", async () => {
  h = await startHarness();
  const bot = await h.addBot("Atlas");
  const id = await direct(h, bot.id);
  await readChunks(await h.send(id, "again"));
  expect((await h.messages(id))[0]!.parts).toContainEqual({ type: "data-botyard-client-id", data: "client-msg-1" });
});

it("falls back if a provider closes the stream before any content", async () => {
  const empty = scripted([{ text: "" }]);
  empty.doStream = async () => ({ stream: new ReadableStream({ start(c) { c.close(); } }) });
  h = await startHarness({ resolveModel: scriptedRouter({ empty, good: scripted([{ text: "complete" }]) }) });
  const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "empty" }, fallbacks: [{ provider: "prv_demo", model: "good" }] } });
  const chunks = await readChunks(await h.send(await direct(h, bot.id), "hi"));
  expect(streamedText(chunks)).toBe("complete");
});

it("keeps a provider credential out of an upstream error and chat history", async () => {
  const fixtureKey = "placeholder-for-redaction";
  const http = mockHttp(() => Response.json({ error: { message: `Invalid API key: ${fixtureKey}` } }, { status: 401 }));
  h = await startHarness({ fetch: http.fetch });
  await h.addProvider({ id: "prv_x", kind: "openai-compatible", baseUrl: "https://unused.invalid/v1" }, fixtureKey);
  const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_x", model: "m" }, fallbacks: [] } });
  const id = await direct(h, bot.id);
  const chunks = await readChunks(await h.send(id, "hi"));
  expect(chunks.find(c => c.type === "error")).toBeTruthy();
  expect(JSON.stringify([chunks, await h.messages(id)])).not.toContain(fixtureKey);
});

it("stores a large partial answer exactly once with the stream's id", async () => {
  const partial = "界".repeat(90000);
  h = await startHarness({ resolveModel: scriptedRouter({ m: scripted([{ partial, fail: "connection reset" }]) }) });
  const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "m" }, fallbacks: [] } });
  const id = await direct(h, bot.id);
  const chunks = await readChunks(await h.send(id, "hi"));
  await h.idle();
  const messages = await h.messages(id);
  expect(messages).toHaveLength(2);
  expect(messages[1]!.id).toBe(chunks.find(c => c.type === "start").messageId);
  expect(messages[1]!.parts.find(p => p.type === "text")?.text === partial).toBe(true);
  expect(messages[1]!.parts.at(-1)).toMatchObject({ data: { incomplete: true } });
});

it("reports a partial answer if the provider reaches EOF without a finish chunk", async () => {
  const model = scripted([{ text: "" }]);
  model.doStream = async () => ({ stream: new ReadableStream({ start(c) {
    c.enqueue({ type: "text-start", id: "t" });
    c.enqueue({ type: "text-delta", id: "t", delta: "partial" });
    c.close();
  } }) });
  h = await startHarness({ resolveModel: scriptedRouter({ m: model }) });
  const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "m" }, fallbacks: [] } });
  const id = await direct(h, bot.id);
  const chunks = await readChunks(await h.send(id, "hi"));
  expect(streamedText(chunks)).toBe("partial");
  expect((await h.messages(id))[1]!.parts.at(-1)).toMatchObject({ data: { incomplete: true } });
});

it("redacts SDK errors after a tool step from the stream, history and diagnostic output", async () => {
  const { inspect } = await import("node:util");
  const { vi } = await import("vitest");
  const { fakeCoordinator } = await import("./test-helpers.ts");
  const { ComputerSpec } = await import("@botyard/core");
  const fixture = "fixture-second-step-key";
  const diagnostics: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args) => { diagnostics.push(inspect(args, { depth: 6 })); });
  try {
    let calls = 0;
    const http = mockHttp(() => {
      if (++calls > 1) return Response.json({ error: { message: `API key ${fixture} expired` } }, { status: 401 });
      const delta = { tool_calls: [{ index: 0, type: "function", id: "read1", function: { name: "computer_read_file", arguments: '{"path":"notes.txt"}' } }] };
      const chunk = { id: "c", model: "m", choices: [{ index: 0, delta, finish_reason: "tool_calls" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    h = await startHarness({ fetch: http.fetch });
    h.ctx.services.coordinator = fakeCoordinator();
    await h.addProvider({ id: "prv_x", kind: "openai-compatible", baseUrl: "https://unused.invalid/v1" }, fixture);
    const bot = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true }), routing: { primary: { provider: "prv_x", model: "m" }, fallbacks: [] } });
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "read notes"));
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(chunks.find(c => c.type === "error")).toBeTruthy();
    expect(JSON.stringify([chunks, await h.messages(id), diagnostics])).not.toContain(fixture);
  } finally {
    spy.mockRestore();
  }
});

it("prices input read from the provider's cache at the cache rate", () => {
  const usage = { input: 10_000, cacheRead: 9000, cacheWrite: 500, output: 1000 };
  // Without cache rates on the profile, everything counts as plain input: an overestimate, never an underestimate.
  expect(estimateCharge({ inputPerMTok: 2, outputPerMTok: 10 }, usage)).toBeCloseTo(0.03);
  // 500 fresh at $2, 9000 read at $0.10, 500 written at $2.50, 1000 out at $10.
  expect(estimateCharge({ inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5 }, usage)).toBeCloseTo(0.001 + 0.0009 + 0.00125 + 0.01);
});

describe("FailoverModel within one turn", () => {
  type Part = Parameters<ReadableStreamDefaultController<unknown>["enqueue"]>[0];
  const usage = { inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 2, text: 2, reasoning: undefined } };
  const call = { prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }] };
  const candidate = { provider: "prv", model: "m" };

  /** A model whose every stream sends `parts` and then, unless `end`, nothing more. */
  function model(parts: Part[], end: boolean) {
    const signals: AbortSignal[] = [];
    const fake = {
      specificationVersion: "v4" as const, provider: "fake", modelId: "m", supportedUrls: {},
      doGenerate: async () => { throw new Error("not used"); },
      doStream: async (options: { abortSignal?: AbortSignal }) => {
        signals.push(options.abortSignal!);
        return { stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); if (end) c.close(); } }) };
      },
    };
    return { model: fake as unknown as LanguageModelV4, signals };
  }
  const answer = (text: string): Part[] => [
    { type: "stream-start", warnings: [] }, { type: "text-start", id: "1" }, { type: "text-delta", id: "1", delta: text },
    { type: "text-end", id: "1" }, { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
  ];
  async function drain(stream: ReadableStream<any>) {
    const parts: any[] = [];
    const reader = stream.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) return parts;
      parts.push(next.value);
    }
  }

  it("ends an answer that stops arriving midway with a timeout, and cuts off the provider", async () => {
    const { model: stalls, signals } = model(answer("Half an ans").slice(0, 3), false);
    const calls: CallRecord[] = [];
    const failover = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000, chunkTimeoutMs: 30,
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: stalls }), newCallId: () => "dec_1", onCall: (record) => calls.push(record),
    });
    const started = performance.now();
    const parts = await drain((await failover.doStream(call as never)).stream);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(parts.map((p) => p.type)).toEqual(["stream-start", "text-start", "text-delta", "error"]);
    expect(parts.at(-1).error).toMatchObject({ category: "timeout", message: expect.stringContaining("stopped answering") });
    expect(signals[0]!.aborted).toBe(true);
    expect(calls).toEqual([expect.objectContaining({ failedAfterContent: "timeout", attempts: [expect.objectContaining({ ok: false, error: "timeout" })] })]);
  });

  it("does not take a reader that is slow to pull for a provider that stalled, and keeps one timer for the stream", async () => {
    const { model: quick } = model(answer("All of it"), true);
    const failover = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000, chunkTimeoutMs: 20,
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: quick }), newCallId: () => "dec_1",
    });
    const timers = vi.spyOn(globalThis, "setTimeout");
    const reader = (await failover.doStream(call as never)).stream.getReader();
    const before = timers.mock.calls.filter(([, ms]) => ms === 20).length;
    const parts: any[] = [];
    for (;;) {
      // Longer than the chunk timeout between reads: the parts were there all along.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const next = await reader.read();
      if (next.done) break;
      parts.push(next.value);
    }
    expect(parts.map((p) => p.type)).toEqual(["stream-start", "text-start", "text-delta", "text-end", "finish"]);
    // One for the answer, and one more for the read after `finish` (the timer is dropped once the answer is done); not one per part.
    expect(timers.mock.calls.filter(([, ms]) => ms === 20).length - before).toBeLessThanOrEqual(2);
    timers.mockRestore();
  });

  it("gives a locked model's later step the same deadline to start answering", async () => {
    const signals: AbortSignal[] = [];
    let steps = 0;
    const hangsOnSecondStep = {
      specificationVersion: "v4" as const, provider: "fake", modelId: "m", supportedUrls: {},
      doGenerate: async () => { throw new Error("not used"); },
      doStream: async (options: { abortSignal?: AbortSignal }) => {
        signals.push(options.abortSignal!);
        if (++steps === 1) return { stream: new ReadableStream({ start(c) { for (const p of answer("step one")) c.enqueue(p); c.close(); } }) };
        // Never sends response headers, and ignores the abort.
        return new Promise<never>(() => {});
      },
    } as unknown as LanguageModelV4;
    const calls: CallRecord[] = [];
    const failover = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 50, newCallId: () => "dec",
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: hangsOnSecondStep }), onCall: (record) => calls.push(record),
    });
    expect((await drain((await failover.doStream(call as never)).stream)).map((p) => p.type)).toContain("text-delta");
    const started = performance.now();
    await expect(failover.doStream(call as never)).rejects.toMatchObject({ category: "timeout", message: expect.stringContaining("did not start answering") });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(steps).toBe(2);
    expect(signals[1]!.aborted).toBe(true);
    expect(calls.at(-1)).toMatchObject({ attempts: [expect.objectContaining({ ok: false, error: "timeout" })] });
  });

  it("resolves each candidate once per turn, and again only after resolving it failed", async () => {
    const { model: answers } = model(answer("ok"), true);
    let resolved = 0;
    let broken = true;
    const failover = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000, newCallId: () => "dec",
      resolve: async (ref) => {
        resolved++;
        if (broken) throw new Error("The provider has no API key.");
        return { ref, kind: "openai-compatible", model: answers };
      },
    });
    await expect(failover.doStream(call as never)).rejects.toThrow("no API key");
    broken = false;
    for (let step = 0; step < 3; step++) await drain((await failover.doStream(call as never)).stream);
    expect(resolved).toBe(2);
  });

  const apiErr = (statusCode: number, extra: { responseHeaders?: Record<string, string>; data?: unknown; responseBody?: string; message?: string } = {}) =>
    Object.assign(new Error(extra.message ?? `HTTP ${statusCode}`), { name: "AI_APICallError", statusCode, ...extra });

  const failingModel = (outcomes: Array<(() => never) | Part[]>) => {
    let calls = 0;
    const fake = {
      specificationVersion: "v4" as const, provider: "fake", modelId: "m", supportedUrls: {},
      doGenerate: async () => {
        const next = outcomes[Math.min(calls++, outcomes.length - 1)]!;
        if (typeof next === "function") next();
        return { content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
      },
      doStream: async () => {
        const next = outcomes[Math.min(calls++, outcomes.length - 1)]!;
        if (typeof next === "function") return next();
        return { stream: new ReadableStream({ start(c) { for (const p of next) c.enqueue(p); c.close(); } }) };
      },
    };
    return { model: fake as unknown as LanguageModelV4, getCalls: () => calls };
  };

  it("retries transient failures up to twice on a single candidate with jittered ~0.5s/1s backoff and counts usage once", async () => {
    const slept: number[] = [];
    const calls: CallRecord[] = [];
    const flaky = failingModel([
      () => { throw apiErr(503); },
      () => { throw apiErr(529); },
      answer("recovered"),
    ]);
    const priced = { ...candidate, price: { inputPerMTok: 1000, outputPerMTok: 1000 } };
    const failover = new FailoverModel({
      task: "chat", initial: [priced], plan: async () => [priced], firstChunkTimeoutMs: 1_000,
      sleep: async (ms) => { slept.push(ms); },
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: flaky.model }),
      newCallId: () => "dec_retry", onCall: (record) => calls.push(record),
    });
    const parts = await drain((await failover.doStream(call as never)).stream);
    expect(parts.find((p) => p.type === "text-delta")?.delta).toBe("recovered");
    expect(flaky.getCalls()).toBe(3);
    expect(slept).toHaveLength(2);
    expect(slept[0]).toBeGreaterThanOrEqual(375);
    expect(slept[0]).toBeLessThanOrEqual(625);
    expect(slept[1]).toBeGreaterThanOrEqual(750);
    expect(slept[1]).toBeLessThanOrEqual(1250);
    expect(calls[0]!.attempts).toMatchObject([
      { ok: false, error: "unavailable", ms: expect.any(Number) },
      { ok: false, error: "unavailable", ms: expect.any(Number) },
      { ok: true, ms: expect.any(Number) },
    ]);
    expect(calls[0]!.chosenIndex).toBe(0);
    expect(failover.answered).toEqual({ provider: "prv", model: "m", fellBack: false });
    // Cost and tokens counted once, not per try.
    expect(failover.usage).toMatchObject({ inputTokens: 5, outputTokens: 2 });
    expect(failover.costUsd).toBeCloseTo(0.007, 6);
  });

  it("retries 408, 409, 429 and network failures, moves immediately while candidates remain, and honours x-should-retry: false", async () => {
    for (const err of [
      apiErr(408),
      apiErr(409),
      apiErr(429),
      Object.assign(new Error("connect ECONNREFUSED"), { name: "AI_APICallError" }),
      new TypeError("fetch failed"),
    ]) {
      const slept: number[] = [];
      const flaky = failingModel([() => { throw err; }, answer("ok")]);
      const failover = new FailoverModel({
        task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000,
        sleep: async (ms) => { slept.push(ms); },
        resolve: async (ref) => ({ ref, kind: "openai-compatible", model: flaky.model }),
        newCallId: () => "dec",
      });
      await drain((await failover.doStream(call as never)).stream);
      expect(flaky.getCalls()).toBe(2);
      expect(slept).toHaveLength(1);
    }

    // While another candidate is left, moves to it immediately without sleeping.
    const sleptMove: number[] = [];
    const first = failingModel([() => { throw apiErr(503); }]);
    const second = failingModel([() => { throw apiErr(503); }, answer("from second")]);
    const c1 = { provider: "prv", model: "m1" };
    const c2 = { provider: "prv", model: "m2" };
    const multi = new FailoverModel({
      task: "chat", initial: [c1, c2], plan: async () => [c1, c2], firstChunkTimeoutMs: 1_000,
      sleep: async (ms) => { sleptMove.push(ms); },
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: ref.model === "m1" ? first.model : second.model }),
      newCallId: () => "dec",
    });
    await drain((await multi.doStream(call as never)).stream);
    expect(first.getCalls()).toBe(1);
    expect(second.getCalls()).toBe(2);
    expect(sleptMove).toHaveLength(1);

    // x-should-retry: false skips retries even on 429 or 503.
    const noRetry = failingModel([() => { throw apiErr(503, { responseHeaders: { "x-should-retry": "false" } }); }, answer("never")]);
    const sleptNoRetry: number[] = [];
    const blocked = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000,
      sleep: async (ms) => { sleptNoRetry.push(ms); },
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: noRetry.model }),
      newCallId: () => "dec",
    });
    await expect(blocked.doStream(call as never)).rejects.toMatchObject({ category: "unavailable" });
    expect(noRetry.getCalls()).toBe(1);
    expect(sleptNoRetry).toEqual([]);
  });

  it("honours retry-after-ms and retry-after (seconds and HTTP date) and enforces the 20 s cap as rate_limited", async () => {
    const slept: number[] = [];
    const futureDate = new Date(Date.now() + 3_000).toUTCString();
    const flaky = failingModel([
      () => { throw apiErr(429, { responseHeaders: { "retry-after-ms": "1250" } }); },
      () => { throw apiErr(429, { responseHeaders: { "retry-after": "2" } }); },
      answer("ok"),
    ]);
    const f1 = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000,
      sleep: async (ms) => { slept.push(ms); },
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: flaky.model }),
      newCallId: () => "dec",
    });
    await drain((await f1.doStream(call as never)).stream);
    expect(slept).toEqual([1250, 2000]);

    // HTTP-date Retry-After.
    const dateSlept: number[] = [];
    const dated = failingModel([
      () => { throw apiErr(429, { responseHeaders: { "retry-after": futureDate } }); },
      answer("ok"),
    ]);
    const fDate = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000,
      sleep: async (ms) => { dateSlept.push(ms); },
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: dated.model }),
      newCallId: () => "dec",
    });
    await drain((await fDate.doStream(call as never)).stream);
    expect(dateSlept).toHaveLength(1);
    expect(dateSlept[0]).toBeGreaterThan(1_000);
    expect(dateSlept[0]).toBeLessThanOrEqual(4_000);

    // Single wait > 20 s: do not wait, fail immediately as rate_limited (even on HTTP 503).
    const capSlept: number[] = [];
    const tooLong = failingModel([
      () => { throw apiErr(503, { responseHeaders: { "retry-after": "25" } }); },
      answer("never"),
    ]);
    const fCap = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000,
      sleep: async (ms) => { capSlept.push(ms); },
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: tooLong.model }),
      newCallId: () => "dec",
    });
    await expect(fCap.doStream(call as never)).rejects.toMatchObject({ category: "rate_limited" });
    expect(capSlept).toEqual([]);
    expect(tooLong.getCalls()).toBe(1);

    // Cumulative wait > 20 s: first wait (12 s) runs, second wait (10 s) exceeds 20 s total and fails as rate_limited.
    const cumSlept: number[] = [];
    const cum = failingModel([
      () => { throw apiErr(429, { responseHeaders: { "retry-after": "12" } }); },
      () => { throw apiErr(429, { responseHeaders: { "retry-after": "10" } }); },
      answer("never"),
    ]);
    const fCum = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000,
      sleep: async (ms) => { cumSlept.push(ms); },
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: cum.model }),
      newCallId: () => "dec",
    });
    await expect(fCum.doStream(call as never)).rejects.toMatchObject({ category: "rate_limited" });
    expect(cumSlept).toEqual([12_000]);
    expect(cum.getCalls()).toBe(2);
  });

  it("aborts during the retry wait immediately and leaves no timer or listener behind", async () => {
    const controller = new AbortController();
    const calls: CallRecord[] = [];
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const flaky = failingModel([
      () => { throw apiErr(429, { responseHeaders: { "retry-after": "15" } }); },
      answer("never"),
    ]);
    // Uses the real defaultSleep (no sleep override) so timer and abort cleanup are actually exercised.
    const failover = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000,
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: flaky.model }),
      newCallId: () => "dec_abort", onCall: (record) => calls.push(record),
    });
    const started = performance.now();
    const pending = failover.doStream({ ...call, abortSignal: controller.signal } as never);
    setTimeout(() => controller.abort(new DOMException("stopped", "AbortError")), 15);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(flaky.getCalls()).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.attempts).toHaveLength(1);
    expect(clearSpy).toHaveBeenCalled();
    // Every abort listener added to the signal used `{ once: true }` so firing removed it.
    expect(addSpy.mock.calls.every(([, , opts]) => typeof opts === "object" && opts?.once === true)).toBe(true);
    clearSpy.mockRestore();
    addSpy.mockRestore();
  });

  it("does not retry no_credit, auth or 400 errors", async () => {
    const nonRetryable = [
      { err: apiErr(402), category: "no_credit" },
      { err: apiErr(429, { data: { error: { code: "insufficient_quota" } } }), category: "no_credit" },
      { err: apiErr(429, { data: { error: { details: { error_code: "enforced_spend_limit_reached" } } } }), category: "no_credit" },
      { err: apiErr(401), category: "auth" },
      { err: apiErr(403), category: "auth" },
      { err: apiErr(400), category: "bad_request" },
    ];
    for (const { err, category } of nonRetryable) {
      const slept: number[] = [];
      const m = failingModel([() => { throw err; }, answer("never")]);
      const failover = new FailoverModel({
        task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000,
        sleep: async (ms) => { slept.push(ms); },
        resolve: async (ref) => ({ ref, kind: "openai-compatible", model: m.model }),
        newCallId: () => "dec",
      });
      await expect(failover.doStream(call as never)).rejects.toMatchObject({ category });
      expect(m.getCalls()).toBe(1);
      expect(slept).toEqual([]);
    }
  });

  it("waits and retries when OpenRouter holds back credit for calls still running", async () => {
    const slept: number[] = [];
    const m = failingModel([
      () => { throw apiErr(402, { data: { error: { metadata: { limit_source: "openrouter_in_flight_budget" } } }, responseHeaders: { "retry-after": "3" } }); },
      answer("done"),
    ]);
    const failover = new FailoverModel({
      task: "chat", initial: [candidate], plan: async () => [candidate], firstChunkTimeoutMs: 1_000,
      sleep: async (ms) => { slept.push(ms); },
      resolve: async (ref) => ({ ref, kind: "openrouter", model: m.model }),
      newCallId: () => "dec",
    });
    await failover.doStream(call as never);
    expect(m.getCalls()).toBe(2);
    expect(slept).toEqual([3_000]);
  });

  it("gives a reasoning model more room for its answer, unless the profile sets a limit", async () => {
    const limitFor = async (ref: Candidate, kind: "openrouter" | "openai-compatible") => {
      let sent: number | undefined;
      const m = failingModel([answer("ok")]);
      const model = { ...m.model, doStream: async (options: CallOptions) => { sent = options.maxOutputTokens; return m.model.doStream(options); } } as LanguageModelV4;
      await new FailoverModel({
        task: "chat", initial: [ref], plan: async () => [ref], firstChunkTimeoutMs: 1_000,
        resolve: async (r) => ({ ref: r, kind, model }), newCallId: () => "dec",
      }).doStream(call as never);
      return sent;
    };
    const base = { ...candidate, contextTokens: 1_000_000 };
    const reasoning = { tools: true, images: true, reasoning: true };
    expect(await limitFor(base, "openrouter")).toBe(4_096);
    expect(await limitFor({ ...base, supports: reasoning }, "openrouter")).toBe(16_384);
    expect(await limitFor({ ...base, supports: reasoning, contextTokens: 32_000 }, "openrouter")).toBe(4_000);
    expect(await limitFor({ ...base, supports: reasoning, maxOutputTokens: 2_000 }, "openrouter")).toBe(2_000);
    expect(await limitFor({ ...base, supports: reasoning }, "openai-compatible")).toBe(4_096);
  });

  it("recovers a locked model failing on a later step by retrying it first, and keeps usage exact", async () => {
    const slept: number[] = [];
    const calls: CallRecord[] = [];
    const primary = failingModel([
      answer("step one"),
      () => { throw apiErr(503); },
      answer("step two"),
    ]);
    const backup = failingModel([answer("backup unused")]);
    const c1 = { provider: "prv", model: "m1", price: { inputPerMTok: 1000, outputPerMTok: 1000 } };
    const c2 = { provider: "prv", model: "m2", price: { inputPerMTok: 1000, outputPerMTok: 1000 } };
    const failover = new FailoverModel({
      task: "chat", initial: [c1, c2], plan: async () => [c1, c2], firstChunkTimeoutMs: 1_000,
      sleep: async (ms) => { slept.push(ms); },
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: ref.model === "m1" ? primary.model : backup.model }),
      newCallId: () => `dec_${calls.length + 1}`, onCall: (record) => calls.push(record),
    });
    expect((await drain((await failover.doStream(call as never)).stream)).find((p) => p.type === "text-delta")?.delta).toBe("step one");
    expect((await drain((await failover.doStream(call as never)).stream)).find((p) => p.type === "text-delta")?.delta).toBe("step two");
    expect(primary.getCalls()).toBe(3);
    expect(backup.getCalls()).toBe(0);
    expect(slept).toHaveLength(1);
    expect(failover.current?.model).toBe("m1");
    expect(failover.answered).toEqual({ provider: "prv", model: "m1", fellBack: false });
    expect(calls[1]).toMatchObject({
      chosenIndex: 0,
      attempts: [
        { model: "m1", ok: false, error: "unavailable", ms: expect.any(Number) },
        { model: "m1", ok: true, ms: expect.any(Number) },
      ],
    });
    expect(failover.usage).toMatchObject({ inputTokens: 10, outputTokens: 4 });
    expect(failover.costUsd).toBeCloseTo(0.014, 6);
  });

  it("switches a locked model to another candidate when retries fail on a later step, locking the new model", async () => {
    const slept: number[] = [];
    const calls: CallRecord[] = [];
    const primary = failingModel([
      answer("step one"),
      () => { throw apiErr(503); },
      () => { throw apiErr(503); },
      () => { throw apiErr(503); },
    ]);
    const backup = failingModel([answer("step two from backup"), answer("step three from backup")]);
    const c1 = { provider: "prv", model: "m1", price: { inputPerMTok: 1000, outputPerMTok: 1000 } };
    const c2 = { provider: "prv", model: "m2", price: { inputPerMTok: 1000, outputPerMTok: 1000 } };
    const failover = new FailoverModel({
      task: "chat", initial: [c1, c2], plan: async () => [c1, c2], firstChunkTimeoutMs: 1_000,
      sleep: async (ms) => { slept.push(ms); },
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: ref.model === "m1" ? primary.model : backup.model }),
      newCallId: () => `dec_${calls.length + 1}`, onCall: (record) => calls.push(record),
    });
    await drain((await failover.doStream(call as never)).stream);
    const step2 = await drain((await failover.doStream(call as never)).stream);
    expect(step2.find((p) => p.type === "text-delta")?.delta).toBe("step two from backup");
    expect(primary.getCalls()).toBe(4); // 1 ok + 1 initial + 2 retries
    expect(backup.getCalls()).toBe(1);
    expect(slept).toHaveLength(2);
    expect(failover.current?.model).toBe("m2");
    expect(failover.answered).toEqual({ provider: "prv", model: "m2", fellBack: true });
    expect(calls[1]).toMatchObject({
      chosenIndex: 1,
      attempts: [
        { model: "m1", ok: false, error: "unavailable" },
        { model: "m1", ok: false, error: "unavailable" },
        { model: "m1", ok: false, error: "unavailable" },
        { model: "m2", ok: true },
      ],
    });
    // Step 3 uses the newly locked m2 directly and keeps fellBack: true.
    const step3 = await drain((await failover.doStream(call as never)).stream);
    expect(step3.find((p) => p.type === "text-delta")?.delta).toBe("step three from backup");
    expect(primary.getCalls()).toBe(4);
    expect(backup.getCalls()).toBe(2);
    expect(failover.answered).toEqual({ provider: "prv", model: "m2", fellBack: true });
    expect(failover.usage).toMatchObject({ inputTokens: 15, outputTokens: 6 });
    expect(failover.costUsd).toBeCloseTo(0.021, 6);
  });

  it("never restarts a locked step once content has started streaming", async () => {
    const primary = failingModel([
      answer("step one"),
      [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "1" },
        { type: "text-delta", id: "1", delta: "halfway" },
        { type: "error", error: apiErr(503) },
      ],
    ]);
    const backup = failingModel([answer("must not run")]);
    const c1 = { provider: "prv", model: "m1" };
    const c2 = { provider: "prv", model: "m2" };
    const failover = new FailoverModel({
      task: "chat", initial: [c1, c2], plan: async () => [c1, c2], firstChunkTimeoutMs: 1_000,
      sleep: async () => {},
      resolve: async (ref) => ({ ref, kind: "openai-compatible", model: ref.model === "m1" ? primary.model : backup.model }),
      newCallId: () => "dec",
    });
    await drain((await failover.doStream(call as never)).stream);
    const parts = await drain((await failover.doStream(call as never)).stream);
    expect(parts.map((p) => p.type)).toEqual(["stream-start", "text-start", "text-delta", "error"]);
    expect(primary.getCalls()).toBe(2);
    expect(backup.getCalls()).toBe(0);
  });
});

describe("no_credit classification and messaging", () => {
  it("classifies HTTP 402, OpenAI quota/spend-limit 429s and Anthropic spend-limit 429s as no_credit without prose matching", async () => {
    const { APICallError } = await import("ai");
    const err = (statusCode: number, data?: unknown, responseBody?: string) =>
      new APICallError({ message: "SecretProvider: billing detail sk-secret", url: "https://x/v1", requestBodyValues: {}, statusCode, data, responseBody });

    expect(errorCategory(err(402))).toBe("no_credit");
    // OpenRouter's hold on credit for calls still running clears by itself, so it is a wait, not an empty account.
    const inFlight = { error: { code: 402, metadata: { limit_source: "openrouter_in_flight_budget" } } };
    expect(errorCategory(err(402, inFlight))).toBe("rate_limited");
    expect(errorCategory(err(402, undefined, JSON.stringify(inFlight)))).toBe("rate_limited");
    expect(errorCategory(err(402, { error: { code: 402, metadata: null } }))).toBe("no_credit");
    for (const code of [
      "insufficient_quota",
      "credit_balance_exhausted",
      "organization_spend_limit_exceeded",
      "project_spend_limit_exceeded",
      "api_key_spend_limit_exceeded",
    ]) {
      expect(errorCategory(err(429, { error: { code } }))).toBe("no_credit");
      expect(errorCategory(err(429, undefined, JSON.stringify({ error: { code } })))).toBe("no_credit");
    }
    expect(errorCategory(err(429, { error: { type: "insufficient_quota" } }))).toBe("no_credit");
    expect(errorCategory(err(429, { error: { type: "rate_limit_error", details: { error_code: "enforced_spend_limit_reached" } } }))).toBe("no_credit");
    expect(errorCategory(err(429, undefined, JSON.stringify({ error: { details: { error_code: "enforced_spend_limit_reached" } } })))).toBe("no_credit");

    // Plain 429, oversized responseBody, Anthropic 400 credit prose, and 401/403 do not map to no_credit.
    expect(errorCategory(err(429, { error: { code: "rate_limit_exceeded" } }))).toBe("rate_limited");
    expect(errorCategory(err(429, undefined, JSON.stringify({ error: { code: "insufficient_quota", pad: "x".repeat(20_000) } })))).toBe("rate_limited");
    expect(errorCategory(err(400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }))).toBe("bad_request");
    expect(errorCategory(err(401))).toBe("auth");
    expect(errorCategory(err(403))).toBe("auth");

    // Member and admin sentences never leak raw provider text.
    expect(memberErrorSentence("no_credit")).toBe("The bot's model is out of credit. Ask an admin to check it.");
    const adminText = describeModelError(err(402));
    expect(adminText).toMatch(/out of credit|spending limit/i);
    expect(adminText).toMatch(/add credit|raise the limit/i);
    expect(adminText).not.toContain("SecretProvider");
    expect(adminText).not.toContain("sk-secret");
  });

  it("reports no_credit cleanly over mocked HTTP without retrying the provider", async () => {
    const http = mockHttp(() => Response.json(
      { type: "error", error: { type: "rate_limit_error", message: "Anthropic secret billing text", details: { error_code: "enforced_spend_limit_reached" } } },
      { status: 429 },
    ));
    h = await startHarness({ fetch: http.fetch });
    await h.addProvider({ id: "prv_ant", kind: "anthropic" }, "sk-ant-secret");
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_ant", model: "claude-sonnet-5-6" }, fallbacks: [] } });
    const member = await h.addUser("alice");
    const id = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, member)).id as string;
    const chunks = await readChunks(await h.send(id, "hi", {}, member));
    expect(http.seen).toHaveLength(1); // never retried
    expect(chunks.find((c) => c.type === "error").errorText).toBe("The bot's model is out of credit. Ask an admin to check it.");
    expect(JSON.stringify(chunks)).not.toContain("Anthropic");
  });
});

describe("OpenRouter parity", () => {
  it("sends top-level cache_control only for anthropic/ slugs, applies REASONING_OUTPUT_FLOOR, and records cached tokens and BYOK cost", async () => {
    const http = mockHttp((req) => {
      if (!req.body.stream) {
        return json({
          id: "c_title", object: "chat.completion", created: 1, model: req.body.model,
          choices: [{ index: 0, message: { role: "assistant", content: "Short title" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, cost: 0.01, is_byok: false, cost_details: { upstream_inference_cost: 0.009 } },
        });
      }
      const isByok = req.body.model === "openai/gpt-6-luna";
      return sse("answer", isByok
        ? {
            prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050,
            prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 100 },
            cost: 0.02, is_byok: true, cost_details: { upstream_inference_cost: 0.40 },
          }
        : {
            prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050,
            prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 100 },
            cost: 0.60, is_byok: false, cost_details: { upstream_inference_cost: 0.58 },
          });
    });
    h = await startHarness({ fetch: http.fetch });
    await h.addProvider({ id: "prv_or", kind: "openrouter", baseUrl: "https://openrouter.test/api/v1" }, "sk-or-secret");

    const claudeBot = await h.addBot("ClaudeBot", { routing: { primary: { provider: "prv_or", model: "anthropic/claude-sonnet-5.6" }, fallbacks: [] } });
    const claudeChat = await direct(h, claudeBot.id);
    const claudeChunks = await readChunks(await h.send(claudeChat, "hi"));
    await h.idle();
    expect(claudeChunks.find((c) => c.type === "finish").messageMetadata).toMatchObject({ inputTokens: 1000, cacheReadTokens: 800, outputTokens: 50 });
    const claudeTurn = http.seen.find((s) => s.body.model === "anthropic/claude-sonnet-5.6" && s.body.stream)!;
    const claudeTitle = http.seen.find((s) => s.body.model === "anthropic/claude-sonnet-5.6" && !s.body.stream)!;
    expect(claudeTurn.body.cache_control).toEqual({ type: "ephemeral" });
    expect(claudeTitle.body.max_tokens).toBe(REASONING_OUTPUT_FLOOR);
    // Non-BYOK: cost is 0.60 (turn) + 0.01 (title) = 0.61; upstream_inference_cost is not double-counted.
    const day = new Date(h.clock.time).toISOString().slice(0, 10);
    expect((await h.ctx.docs.get<{ usd: number }>(keys.workspace, `spend#${claudeBot.id}#${day}`))?.data.usd).toBeCloseTo(0.61, 6);

    const openaiBot = await h.addBot("GptBot", { routing: { primary: { provider: "prv_or", model: "openai/gpt-6-luna" }, fallbacks: [] } });
    const decisions: any[] = [];
    const prevModels = h.ctx.services.models;
    const gptProfile = ModelProfile.parse({ id: "mpf_gpt", label: "GPT", provider: "prv_or", model: "openai/gpt-6-luna", tier: "small", createdAt: 0, updatedAt: 0 });
    await h.ctx.docs.put(keys.workspace, keys.modelProfile(gptProfile.id), gptProfile);
    const gptPolicy = ModelPolicy.parse({ id: "pol_gpt", name: "GPT", tasks: { chat: { simple: [gptProfile.id], standard: [gptProfile.id], complex: [gptProfile.id] } }, complexity: { judge: "off" }, compaction: {}, isDefault: true, createdAt: 0, updatedAt: 0 });
    h.ctx.services.models = {
      policyForBot: async () => gptPolicy,
      resolve: async () => ({ policy: gptPolicy, candidates: [{ profileId: gptProfile.id, provider: "prv_or", model: "openai/gpt-6-luna", contextTokens: 128_000, supports: gptProfile.supports }] }),
      record: async (d) => { decisions.push(d); },
    } satisfies ModelDirectory;
    try {
      const gptChat = await direct(h, openaiBot.id);
      await readChunks(await h.send(gptChat, "hi"));
      await h.idle();
    } finally {
      h.ctx.services.models = prevModels;
    }
    const gptTurn = http.seen.find((s) => s.body.model === "openai/gpt-6-luna" && s.body.stream)!;
    expect(gptTurn.body.cache_control).toBeUndefined();
    const chatDecision = decisions.find((d) => d.task === "chat")!;
    expect(chatDecision).toMatchObject({ inputTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: 100, outputTokens: 50, costEstimated: false });
    // BYOK: 0.02 OpenRouter fee + 0.40 upstream inference cost = 0.42.
    expect(chatDecision.costUsd).toBeCloseTo(0.42, 6);
  });

  it("applies provider OpenRouter zdr to a policy bot without pinned routing and prevents loosening privacy", async () => {
    const http = mockHttp(() => sse("private"));
    h = await startHarness({ fetch: http.fetch });
    await h.addProvider(
      { id: "prv_or", kind: "openrouter", baseUrl: "https://openrouter.test/api/v1", openrouter: { zdr: true, dataCollection: "deny" } },
      "sk-or-secret",
    );
    const profile = ModelProfile.parse({ id: "mpf_or", label: "OR", provider: "prv_or", model: "openai/gpt-6-luna", tier: "small", createdAt: 0, updatedAt: 0 });
    await h.ctx.docs.put(keys.workspace, keys.modelProfile(profile.id), profile);
    const policy = ModelPolicy.parse({ id: "pol_or", name: "OR", tasks: { chat: { simple: [profile.id], standard: [profile.id], complex: [profile.id] } }, complexity: { judge: "off" }, compaction: {}, isDefault: true, createdAt: 0, updatedAt: 0 });
    h.ctx.services.models = {
      policyForBot: async () => policy,
      resolve: async () => ({ policy, candidates: [{ profileId: profile.id, provider: "prv_or", model: "openai/gpt-6-luna", contextTokens: 128_000, supports: profile.supports }] }),
      record: async () => {},
    };

    // Bot without pinned routing at all still gets the provider's zdr and data_collection settings.
    const unpinned = await h.addBot("PolicyBot", { routing: undefined });
    expect(streamedText(await readChunks(await h.send(await direct(h, unpinned.id), "hi")))).toBe("private");
    await h.idle();
    expect(http.seen.find((s) => s.body.stream)!.body.provider).toEqual({ zdr: true, data_collection: "deny" });

    // Bot attempting to loosen zdr/dataCollection keeps provider privacy while refining sort.
    const refining = await h.addBot("RefiningBot", {
      routing: { primary: { provider: "prv_or", model: "openai/gpt-6-luna" }, fallbacks: [], openrouter: { zdr: false, dataCollection: "allow", sort: "latency" } },
    });
    http.seen.length = 0;
    expect(streamedText(await readChunks(await h.send(await direct(h, refining.id), "hi")))).toBe("private");
    await h.idle();
    expect(http.seen.find((s) => s.body.stream)!.body.provider).toEqual({ zdr: true, data_collection: "deny", sort: "latency" });
  });
});

describe("workingTokens window helpers", () => {
  it("computes smallestWorkingWindow as min(workingTokens ?? contextTokens, contextTokens) without changing smallestWindow", () => {
    const candidates = [
      { provider: "p", model: "a", contextTokens: 1_000_000, workingTokens: 200_000 },
      { provider: "p", model: "b", contextTokens: 1_050_000, workingTokens: 100_000 },
    ];
    expect(smallestWindow(candidates)).toBe(1_000_000);
    expect(smallestWorkingWindow(candidates)).toBe(100_000);
    expect(smallestWorkingWindow([{ provider: "p", model: "c", contextTokens: 32_000, workingTokens: 200_000 }])).toBe(32_000);
    expect(smallestWorkingWindow([{ provider: "p", model: "d", contextTokens: 128_000 }])).toBe(128_000);
  });
});

it("estimates tokens exactly as the regular-expression version did", () => {
  const reference = (text: string) => {
    let tokens = 0;
    for (const match of text.matchAll(/[A-Za-z0-9+/=_-]+|\s+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[^]/gu)) {
      const run = match[0];
      if (/^\s/u.test(run)) tokens += Math.max(Buffer.byteLength(run) / 6, (run.match(/[\n\t]/g)?.length ?? 0) / 2);
      else if (/^[A-Za-z0-9+/=_-]/.test(run)) tokens += run.length >= 24 && /[\d+/=_-]|[a-z][A-Z]/.test(run) ? run.length * 0.9 : Math.ceil(run.length / 4);
      else if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(run)) tokens += 2 * [...run].length;
      else tokens += Math.max(1, Buffer.byteLength(run) * 0.8);
    }
    return Math.ceil(tokens);
  };
  const samples = [
    "", "hello world", "  \n\t\n  ", JSON.stringify({ a: [1, 2, 3], b: "x".repeat(40) }), "sk-ABCdefGHIjklMNOpqrSTUvwxYZ0123456789",
    "camelCaseIdentifierThatIsLong", "手順を確認してください。それから한국어 テキスト", "emoji 🎉👩‍💻 and  nbsp em　ideographic﻿",
    "lone \ud800 surrogate \udc00 halves", "Привет, мир! Ünïcödé — “quotes”", "a-b_c=d/e+f".repeat(5), "𠀀𠀁 extension B and 𝒜 math",
  ];
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const alphabet = ["a", "Z", "0", "-", " ", "\n", "\t", "手", "ア", "한", "é", "🎉", " ", " ", "{", "\"", "\ud800", "x", "Y", "/"];
  for (let i = 0; i < 300; i++) samples.push(Array.from({ length: Math.floor(random() * 80) }, () => alphabet[Math.floor(random() * alphabet.length)]).join(""));
  for (const sample of samples) expect(estimateTokens(sample), JSON.stringify(sample)).toBe(reference(sample));
});
