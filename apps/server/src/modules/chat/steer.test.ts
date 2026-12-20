/** Messages sent while a bot is answering (PROTOCOL.md §15). */
import { afterEach, describe, expect, it } from "vitest";
import { ComputerSpec, type Bot, type Message, type ModelRef, type Viewer } from "@botyard/core";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { splitAtSteering } from "./engine.ts";
import { timeStamp } from "./prompt.ts";
import type { LanguageModelV4 } from "./router.ts";
import { fakeCoordinator, gated, readChunks, scripted, startHarness, T0, type Harness, type Step } from "./test-helpers.ts";
import type { ChatOptions } from "./engine.ts";
import { sentKey } from "./store.ts";

let h: Harness | undefined;
let second: Harness | undefined;
afterEach(async () => {
  await second?.close();
  await h?.close();
  h = second = undefined;
});

const PAGE = { tool: "show_html", input: { title: "Weather", html: "<p>Paris</p>" } };
const ROUTING = { primary: { provider: "prv_demo", model: "scripted" }, fallbacks: [] };

/** A harness whose bots on `ROUTING` are played by `model` (through the built-in provider, so the demo model stays allowed). No waiting for a turn that is about to end: tests say exactly when one is. */
async function start(model: LanguageModelV4, options: ChatOptions = {}): Promise<Harness> {
  return startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "scripted" ? model : undefined), busyGraceMs: 0, ...options });
}

async function direct(harness: Harness, bot: Bot, viewer?: Viewer): Promise<string> {
  return (await harness.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, viewer)).id;
}

/** POST /api/chat with its own client id. */
function post(harness: Harness, conversationId: string, text: string, clientId: string, extra: Record<string, unknown> = {}, init: { viewer?: Viewer; signal?: AbortSignal } = {}): Promise<Response> {
  return Promise.resolve(
    harness.app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", ...(init.viewer ? { [TEST_VIEWER_HEADER]: JSON.stringify(init.viewer) } : {}) },
      body: JSON.stringify({ id: conversationId, message: { id: clientId, role: "user", parts: [{ type: "text", text }] }, ...extra }),
      ...(init.signal ? { signal: init.signal } : {}),
    }),
  );
}

/** Sends a message that must be left for the running turn; returns its waiting form. */
async function steer(harness: Harness, conversationId: string, text: string, clientId = `client-${text}`, extra: Record<string, unknown> = {}, viewer?: Viewer): Promise<Message> {
  const res = await post(harness, conversationId, text, clientId, extra, viewer ? { viewer } : {});
  expect(res.status, await res.clone().text()).toBe(202);
  return (await res.json()).waiting;
}

const listed = async (harness: Harness, id: string, viewer?: Viewer) => harness.call("GET", `conversations/${id}/messages?latest=1&limit=50`, undefined, 200, viewer);
const texts = (message: Message) => message.parts.filter((p) => p.type === "text").map((p) => p.text).join(" ");
const shape = (messages: Message[]) => messages.map((m) => `${m.role}:${texts(m)}`);
const userTurn = (at: number, text: string) => ({ role: "user", content: [{ type: "text", text: `[${timeStamp(at)}]` }, { type: "text", text }] });
const promptOf = (model: { doStreamCalls: { prompt: unknown[] }[] }, call: number) => model.doStreamCalls[call]!.prompt as { role: string; content: any }[];

describe("steering a direct chat", () => {
  it("hands a message sent during a tool step to the next step, in the same turn, and stores it where the model saw it", async () => {
    const play = gated([PAGE, { text: "Texas it is." }, { text: "You are welcome." }]);
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);

    const res = await h.send(id, "weather in Paris?");
    await play.reached(0);
    h.clock.time = T0 + 60_000;
    const waiting = await steer(h, id, "I meant Paris, Texas", "client-2");
    expect(waiting).toMatchObject({
      role: "user",
      author: { type: "user" },
      createdAt: T0 + 60_000,
      parts: [{ type: "text", text: "I meant Paris, Texas" }, { type: "data-botyard-client-id", data: "client-2" }, { type: "data-botyard-waiting", data: { mode: "steer", addressed: [] } }],
    });
    // Accepted and visible at once, but not part of the conversation until a bot has it.
    expect(h.events).toContainEqual({ type: "message.created", conversationId: id, messageId: waiting.id });
    const during = await listed(h, id);
    expect(shape(during.items)).toEqual(["user:weather in Paris?"]);
    expect(during.waiting).toEqual([waiting]);

    h.clock.time = T0 + 70_000;
    play.open(0);
    await play.reached(1);
    // The next model call ends with the message, after the tool result, stamped with the time it was sent.
    const next = promptOf(play.model, 1);
    expect(next.slice(-3).map((m) => m.role)).toEqual(["assistant", "tool", "user"]);
    expect(next.at(-1)).toEqual(userTurn(T0 + 60_000, "I meant Paris, Texas"));
    play.open(1);

    const chunks = await readChunks(res);
    expect(chunks.filter((c) => c.type === "start")).toHaveLength(1);
    // The reader gets the message as written, in place, under the id the 202 gave.
    const types = chunks.map((c) => c.type);
    expect(chunks.find((c) => c.type === "steering-message")).toEqual({ type: "steering-message", id: waiting.id, parts: [{ type: "text", text: "I meant Paris, Texas" }] });
    expect(types.indexOf("steering-message")).toBeGreaterThan(types.indexOf("tool-output-available"));
    expect(types.indexOf("steering-message")).toBeLessThan(types.indexOf("text-delta"));
    await h.idle();

    const after = await listed(h, id);
    expect(after.waiting).toBeUndefined();
    const stored: Message[] = after.items;
    expect(shape(stored)).toEqual(["user:weather in Paris?", "assistant:", "user:I meant Paris, Texas", "assistant:Texas it is."]);
    expect(stored.map((m) => m.id)).toEqual([...stored.map((m) => m.id)].sort());
    const [, before, steered, answer] = stored;
    expect(before!.id).toBe(chunks.find((c) => c.type === "start").messageId);
    expect(before!.parts.map((p) => p.type)).toEqual(["step-start", "tool-show_html"]);
    expect(steered).toMatchObject({ author: { type: "user" }, userId: "service", createdAt: T0 + 60_000 });
    expect(steered!.parts).toEqual([{ type: "text", text: "I meant Paris, Texas" }, { type: "data-botyard-client-id", data: "client-2" }]);
    expect(answer).toMatchObject({ author: { type: "bot", botId: bot.id }, createdAt: T0 + 70_000 });
    expect(answer!.parts).toContainEqual({ type: "data-botyard-stream-row", data: `${before!.id}:1` });
    // Stored once, as a message: no copy inside the bot's own.
    expect(JSON.stringify(stored).match(/I meant Paris, Texas/g)).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain("steering-message");
    // Each stretch carries what its own model calls used.
    expect([before!.meta.inputTokens, answer!.meta.inputTokens]).toEqual([5, 5]);

    // The next turn sends what the steered call got, then what was said since: nothing earlier changes.
    play.openAll();
    await readChunks(await h.send(id, "thanks"));
    const replay = promptOf(play.model, 2);
    expect(replay.slice(0, next.length)).toEqual(next);
    expect(replay.slice(next.length).map((m) => m.role)).toEqual(["assistant", "user"]);
  });

  it("keeps the turn going when the message arrives while the bot gives its last answer", async () => {
    const play = gated([{ text: "It is sunny in Paris." }, { text: "And 31 degrees in Paris, Texas." }]);
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "weather in Paris?");
    await play.reached(0);
    await steer(h, id, "and in Paris, Texas?");
    play.openAll();
    const chunks = await readChunks(res);
    expect(chunks.filter((c) => c.type === "text-delta").map((c) => c.delta)).toEqual(["It is sunny in Paris.", "And 31 degrees in Paris, Texas."]);
    await h.idle();
    expect(shape(await h.messages(id))).toEqual(["user:weather in Paris?", "assistant:It is sunny in Paris.", "user:and in Paris, Texas?", "assistant:And 31 degrees in Paris, Texas."]);
    expect(play.model.doStreamCalls).toHaveLength(2);
  });

  it("delivers several messages in the order they were sent, each as its own message", async () => {
    const play = gated([PAGE, { text: "Done." }]);
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "draw it");
    await play.reached(0);
    await steer(h, id, "in blue");
    await steer(h, id, "and bigger");
    play.openAll();
    await readChunks(res);
    await h.idle();
    expect(promptOf(play.model, 1).slice(-2).map((m) => m.content.at(-1).text)).toEqual(["in blue", "and bigger"]);
    expect(shape(await h.messages(id))).toEqual(["user:draw it", "assistant:", "user:in blue", "user:and bigger", "assistant:Done."]);
  });

  it("starts the next turn with a message the turn ended too early for", async () => {
    // One step per turn: the turn that is running cannot take the message.
    const play = gated([PAGE, { text: "Now for Texas." }]);
    h = await start(play.model, { maxSteps: 1 });
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "weather in Paris?");
    await play.reached(0);
    const waiting = await steer(h, id, "I meant Paris, Texas");
    h.events.length = 0;
    play.openAll();
    const chunks = await readChunks(res);
    expect(chunks.some((c) => c.type === "steering-message")).toBe(false);
    await h.idle();
    const stored = await h.messages(id);
    expect(shape(stored)).toEqual(["user:weather in Paris?", "assistant:", "user:I meant Paris, Texas", "assistant:Now for Texas."]);
    expect(stored[2]!.createdAt).toBe(waiting.createdAt);
    expect(promptOf(play.model, 1).at(-1)).toEqual(userTurn(waiting.createdAt, "I meant Paris, Texas"));
    // The streamed turn ends (it said it started before the events were cleared); then the turn
    // nobody requested shows through live events, like a group follow-up.
    const working = h.events.filter((e) => e.type === "bot.working");
    expect(working).toEqual([
      { type: "bot.working", conversationId: id, botId: bot.id, active: false },
      { type: "bot.working", conversationId: id, botId: bot.id, active: true },
      { type: "bot.working", conversationId: id, botId: bot.id, active: false },
    ]);
    expect((await listed(h, id)).waiting).toBeUndefined();
    // The conversation is free again.
    expect((await post(h, id, "thanks", "client-3", { whenBusy: "refuse" })).status).toBe(200);
  });

  it("counts the step limit from the person's last message", async () => {
    const play = gated([PAGE, PAGE, PAGE, { text: "Done." }]);
    h = await start(play.model, { maxSteps: 2 });
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "draw it");
    await play.reached(0);
    play.open(0);
    await play.reached(1);
    await steer(h, id, "in blue");
    play.openAll();
    await readChunks(res);
    await h.idle();
    // Without the message the turn would have ended after two steps.
    expect(shape(await h.messages(id))).toEqual(["user:draw it", "assistant:", "user:in blue", "assistant:Done."]);
    expect(play.model.doStreamCalls).toHaveLength(4);
  });

  it("with whenBusy queue, waits for the bot's answer and then continues the same turn", async () => {
    const play = gated([PAGE, { text: "Here is the page." }, { text: "Tests added." }]);
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "draw it");
    await play.reached(0);
    const waiting = await steer(h, id, "then add tests", "client-q", { whenBusy: "queue" });
    expect(waiting.parts.at(-1)).toEqual({ type: "data-botyard-waiting", data: { mode: "queue", addressed: [] } });
    play.openAll();
    await readChunks(res);
    await h.idle();
    // Not at the step boundary after the tool call: only once the bot had answered.
    expect(promptOf(play.model, 1).at(-1)!.role).toBe("tool");
    expect(promptOf(play.model, 2).at(-1)!.content.at(-1).text).toBe("then add tests");
    expect(shape(await h.messages(id))).toEqual(["user:draw it", "assistant:Here is the page.", "user:then add tests", "assistant:Tests added."]);
  });

  it("with whenBusy refuse, answers 409 as before", async () => {
    const play = gated([{ text: "ok" }]);
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "one");
    await play.reached(0);
    const refused = await post(h, id, "two", "client-2", { whenBusy: "refuse" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: "turn_in_progress", message: expect.any(String) } });
    play.openAll();
    await readChunks(res);
    await h.idle();
    expect(shape(await h.messages(id))).toEqual(["user:one", "assistant:ok"]);
  });

  it("stores what was waiting when the bot is stopped, and does not answer it until the person writes again", async () => {
    const play = gated([PAGE, { text: "Both read." }]);
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await post(h, id, "weather in Paris?", "client-1");
    await play.reached(0);
    await steer(h, id, "I meant Paris, Texas");
    // Stop is its own request (PROTOCOL.md §2): closing the connection would leave the turn running.
    expect(await h.call("POST", `conversations/${id}/stop`)).toEqual({ stopped: true });
    await res.text().catch(() => undefined);
    await h.idle();
    const stopped = await h.messages(id);
    expect(shape(stopped)).toEqual(["user:weather in Paris?", "assistant:", "user:I meant Paris, Texas"]);
    expect(stopped[1]!.meta.incomplete).toBe(true);
    expect(play.model.doStreamCalls).toHaveLength(1);

    play.openAll();
    await readChunks(await h.send(id, "go on"));
    await h.idle();
    expect(promptOf(play.model, 1).filter((m) => m.role === "user").map((m) => m.content.at(-1).text)).toEqual(["weather in Paris?", "I meant Paris, Texas", "go on"]);
  });

  it("after a stop during a turn the server started by itself, stores what waits, answers nothing, and leaves the chat usable", async () => {
    // One step per turn: a message that waits always gets a turn of its own, started on the server.
    const play = gated([PAGE, PAGE, { text: "Third." }]);
    h = await start(play.model, { maxSteps: 1 });
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "one");
    await play.reached(0);
    await steer(h, id, "two");
    play.open(0);
    await readChunks(res);
    // The server's own turn for "two" is at its model call. A third message arrives, then Stop.
    await play.reached(1);
    await steer(h, id, "three");
    expect(await h.call("POST", `conversations/${id}/stop`)).toEqual({ stopped: true });
    await h.idle();
    const stored = await h.messages(id);
    expect(shape(stored)).toEqual(["user:one", "assistant:", "user:two", "assistant:", "user:three"]);
    expect(stored[3]!.meta.incomplete).toBe(true);
    expect(play.model.doStreamCalls).toHaveLength(2);
    expect((await listed(h, id)).waiting).toBeUndefined();
    expect(await h.call("GET", `conversations/${id}/turn`)).toEqual({ active: false });

    // The stop request named the turn it stopped: the next one runs.
    play.openAll();
    await readChunks(await h.send(id, "four"));
    await h.idle();
    expect(shape(await h.messages(id)).slice(-2)).toEqual(["user:four", "assistant:Third."]);
  });

  it("with detached, never answers with a stream: an idle chat takes the message and answers it on the server", async () => {
    const play = gated([{ text: "ok" }]);
    play.openAll();
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const waiting = await steer(h, id, "hello", "client-1", { detached: true });
    await h.idle();
    const stored = await h.messages(id);
    expect(shape(stored)).toEqual(["user:hello", "assistant:ok"]);
    expect(stored[0]!.parts).toContainEqual({ type: "data-botyard-client-id", data: "client-1" });
    expect(stored[0]!.createdAt).toBe(waiting.createdAt);
    expect(h.events).toContainEqual({ type: "bot.working", conversationId: id, botId: bot.id, active: true });
    expect((await post(h, id, "again", "client-2", { whenBusy: "refuse" })).status).toBe(200);
  });

  it("answers a waiting message whose server went away before the next one", async () => {
    const play = gated([{ text: "ok" }]);
    play.openAll();
    h = await start(play.model, { lockTtlMs: 1_000 });
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    // A turn holds the conversation, takes a message, and its process dies: the lock runs out, the message stays.
    const lost = await h.chat.engine!.lock(id, "chat");
    await steer(h, id, "first");
    h.clock.time += 5_000;
    await lost!.release();
    expect((await listed(h, id)).waiting).toHaveLength(1);
    await readChunks(await h.send(id, "second"));
    await h.idle();
    expect(shape(await h.messages(id))).toEqual(["user:first", "user:second", "assistant:ok"]);
  });

  it("gives a member nothing about models in the stream, the 202 or the waiting list", async () => {
    const play = gated([PAGE, { text: "Texas it is." }]);
    h = await start(play.model);
    const member = await h.addUser("mia");
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot, member);
    const res = await post(h, id, "weather in Paris?", "client-1", {}, { viewer: member });
    await play.reached(0);
    const accepted = await post(h, id, "I meant Paris, Texas", "client-2", {}, { viewer: member });
    const body = await accepted.text();
    const during = JSON.stringify(await listed(h, id, member));
    play.openAll();
    const stream = await res.text();
    await h.idle();
    const after = JSON.stringify(await listed(h, id, member));
    for (const seen of [body, during, stream, after]) {
      expect(seen).not.toMatch(/prv_demo|scripted|"provider"|"model"|inputTokens|routingId|providerMetadata|"email"|"role":"member"/);
    }
    expect(stream).toContain("steering-message");
  });
});

describe("steering and the turns that cannot take a message", () => {
  it("keeps a message waiting while a tool call waits for approval, then gives it to the turn that continues", async () => {
    const play = gated((prompt) => (prompt.at(-1) as { role: string }).role === "user" && JSON.stringify(prompt).includes("rm -rf build") && !JSON.stringify(prompt).includes("tool-result")
      ? { tool: "computer_exec", input: { command: "rm -rf build" } }
      : { text: "Left the cache alone." });
    h = await start(play.model);
    h.ctx.services.coordinator = fakeCoordinator();
    const bot = await h.addBot("Atlas", { routing: ROUTING, computer: ComputerSpec.parse({ enabled: true }), requireApprovalFor: ["computer_exec"] });
    const id = await direct(h, bot);
    const res = await h.send(id, "clean up with rm -rf build");
    await play.reached(0);
    const waiting = await steer(h, id, "but keep the cache");
    play.openAll();
    const request = (await readChunks(res)).find((c) => c.type === "tool-approval-request");
    await h.idle();

    // The turn ended to ask. The message is neither lost nor answered: it waits with the approval.
    const pending = await listed(h, id);
    expect(shape(pending.items)).toEqual(["user:clean up with rm -rf build", "assistant:"]);
    expect(pending.waiting).toEqual([waiting]);
    expect(play.model.doStreamCalls).toHaveLength(1);

    await h.call("POST", `conversations/${id}/approvals`, { toolCallId: request.toolCallId, approvalId: request.approvalId, approved: true });
    await h.idle();
    // The continuing turn sees the tool's result, then the message.
    const continued = promptOf(play.model, 1);
    expect(continued.slice(-2).map((m) => m.role)).toEqual(["tool", "user"]);
    expect(continued.at(-1)!.content.at(-1).text).toBe("but keep the cache");
    const stored = await h.messages(id);
    expect(shape(stored)).toEqual(["user:clean up with rm -rf build", "assistant:", "user:but keep the cache", "assistant:Left the cache alone."]);
    expect(stored[1]!.parts.find((p) => p.type === "tool-computer_exec")).toMatchObject({ state: "output-available" });
    expect((await listed(h, id)).waiting).toBeUndefined();
  });

  it("starts the next turn with a message sent while the bot was about to offer choices", async () => {
    const choices = { tool: "offer_choices", input: { question: "Which Paris?", options: [{ label: "France" }, { label: "Texas" }] } };
    const play = gated([choices, { text: "Texas: 31 degrees." }]);
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "weather in Paris?");
    await play.reached(0);
    await steer(h, id, "the one in Texas");
    play.openAll();
    const chunks = await readChunks(res);
    // Offering choices still ends the turn; the message is the answer.
    expect(chunks.some((c) => c.type === "steering-message")).toBe(false);
    await h.idle();
    expect(shape(await h.messages(id))).toEqual(["user:weather in Paris?", "assistant:", "user:the one in Texas", "assistant:Texas: 31 degrees."]);
    expect(promptOf(play.model, 1).slice(-2).map((m) => m.role)).toEqual(["tool", "user"]);
  });

  it("refuses nobody in a bot-to-bot chat: a second message waits for the first to be answered", async () => {
    const twice = { tools: [{ tool: "message_bot", input: { bot: "Juno", message: "first" } }, { tool: "message_bot", input: { bot: "Juno", message: "second" } }] };
    const atlasModel = scripted((prompt) => ((prompt.at(-1) as { role: string }).role === "tool" ? { text: "Both answered." } : twice));
    h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "scripted" ? atlasModel : undefined), demoDelayMs: 2 });
    const atlas = await h.addBot("Atlas", { routing: ROUTING });
    await h.addBot("Juno");
    const id = await direct(h, atlas);
    const chunks = await readChunks(await h.send(id, "ask Juno twice"));
    const outputs = chunks.filter((c) => c.type === "tool-output-available");
    expect(outputs).toHaveLength(2);
    expect(chunks.some((c) => c.type === "tool-output-error")).toBe(false);
    await h.idle();
    const dm = (await h.call("GET", "conversations?kind=bot-dm")).items[0];
    // Two exchanges, one after the other; neither bot message joined the other's turn.
    expect((await h.messages(dm.id)).map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    // People still cannot post into it, or into a run.
    expect((await h.send(dm.id, "hi")).status).toBe(400);
  });

  it("leaves an unattended run alone: its conversation takes no messages", async () => {
    const play = gated([{ text: "report" }]);
    h = await start(play.model);
    const bot = await h.addBot("Pike", { routing: ROUTING });
    const running = h.ctx.services.runner!.run({ botId: bot.id, prompt: "daily report", trigger: { type: "routine", ref: "rt_1" } });
    await play.reached(0);
    const run = (await h.call("GET", "conversations?kind=run")).items[0];
    const res = await post(h, run.id, "also weekly", "client-1");
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("read_only");
    play.openAll();
    await running;
    expect((await listed(h, run.id)).waiting).toBeUndefined();
  });
});

describe("steering in a group chat", () => {
  async function team(steps: Step[]) {
    const play = gated(steps);
    h = await start(play.model);
    // Atlas is scripted; its light work (who should answer) and Juno run on the demo model.
    const atlas = await h.addBot("Atlas", { role: "Research", routing: { ...ROUTING, cheap: { provider: "prv_demo", model: "demo" } } });
    const juno = await h.addBot("Juno", { role: "Ops" });
    const id = (await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id] }, 201)).id;
    return { play, atlas, juno, id };
  }

  it("makes a message wait until the bots have answered the one before, then handles it like any new message", async () => {
    const { play, atlas, juno, id } = await team([PAGE, { text: "Atlas is done." }]);
    const res = await h!.send(id, "@Atlas look into it");
    await play.reached(0);
    const waiting = await steer(h!, id, "Juno what does ops say?");
    expect(waiting.parts.at(-1)).toEqual({ type: "data-botyard-waiting", data: { mode: "steer", addressed: [] } });
    play.openAll();
    const chunks = await readChunks(res);
    expect(chunks.some((c) => c.type === "steering-message")).toBe(false);
    await h!.idle();
    // Atlas never saw it mid-turn; afterwards the router picked who answers it.
    expect(JSON.stringify(promptOf(play.model, 1))).not.toContain("what does ops say");
    const stored = await h!.messages(id);
    expect(stored.map((m) => (m.author.type === "bot" ? m.author.botId : m.author.type))).toEqual(["user", atlas.id, "user", juno.id]);
    expect(texts(stored[2]!)).toBe("Juno what does ops say?");
  });

  it("steers the bot that is answering when the message names it and no other", async () => {
    const { play, atlas, id } = await team([PAGE, { text: "EU numbers it is." }]);
    const res = await h!.send(id, "@Atlas look into it");
    await play.reached(0);
    const waiting = await steer(h!, id, "@Atlas use the EU numbers");
    expect(waiting.parts.at(-1)).toEqual({ type: "data-botyard-waiting", data: { mode: "steer", addressed: [atlas.id] } });
    play.openAll();
    const chunks = await readChunks(res);
    expect(chunks.find((c) => c.type === "steering-message")).toMatchObject({ id: waiting.id });
    await h!.idle();
    expect(promptOf(play.model, 1).at(-1)!.content.at(-1).text).toBe("@Atlas use the EU numbers");
    expect(shape(await h!.messages(id))).toEqual(["user:@Atlas look into it", "assistant:", "user:@Atlas use the EU numbers", "assistant:EU numbers it is."]);
  });

  it("gives a message that names a bot still due to answer to that bot when its turn starts", async () => {
    const { play, atlas, juno, id } = await team([{ text: "Atlas is done." }]);
    const res = await h!.send(id, "status?", { mentions: [atlas.id, juno.id] });
    await play.reached(0);
    await steer(h!, id, "keep it short", "client-2", { mentions: [juno.id] });
    play.openAll();
    await readChunks(res);
    await h!.idle();
    const stored = await h!.messages(id);
    // One answer from Juno, written after it read the message: no extra round.
    expect(stored.map((m) => (m.author.type === "bot" ? m.author.botId : m.author.type))).toEqual(["user", atlas.id, "user", juno.id]);
    expect(texts(stored[3]!)).toContain("keep it short");
  });
});

describe("steering across server processes", () => {
  it("delivers a message accepted by another process that shares the store", async () => {
    const play = gated([PAGE, { text: "Texas it is." }]);
    h = await start(play.model);
    // The second process has no model of its own and never runs the turn.
    second = await startHarness({ busyGraceMs: 0 }, {}, h);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "weather in Paris?");
    await play.reached(0);
    const waiting = await steer(second, id, "I meant Paris, Texas");
    expect((await listed(second, id)).waiting).toEqual([waiting]);
    play.openAll();
    const chunks = await readChunks(res);
    expect(chunks.find((c) => c.type === "steering-message")).toMatchObject({ id: waiting.id });
    await h.idle();
    expect(promptOf(play.model, 1).at(-1)).toEqual(userTurn(waiting.createdAt, "I meant Paris, Texas"));
    expect(shape(await second.messages(id))).toEqual(["user:weather in Paris?", "assistant:", "user:I meant Paris, Texas", "assistant:Texas it is."]);
  });

  it("never strands a message that arrives as the turn releases the conversation", async () => {
    // Twenty rounds of a message racing the end of a turn: each is answered exactly once, whichever side wins.
    const answers = scripted((prompt) => ({ text: `answer ${(prompt as { role: string }[]).filter((m) => m.role === "user").length}` }));
    h = await start(answers);
    second = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "scripted" ? answers : undefined), busyGraceMs: 0 }, {}, h);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    for (let round = 0; round < 20; round++) {
      const first = await post(h, id, `a${round}`, `a${round}`);
      const racing = post(second, id, `b${round}`, `b${round}`);
      await first.text();
      const other = await racing;
      expect([200, 202]).toContain(other.status);
      await other.text();
      await h.idle();
      await second.idle();
      const stored = await h.messages(id);
      expect(stored.filter((m) => m.role === "user").map(texts).slice(-2)).toEqual([`a${round}`, `b${round}`]);
      expect(stored.at(-1)!.role).toBe("assistant");
      expect((await listed(h, id)).waiting).toBeUndefined();
    }
  });
});

describe("splitAtSteering", () => {
  it("cuts a turn's parts at the person's messages and drops empty stretches", () => {
    const a = { type: "text", text: "a" };
    const b = { type: "text", text: "b" };
    expect(splitAtSteering([a, { type: "steering-message", id: "w1" }, { type: "steering-message", id: "w2" }, b])).toEqual([{ parts: [a] }, { steer: "w1" }, { steer: "w2" }, { parts: [b] }]);
    expect(splitAtSteering([{ type: "steering-message", id: "w1" }, b])).toEqual([{ steer: "w1" }, { parts: [b] }]);
    expect(splitAtSteering([a])).toEqual([{ parts: [a] }]);
  });
});

describe("a message sent again under the same client id", () => {
  it("is stored and answered once, and the resend gets the first 202, before and after a turn takes it", async () => {
    const play = gated([{ text: "first" }, { text: "second" }]);
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "go");
    await play.reached(0);
    const waiting = await steer(h, id, "more", "client-r", { whenBusy: "queue", detached: true });
    const created = h.events.filter((e) => e.type === "message.created").length;
    // The response was lost and the client sends the message again, here and through another server process.
    expect(await steer(h, id, "more", "client-r", { whenBusy: "queue", detached: true })).toEqual(waiting);
    second = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "scripted" ? play.model : undefined), busyGraceMs: 0 }, {}, h);
    expect(await steer(second, id, "more", "client-r", { whenBusy: "queue", detached: true })).toEqual(waiting);
    expect((await listed(h, id)).waiting).toEqual([waiting]);
    expect(h.events.filter((e) => e.type === "message.created").length).toBe(created);

    play.openAll();
    await readChunks(res);
    await h.idle();
    expect(shape((await listed(h, id)).items)).toEqual(["user:go", "assistant:first", "user:more", "assistant:second"]);
    // Once it is in the history the resend still succeeds, with the same id and time, and changes nothing.
    const late = await steer(h, id, "more", "client-r", { whenBusy: "queue", detached: true });
    expect(late).toMatchObject({ id: waiting.id, createdAt: waiting.createdAt, parts: waiting.parts });
    await h.idle();
    expect(shape((await listed(h, id)).items)).toEqual(["user:go", "assistant:first", "user:more", "assistant:second"]);
    expect(play.model.doStreamCalls).toHaveLength(2);
  });

  it("is taken once when the copies arrive together", async () => {
    const play = gated([{ text: "first" }, { text: "second" }]);
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await h.send(id, "go");
    await play.reached(0);
    const copies = await Promise.all([1, 2, 3].map(() => steer(h!, id, "more", "client-t", { whenBusy: "queue" })));
    expect(new Set(copies.map((c) => c.id)).size).toBe(1);
    expect((await listed(h, id)).waiting).toHaveLength(1);
    play.openAll();
    await readChunks(res);
    await h.idle();
    expect(shape((await listed(h, id)).items).filter((m) => m === "user:more")).toHaveLength(1);
  });

  it("that started a turn itself is not stored or answered again", async () => {
    const play = gated([{ text: "ok" }]);
    play.openAll();
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    await readChunks(await post(h, id, "hello", "client-s"));
    await h.idle();
    const [stored] = await h.messages(id);
    const again = await steer(h, id, "hello", "client-s");
    expect(again).toMatchObject({ id: stored!.id, createdAt: stored!.createdAt });
    await h.idle();
    expect(shape(await h.messages(id))).toEqual(["user:hello", "assistant:ok"]);
    expect(play.model.doStreamCalls).toHaveLength(1);
  });

  it("is checked per sender, and not at all for an id that cannot be part of a key", async () => {
    const play = gated([{ text: "ok" }]);
    play.openAll();
    h = await start(play.model);
    const bot = await h.addBot("Atlas", { routing: ROUTING });
    const id = await direct(h, bot);
    for (const _ of [1, 2]) {
      await readChunks(await post(h, id, "hello", "client id with spaces"));
      await h.idle();
    }
    expect(shape(await h.messages(id))).toEqual(["user:hello", "assistant:ok", "user:hello", "assistant:ok"]);
    expect(sentKey("u_ada", "c1")).not.toBe(sentKey("u_mo", "c1"));
    expect(sentKey("u_ada", "x".repeat(600))).toBeNull();
    expect(sentKey("u_ada", "")).toBeNull();
  });
});
