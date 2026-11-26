/**
 * A tool round trip (the bot runs a command, then answers) through the OpenAI
 * and Anthropic provider kinds, over mocked HTTP in each vendor's wire format.
 */
import { afterEach, expect, it } from "vitest";
import { ComputerSpec } from "@botyard/core";
import { fakeCoordinator, readChunks, startHarness, streamedText, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const eventStream = (events: object[]) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

/** Records streamed requests and answers them in order; other calls (titles and the like) get `aside`. */
function turns(replies: Response[], aside: () => Response) {
  const seen: any[] = [];
  const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (!body.stream) return aside();
    seen.push(body);
    return replies[seen.length - 1]!;
  }) as typeof fetch;
  return { fetch: fetchFn, seen };
}

async function runCommandTurn(fetchFn: typeof fetch, provider: { id: string; kind: "openai" | "anthropic" }, model: string) {
  h = await startHarness({ fetch: fetchFn });
  const computer = fakeCoordinator();
  computer.exec = async (command) => ({ stdout: "Linux\n", stderr: "", exitCode: 0, timedOut: false, command }) as never;
  h.ctx.services.coordinator = computer;
  await h.addProvider(provider, "sk-fixture");
  const bot = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true }), routing: { primary: { provider: provider.id, model }, fallbacks: [] } });
  const id = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201)).id;
  const chunks = await readChunks(await h.send(id, "which kernel are you on?"));
  await h.idle();
  expect(chunks.some((c) => c.type === "error")).toBe(false);
  expect(chunks.find((c) => c.type === "tool-output-available").output).toMatchObject({ exitCode: 0, stdout: "Linux\n" });
  expect(streamedText(chunks)).toBe("It is Linux.");
  return computer;
}

it("OpenAI: sends the call, its result and the model's reasoning back inline, since OpenAI was told to keep nothing", async () => {
  const usage = { input_tokens: 7, output_tokens: 3, total_tokens: 10 };
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "computer_exec", arguments: JSON.stringify({ command: "uname -s" }) };
  const text = { type: "message", id: "item_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "It is Linux.", annotations: [] }] };
  const http = turns([
    eventStream([
      { type: "response.created", response: { id: "resp_1", created_at: 1, model: "m" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", encrypted_content: "sealed-reasoning" } },
      { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", encrypted_content: "sealed-reasoning", summary: [] } },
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
  await runCommandTurn(http.fetch, { id: "prv_oai", kind: "openai" }, "gpt-6.2-astra");

  const [first, second] = http.seen;
  expect(first.store).toBe(false);
  // Asked for, so the reasoning can be handed back on the next call.
  expect(first.include).toContain("reasoning.encrypted_content");
  expect(first.tools.map((t: { name: string }) => t.name)).toContain("computer_exec");
  expect(second.store).toBe(false);
  const types = second.input.map((item: { type?: string; role?: string }) => item.type ?? item.role);
  // Nothing may point at an item stored at OpenAI: with `store: false` there is none.
  expect(types).not.toContain("item_reference");
  expect(second.input).toContainEqual(expect.objectContaining({ type: "reasoning", encrypted_content: "sealed-reasoning" }));
  expect(second.input).toContainEqual(expect.objectContaining({ type: "function_call", call_id: "call_1", name: "computer_exec" }));
  expect(second.input).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "call_1" }));
  expect(second.previous_response_id).toBeUndefined();
  // Both calls of the conversation go to the same prompt cache.
  expect(first.prompt_cache_key).toMatch(/^[0-9a-f]{32}$/);
  expect(second.prompt_cache_key).toBe(first.prompt_cache_key);
});

it("Anthropic: sends the tool use and its result back in the next request", async () => {
  const start = (id: string) => ({ type: "message_start", message: { id, type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, output_tokens: 1 } } });
  const end = (reason: string) => [{ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 4 } }, { type: "message_stop" }];
  const http = turns([
    eventStream([
      start("msg_1"),
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "computer_exec", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: "uname -s" }) } },
      { type: "content_block_stop", index: 0 },
      ...end("tool_use"),
    ]),
    eventStream([
      start("msg_2"),
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "It is Linux." } },
      { type: "content_block_stop", index: 0 },
      ...end("end_turn"),
    ]),
  ], () => Response.json({ id: "msg_t", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "Kernel" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 3 } }));
  await runCommandTurn(http.fetch, { id: "prv_ant", kind: "anthropic" }, "claude-haiku-5-5");

  const [first, second] = http.seen;
  expect(first.tools.map((t: { name: string }) => t.name)).toContain("computer_exec");
  // Tool choice is left to the model: Anthropic's current models reject a forced tool call.
  expect(["auto", undefined]).toContain(first.tool_choice?.type);
  expect(second.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "user"]);
  expect(second.messages[1].content).toContainEqual(expect.objectContaining({ type: "tool_use", id: "toolu_1", name: "computer_exec", input: { command: "uname -s" } }));
  expect(second.messages[2].content).toContainEqual(expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_1" }));
  // Two cache marks per call: the end of the system prompt, and the end of the prompt.
  for (const call of [first, second]) {
    expect(call.system.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(call.messages.at(-1).content.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(JSON.stringify(call).match(/"cache_control"/g)).toHaveLength(2);
  }
  // What the second call adds comes after everything the first one sent, so the first is read from the cache.
  expect(JSON.stringify(second.system).replaceAll(',"cache_control":{"type":"ephemeral"}', "")).toBe(JSON.stringify(first.system).replaceAll(',"cache_control":{"type":"ephemeral"}', ""));
  expect(JSON.stringify(second.messages[0]).replaceAll(',"cache_control":{"type":"ephemeral"}', "")).toBe(JSON.stringify(first.messages[0]).replaceAll(',"cache_control":{"type":"ephemeral"}', ""));
});
