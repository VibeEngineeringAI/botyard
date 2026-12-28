/**
 * Reasoning summaries: a profile marked as reasoning asks OpenAI and Anthropic
 * to return a summary of the model's reasoning instead of a sealed, empty part.
 * Over mocked HTTP in each vendor's wire format, through a tool round trip, so
 * the second request shows what is replayed and what the provider can cache.
 */
import { afterEach, expect, it } from "vitest";
import { ComputerSpec, keys, ModelPolicy, ModelProfile, type ModelDirectory, type Viewer } from "@botyard/core";
import { fakeCoordinator, readChunks, startHarness, streamedText, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const eventStream = (events: object[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

/** Records every request; streamed ones are answered in order, other calls (titles and the like) get `aside`. */
function turns(replies: Response[], aside: () => Response) {
  const streamed: any[] = [];
  const asides: any[] = [];
  const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (!body.stream) {
      asides.push(body);
      return aside();
    }
    streamed.push(body);
    return replies[streamed.length - 1]!;
  }) as typeof fetch;
  return { fetch: fetchFn, streamed, asides };
}

/** A bot whose policy sends every task to one profile of `provider`. */
async function setUp(
  fetchFn: typeof fetch,
  provider: { id: string; kind: "openai" | "anthropic" | "openrouter" },
  model: string,
  reasoning: boolean,
  effort?: ModelProfile["effort"],
) {
  h = await startHarness({ fetch: fetchFn });
  const computer = fakeCoordinator();
  computer.exec = async (command) => ({ stdout: "Linux\n", stderr: "", exitCode: 0, timedOut: false, command }) as never;
  h.ctx.services.coordinator = computer;
  await h.addProvider(provider, "sk-fixture");
  const profile = ModelProfile.parse({
    id: "mpf_test", label: "Test", provider: provider.id, model, tier: "small",
    supports: { tools: true, images: false, reasoning }, ...(effort ? { effort } : {}), createdAt: 0, updatedAt: 0,
  });
  await h.ctx.docs.put(keys.workspace, keys.modelProfile(profile.id), profile);
  const policy = ModelPolicy.parse({ id: "pol_test", name: "Test", tasks: { chat: { simple: [profile.id], standard: [profile.id], complex: [profile.id] } }, complexity: { judge: "off" }, compaction: {}, isDefault: true, createdAt: 0, updatedAt: 0 });
  const models: ModelDirectory = {
    policyForBot: async () => policy,
    resolve: async () => ({ policy, candidates: [{ profileId: profile.id, provider: profile.provider, model: profile.model, contextTokens: profile.contextTokens, supports: profile.supports }] }),
    record: async () => {},
  };
  h.ctx.services.models = models;
  return h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true }) });
}

async function ask(botId: string, viewer?: Viewer) {
  const id = (await h!.call("POST", "conversations", { kind: "direct", botIds: [botId] }, 201, viewer)).id as string;
  const chunks = await readChunks(await h!.send(id, "which kernel are you on?", {}, viewer));
  await h!.idle();
  expect(chunks.filter((c) => c.type === "error")).toEqual([]);
  expect(streamedText(chunks)).toBe("It is Linux.");
  return { id, chunks, reasoning: chunks.filter((c) => c.type === "reasoning-delta").map((c) => c.delta).join("") };
}

const withoutCacheMarks = (value: unknown) => JSON.stringify(value).replaceAll(',"cache_control":{"type":"ephemeral"}', "");

// --- Anthropic -----------------------------------------------------------------------

const antStart = (id: string) => ({ type: "message_start", message: { id, type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, output_tokens: 1 } } });
const antEnd = (reason: string) => [{ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 4 } }, { type: "message_stop" }];

/** A step that thinks (with `summary` as the thinking text, as the API returns it when asked), then runs a command; and the answer. */
function anthropicTurns(summary: string) {
  return turns([
    eventStream([
      antStart("msg_1"),
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      ...(summary ? [{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: summary } }] : []),
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-sealed-1" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "computer_exec", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: "uname -s" }) } },
      { type: "content_block_stop", index: 1 },
      ...antEnd("tool_use"),
    ]),
    eventStream([
      antStart("msg_2"),
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "It is Linux." } },
      { type: "content_block_stop", index: 0 },
      ...antEnd("end_turn"),
    ]),
  ], () => Response.json({ id: "msg_t", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "Kernel" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 3 } }));
}

it("Anthropic: a reasoning profile asks for summarized thinking on every call, and the prompt still only grows at the end", async () => {
  const http = anthropicTurns("I'll check the kernel with uname.");
  const bot = await setUp(http.fetch, { id: "prv_ant", kind: "anthropic" }, "claude-haiku-5-5", true);
  const { id, reasoning } = await ask(bot.id);

  // The same setting on every call to the model: the turn's two steps and the title.
  const [first, second] = http.streamed;
  expect(http.asides.length).toBeGreaterThan(0);
  for (const call of [first, second, ...http.asides]) expect(call.thinking).toEqual({ type: "adaptive", display: "summarized" });

  // The summary reaches the reader and is stored with the part.
  expect(reasoning).toBe("I'll check the kernel with uname.");
  const stored = (await h!.messages(id)).at(-1)!;
  expect(stored.parts.filter((p) => p.type === "reasoning")).toEqual([expect.objectContaining({ text: "I'll check the kernel with uname.", state: "done" })]);

  // The thinking block goes back exactly as it came, ahead of the tool use it led to.
  expect(second.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "user"]);
  expect(second.messages[1].content.map((block: { type: string }) => block.type)).toEqual(["thinking", "tool_use"]);
  expect(second.messages[1].content[0]).toEqual({ type: "thinking", thinking: "I'll check the kernel with uname.", signature: "sig-sealed-1" });

  // Caching is untouched: two marks per call, and the second call starts with exactly what the first sent.
  for (const call of [first, second]) {
    expect(call.system.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(call.messages.at(-1).content.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(JSON.stringify(call).match(/"cache_control"/g)).toHaveLength(2);
  }
  expect(withoutCacheMarks(second.tools)).toBe(withoutCacheMarks(first.tools));
  expect(withoutCacheMarks(second.system)).toBe(withoutCacheMarks(first.system));
  expect(withoutCacheMarks(second.messages[0])).toBe(withoutCacheMarks(first.messages[0]));
});

it("Anthropic: a member reads the summary and still nothing about the model behind it", async () => {
  const http = anthropicTurns("I'll check the kernel with uname.");
  const bot = await setUp(http.fetch, { id: "prv_ant", kind: "anthropic" }, "claude-haiku-5-5", true);
  const alice = await h!.addUser("alice");
  const { id, chunks, reasoning } = await ask(bot.id, alice);
  expect(reasoning).toBe("I'll check the kernel with uname.");
  const stored = (await h!.messages(id, alice)).at(-1)!;
  const part = stored.parts.find((p) => p.type === "reasoning")!;
  expect(part).toMatchObject({ text: "I'll check the kernel with uname.", state: "done" });
  expect(part).not.toHaveProperty("providerMetadata");
  for (const seen of [JSON.stringify(chunks), JSON.stringify(stored)]) {
    for (const hidden of ["claude-haiku-5-5", "prv_ant", "mpf_test", "anthropic", "sig-sealed-1", "providerMetadata", "ProviderMetadata"]) expect(seen).not.toContain(hidden);
  }
  // What is stored keeps the signature: it is what lets the block be replayed on the next turn.
  expect(JSON.stringify((await h!.ctx.docs.query(keys.messages(id), { prefix: "msg#" })).items)).toContain("sig-sealed-1");
});

it("Anthropic: asks for nothing when the profile is not marked as reasoning, or the model has no adaptive thinking", async () => {
  const plain = anthropicTurns("");
  await ask((await setUp(plain.fetch, { id: "prv_ant", kind: "anthropic" }, "claude-haiku-5-5", false)).id);
  for (const call of [...plain.streamed, ...plain.asides]) expect(call.thinking).toBeUndefined();
  // Unasked, the thinking comes back sealed: a reasoning part with no text, kept for replay.
  expect(plain.streamed[1].messages[1].content[0]).toEqual({ type: "thinking", thinking: "", signature: "sig-sealed-1" });
  await h!.close();

  const older = anthropicTurns("");
  await ask((await setUp(older.fetch, { id: "prv_ant", kind: "anthropic" }, "claude-haiku-4-5", true)).id);
  for (const call of [...older.streamed, ...older.asides]) expect(call.thinking).toBeUndefined();
});

// --- OpenAI --------------------------------------------------------------------------

function openaiTurns(summary: string) {
  const usage = { input_tokens: 7, output_tokens: 3, total_tokens: 10 };
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "computer_exec", arguments: JSON.stringify({ command: "uname -s" }) };
  const text = { type: "message", id: "item_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "It is Linux.", annotations: [] }] };
  const summaryParts = summary ? [{ type: "summary_text", text: summary }] : [];
  return turns([
    eventStream([
      { type: "response.created", response: { id: "resp_1", created_at: 1, model: "m" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", encrypted_content: "sealed-reasoning" } },
      ...(summary ? [
        { type: "response.reasoning_summary_part.added", item_id: "rs_1", output_index: 0, summary_index: 0 },
        { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: summary },
        { type: "response.reasoning_summary_part.done", item_id: "rs_1", output_index: 0, summary_index: 0 },
      ] : []),
      { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", encrypted_content: "sealed-reasoning", summary: summaryParts } },
      { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 1, delta: call.arguments },
      { type: "response.output_item.done", output_index: 1, item: { ...call, status: "completed" } },
      { type: "response.completed", response: { id: "resp_1", created_at: 1, model: "m", status: "completed", usage } },
    ]),
    eventStream([
      { type: "response.created", response: { id: "resp_2", created_at: 1, model: "m" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "item_2" } },
      { type: "response.output_text.delta", item_id: "item_2", output_index: 0, delta: "It is Linux." },
      { type: "response.output_item.done", output_index: 0, item: text },
      { type: "response.completed", response: { id: "resp_2", created_at: 1, model: "m", status: "completed", usage } },
    ]),
  ], () => Response.json({ id: "resp_t", created_at: 1, model: "m", status: "completed", output: [{ ...text, content: [{ type: "output_text", text: "Kernel", annotations: [] }] }], usage }));
}

it("OpenAI: a reasoning profile asks for a reasoning summary on every call and hands it back with the sealed reasoning", async () => {
  const http = openaiTurns("Checking the kernel name.");
  const bot = await setUp(http.fetch, { id: "prv_oai", kind: "openai" }, "gpt-6.2-astra", true);
  const { id, reasoning } = await ask(bot.id);

  const [first, second] = http.streamed;
  expect(http.asides.length).toBeGreaterThan(0);
  for (const call of [first, second, ...http.asides]) expect(call.reasoning).toEqual({ summary: "auto" });
  expect(reasoning).toBe("Checking the kernel name.");
  const stored = (await h!.messages(id)).at(-1)!;
  expect(stored.parts.filter((p) => p.type === "reasoning")).toEqual([expect.objectContaining({ text: "Checking the kernel name.", state: "done" })]);

  // Still stateless, still one cache, and the reasoning item returns as it came.
  expect(second.input).toContainEqual(expect.objectContaining({ type: "reasoning", encrypted_content: "sealed-reasoning", summary: [{ type: "summary_text", text: "Checking the kernel name." }] }));
  expect(second.input.map((item: { type?: string }) => item.type)).not.toContain("item_reference");
  expect(first.store).toBe(false);
  expect(first.prompt_cache_key).toMatch(/^[0-9a-f]{32}$/);
  expect(second.prompt_cache_key).toBe(first.prompt_cache_key);
});

it("OpenAI: asks for no summary when the profile is not marked as reasoning", async () => {
  const http = openaiTurns("");
  await ask((await setUp(http.fetch, { id: "prv_oai", kind: "openai" }, "gpt-6.2-astra", false)).id);
  for (const call of [...http.streamed, ...http.asides]) expect(call.reasoning).toBeUndefined();
});

// --- OpenRouter & reasoning effort ---------------------------------------------------

const openrouterStream = (chunks: object[]) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });

function openrouterTurns(reasoningText: string) {
  const base = { id: "or_1", object: "chat.completion.chunk", created: 1, model: "anthropic/claude-sonnet-5.6" };
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 };
  const details = [{ type: "reasoning.text", text: reasoningText, signature: "sig-or-1", format: "anthropic-claude-v1" }];
  return turns([
    openrouterStream([
      ...(reasoningText ? [{ ...base, choices: [{ index: 0, delta: { role: "assistant", reasoning_details: details }, finish_reason: null }] }] : []),
      {
        ...base,
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "call_or_1", type: "function", function: { name: "computer_exec", arguments: JSON.stringify({ command: "uname -s" }) } }] },
          finish_reason: "tool_calls",
        }],
        usage,
      },
    ]),
    openrouterStream([
      { ...base, id: "or_2", choices: [{ index: 0, delta: { role: "assistant", content: "It is Linux." }, finish_reason: null }] },
      { ...base, id: "or_2", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
    ]),
  ], () => Response.json({
    id: "or_t", object: "chat.completion", created: 1, model: "anthropic/claude-sonnet-5.6",
    choices: [{ index: 0, message: { role: "assistant", content: "Kernel" }, finish_reason: "stop" }],
    usage,
  }));
}

it("OpenRouter: replays reasoning_details between tool calls and sends cache_control for anthropic/ slugs", async () => {
  const http = openrouterTurns("Checking kernel via OpenRouter.");
  const bot = await setUp(http.fetch, { id: "prv_or", kind: "openrouter" }, "anthropic/claude-sonnet-5.6", true);
  const { reasoning } = await ask(bot.id);

  expect(reasoning).toBe("Checking kernel via OpenRouter.");
  const [first, second] = http.streamed;
  expect(first.cache_control).toEqual({ type: "ephemeral" });
  expect(second.cache_control).toEqual({ type: "ephemeral" });
  // Absent effort: sends no reasoning field.
  for (const call of [first, second, ...http.asides]) expect(call.reasoning).toBeUndefined();
  const assistant = second.messages.find((m: { role: string }) => m.role === "assistant");
  expect(assistant.reasoning_details).toEqual([
    expect.objectContaining({ type: "reasoning.text", text: "Checking kernel via OpenRouter.", signature: "sig-or-1", format: "anthropic-claude-v1" }),
  ]);
});

it("sends profile effort consistently on OpenAI, adaptive Anthropic, and OpenRouter only when supports.reasoning is on", async () => {
  const oai = openaiTurns("High effort.");
  await ask((await setUp(oai.fetch, { id: "prv_oai", kind: "openai" }, "gpt-6.2-astra", true, "high")).id);
  for (const call of [...oai.streamed, ...oai.asides]) expect(call.reasoning).toEqual({ summary: "auto", effort: "high" });
  await h!.close();

  const oaiOff = openaiTurns("");
  await ask((await setUp(oaiOff.fetch, { id: "prv_oai", kind: "openai" }, "gpt-6.2-astra", false, "high")).id);
  for (const call of [...oaiOff.streamed, ...oaiOff.asides]) expect(call.reasoning).toBeUndefined();
  await h!.close();

  const ant = anthropicTurns("Low effort.");
  await ask((await setUp(ant.fetch, { id: "prv_ant", kind: "anthropic" }, "claude-haiku-5-5", true, "low")).id);
  for (const call of [...ant.streamed, ...ant.asides]) {
    expect(call.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(call.output_config).toEqual({ effort: "low" });
  }
  await h!.close();

  // Older Anthropic model without adaptive thinking sends neither thinking nor effort.
  const antOld = anthropicTurns("");
  await ask((await setUp(antOld.fetch, { id: "prv_ant", kind: "anthropic" }, "claude-haiku-4-5", true, "low")).id);
  for (const call of [...antOld.streamed, ...antOld.asides]) {
    expect(call.thinking).toBeUndefined();
    expect(call.output_config).toBeUndefined();
  }
  await h!.close();

  const or = openrouterTurns("Medium effort.");
  await ask((await setUp(or.fetch, { id: "prv_or", kind: "openrouter" }, "anthropic/claude-sonnet-5.6", true, "medium")).id);
  for (const call of [...or.streamed, ...or.asides]) expect(call.reasoning).toEqual({ effort: "medium" });
  await h!.close();

  const orOff = openrouterTurns("");
  await ask((await setUp(orOff.fetch, { id: "prv_or", kind: "openrouter" }, "anthropic/claude-sonnet-5.6", false, "medium")).id);
  for (const call of [...orOff.streamed, ...orOff.asides]) expect(call.reasoning).toBeUndefined();
});
