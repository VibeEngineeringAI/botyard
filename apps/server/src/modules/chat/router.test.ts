import { afterEach, describe, expect, it, vi } from "vitest";
import { experimental_decide } from "ai";
import { ComputerSpec, keys, type ModelRef } from "@botyard/core";
import { fakeCoordinator, lastUserText, readChunks, scripted, startHarness, streamedText, type Harness, type Step } from "./test-helpers.ts";
import { resolveDecisionModel, estimateCharge, estimateTokens, FailoverModel, REASONING_OUTPUT_FLOOR, type CallRecord, type LanguageModelV4 } from "./router.ts";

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

  it("keeps Savant reasoning sealed while replaying it on tool calls and later turns", async () => {
    let step = 0;
    const http = mockHttp(({ body }) => {
      if (!body.stream) return json({ choices: [{ message: { role: "assistant", content: "Notes" }, finish_reason: "stop" }] });
      if (++step > 1) return sse("Read", { prompt_tokens_details: { cached_tokens: 5 } });
      const delta = {
        reasoning: "rt1.sealed",
        tool_calls: [{ index: 0, type: "function", id: "read1", function: { name: "computer_read_file", arguments: '{"path":"notes.txt"}' } }],
      };
      return eventStream([{
        id: "c", model: "subq-savant-1.5", choices: [{ index: 0, delta, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 11, completion_tokens: 12, total_tokens: 23, completion_tokens_details: { reasoning_tokens: 6 } },
      }]);
    });
    h = await startHarness({ fetch: http.fetch });
    h.ctx.services.coordinator = fakeCoordinator();
    await h.addProvider({ id: "prv_subq", kind: "subq" }, "fixture-subq");
    const bot = await h.addBot("Savant", {
      computer: ComputerSpec.parse({ enabled: true }),
      routing: { primary: { provider: "prv_subq", model: "subq-savant-1.5" }, fallbacks: [] },
    });
    const id = await direct(h, bot.id);
    const chunks = await readChunks(await h.send(id, "read notes"));
    expect(streamedText(chunks)).toBe("Read");
    expect(chunks.some(c => c.type === "reasoning-delta" && c.delta)).toBe(false);
    const answer = (await h.messages(id))[1]!;
    expect(answer.parts).toContainEqual(expect.objectContaining({ type: "reasoning", text: "" }));
    expect(answer.meta).toMatchObject({ cacheReadTokens: 5, outputTokens: 15, inputTokens: 18 });
    await readChunks(await h.send(id, "what else?"));
    const turns = http.seen.filter(s => s.body.stream);
    expect(turns[0]).toMatchObject({
      url: "https://api.subq.ai/v1/chat/completions", headers: { authorization: "Bearer fixture-subq" },
      body: { model: "subq-savant-1.5", temperature: 1, reasoning_effort: "high", prompt_cache_key: expect.any(String), max_tokens: 32768, stream_options: { include_usage: true } },
    });
    expect(turns).toHaveLength(3);
    expect(turns[1]!.body.prompt_cache_key).toBe(turns[0]!.body.prompt_cache_key);
    for (const turn of turns.slice(1)) {
      expect(turn.body.messages).toContainEqual(expect.objectContaining({ role: "assistant", reasoning: "rt1.sealed" }));
      expect(JSON.stringify(turn.body)).not.toContain("reasoning_content");
    }
  });

  it("uses Snap's decisions endpoint for review questions, including custom gateways", async () => {
    const http = mockHttp(() => json({ answers: { summarize: { type: "noul", noul: 0.87 } }, usage: { input_tokens: 123, output_tokens: 0 } }));
    h = await startHarness();
    await h.addProvider({ id: "prv_snap", kind: "subq", baseUrl: "https://gateway.example/v1/" }, "snap-key");
    const model = await resolveDecisionModel(h.ctx, { provider: "prv_snap", model: "subq-snap-1.3" }, { fetch: http.fetch });
    const result = await experimental_decide({
      model: model!, state: { notes: "test" }, questions: { summarize: { type: "boolean", instructions: "Summarize?" } },
    });
    expect(http.seen[0]).toMatchObject({
      url: "https://gateway.example/v1/systemone", headers: { authorization: "Bearer snap-key" },
      body: { model: "subq-snap-1.3", store: false, state: { notes: "test" }, questions: { summarize: { type: "noul", instructions: "Summarize?" } } },
    });
    expect(result.answers.summarize).toEqual({ type: "boolean", probability: 0.87 });
    expect(result.usage).toMatchObject({ inputTokens: 123, outputTokens: 0 });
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
  it("tells an account without credit from a burst of calls and from a malformed request", async () => {
    const { APICallError } = await import("ai");
    const { errorCategory } = await import("./router.ts");
    const answer = (statusCode: number, error: object) =>
      errorCategory(new APICallError({ message: "x", url: "http://x/v1", requestBodyValues: {}, statusCode, responseBody: JSON.stringify({ error }) }));
    expect(answer(429, { code: "insufficient_quota" })).toBe("no_credit");
    expect(answer(429, { code: "rate_limit_exceeded" })).toBe("rate_limited");
    expect(answer(400, { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." })).toBe("no_credit");
    expect(answer(400, { type: "invalid_request_error", message: "max_tokens is too large" })).toBe("bad_request");
    expect(answer(402, {})).toBe("no_credit");
    expect(answer(401, {})).toBe("auth");
  });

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
