import { afterEach, describe, expect, it } from "vitest";
import { ComputerSpec, Conversation, keys, type Message, type ModelRef, type WorkspaceEvent } from "@botyard/core";
import { Hono } from "hono";
import { createChatModule, WAITING_NOTICE } from "./index.ts";
import type { LanguageModelV4 } from "./router.ts";
import { fakeCoordinator, lastUserText, readChunks, scripted, startHarness, streamedText, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function group(harness: Harness, botIds: string[], extra: Record<string, unknown> = {}): Promise<string> {
  return (await harness.call("POST", "conversations", { kind: "group", botIds, ...extra }, 201)).id;
}

const answeredBy = (chunks: any[]) => chunks.find((c) => c.type === "start").messageMetadata.botId;
const authors = (messages: Message[]) => messages.map((m) => (m.author.type === "bot" ? m.author.botId : m.author.type));
const forConversation = (events: WorkspaceEvent[], id: string) => events.filter((e) => "conversationId" in e && e.conversationId === id);

describe("group chats", () => {
  async function team(options = {}) {
    h = await startHarness(options);
    const atlas = await h.addBot("Atlas", { role: "Research", instructions: "Investigate questions and cite sources." });
    const juno = await h.addBot("Juno", { role: "Ops", instructions: "Keep the launch on schedule and track blockers." });
    const wren = await h.addBot("Wren", { role: "Release notes", instructions: "Write release notes from verified changes." });
    return { atlas, juno, wren };
  }

  it("lets the bots in `mentions` answer, the first one in the stream and the rest after it", async () => {
    const { atlas, juno, wren } = await team();
    const id = await group(h!, [atlas.id, juno.id, wren.id]);
    const chunks = await readChunks(await h!.send(id, "thoughts?", { mentions: [wren.id, atlas.id] }));
    expect(answeredBy(chunks)).toBe(wren.id);
    await h!.idle();
    expect(authors(await h!.messages(id))).toEqual(["user", wren.id, atlas.id]);
    const events = forConversation(h!.events, id);
    const followUp = (await h!.messages(id))[2]!;
    const working = events.filter((e) => e.type === "bot.working");
    expect(working).toEqual([
      // The streamed answer announces itself too: other devices, and a client that lost its stream, show it from this.
      { type: "bot.working", conversationId: id, botId: wren.id, active: true },
      { type: "bot.working", conversationId: id, botId: wren.id, active: false },
      { type: "bot.working", conversationId: id, botId: atlas.id, active: true },
      { type: "bot.working", conversationId: id, botId: atlas.id, active: false },
    ]);
    const start = events.indexOf(working[2]!);
    const end = events.indexOf(working[3]!);
    expect(events.slice(start, end)).toContainEqual({ type: "message.created", conversationId: id, messageId: followUp.id });
  });

  it("routes by @Name in the text, by keywords with the demo model, and defaults to the first bot", async () => {
    const { atlas, juno, wren } = await team();
    const id = await group(h!, [atlas.id, juno.id, wren.id]);
    expect(answeredBy(await readChunks(await h!.send(id, "@juno what is blocking us?")))).toBe(juno.id);
    await h!.idle();
    expect(answeredBy(await readChunks(await h!.send(id, "Draft the release notes for 2.1")))).toBe(wren.id);
    await h!.idle();
    expect(answeredBy(await readChunks(await h!.send(id, "hello there")))).toBe(atlas.id);
  });

  it("uses the cheap model to pick a responder when it is a real model", async () => {
    const cheap = scripted([{ text: "x" }]);
    const cheapPrompts: unknown[] = [];
    cheap.doGenerate = async (call) => ({
      ...(cheapPrompts.push(call.prompt) && {}),
      content: [{ type: "text", text: "Juno should take this." }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
      warnings: [],
    });
    h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "cheap" ? cheap : undefined) as LanguageModelV4 | undefined });
    await h.addProvider({ id: "prv_x", kind: "openai-compatible", baseUrl: "http://unused.invalid/v1" });
    const atlas = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "demo" }, cheap: { provider: "prv_x", model: "cheap" }, fallbacks: [] } });
    const juno = await h.addBot("Juno", { routing: { primary: { provider: "prv_x", model: "cheap" }, fallbacks: [] } });
    const id = await group(h, [atlas.id, juno.id]);
    expect(answeredBy(await readChunks(await h.send(id, "who wants this?")))).toBe(juno.id);
    expect(JSON.stringify(cheapPrompts[0])).toContain("- Juno");
  });

  it("runs a bot that another bot @mentions, and shows each bot the others' messages by name", async () => {
    const { atlas, juno, wren } = await team();
    const id = await group(h!, [atlas.id, juno.id, wren.id]);
    const chunks = await readChunks(await h!.send(id, "@Atlas look into it and hand off to Juno"));
    expect(streamedText(chunks)).toContain("@Juno, over to you.");
    await h!.idle();
    const messages = await h!.messages(id);
    expect(authors(messages)).toEqual(["user", atlas.id, juno.id]);
    expect(messages[2]!.parts.find((p) => p.type === "text")).toMatchObject({ text: expect.stringContaining('Juno here. You said: "Atlas here.') });
  });

  it("shows a follow-up bot the transcript with other bots attributed", async () => {
    const juno = scripted([{ text: "on it" }]);
    h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "juno" ? juno : undefined) as LanguageModelV4 | undefined });
    const atlas = await h.addBot("Atlas");
    const j = await h.addBot("Juno", { routing: { primary: { provider: "prv_demo", model: "juno" }, fallbacks: [] } });
    const id = await group(h, [atlas.id, j.id]);
    await readChunks(await h.send(id, "@Atlas please hand off to @Juno"));
    await h.idle();
    const prompt = juno.doStreamCalls[0]!.prompt;
    expect(prompt.map((m) => m.role)).toEqual(["system", "user", "user"]);
    expect(lastUserText(prompt)).toMatch(/^Atlas: Atlas here\./);
    expect(String(prompt[0]!.content)).toContain("A group chat with the user and these bots: Atlas, Juno.");
  });

  it("stops at maxBotTurns and stores a notice that the bots are waiting", async () => {
    const { atlas, juno } = await team();
    const id = await group(h!, [atlas.id, juno.id], { maxBotTurns: 1 });
    await readChunks(await h!.send(id, "@Atlas hand off to Juno"));
    await h!.idle();
    const messages = await h!.messages(id);
    expect(authors(messages)).toEqual(["user", atlas.id, "system"]);
    expect(messages[2]).toMatchObject({ role: "system", parts: [{ type: "text", text: WAITING_NOTICE }] });

    // With room for two turns, the hand-off happens and nothing is left waiting.
    await h!.call("PATCH", `conversations/${id}`, { maxBotTurns: 2 });
    await readChunks(await h!.send(id, "@Atlas hand off to Juno"));
    await h!.idle();
    expect(authors(await h!.messages(id)).slice(3)).toEqual(["user", atlas.id, juno.id]);
  });

  it("accepts a message while follow-up turns are still running and answers it after them", async () => {
    const { atlas, juno } = await team({ demoDelayMs: 5, busyGraceMs: 0 });
    const id = await group(h!, [atlas.id, juno.id]);
    await readChunks(await h!.send(id, "@Atlas hand off to Juno"));
    const busy = await h!.send(id, "are you done?");
    expect(busy.status).toBe(202);
    expect((await busy.json()).waiting).toMatchObject({ role: "user", parts: expect.arrayContaining([{ type: "text", text: "are you done?" }]) });
    await h!.idle();
    expect(authors(await h!.messages(id))).toEqual(["user", atlas.id, juno.id, "user", atlas.id]);
    expect((await h!.send(id, "now?")).status).toBe(200);
  });
});

describe("turns", () => {
  it("runs one turn at a time per conversation: a second message joins the running turn or is refused on request", async () => {
    h = await startHarness({ demoDelayMs: 5, busyGraceMs: 0 });
    const bot = await h.addBot("Atlas");
    const id = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201)).id;
    const first = await h.send(id, "one");
    expect((await h.send(id, "two", { whenBusy: "refuse" })).status).toBe(409);
    const second = await h.send(id, "three");
    expect(second.status).toBe(202);
    await readChunks(first);
    await h.idle();
    // Never two turns at once: the second message was answered in the first one's turn, after its answer.
    expect(authors(await h.messages(id))).toEqual(["user", bot.id, "user", bot.id]);
    expect((await h.send(id, "four")).status).toBe(200);
  });

  it("rejects messages without text and replies in conversations between bots", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno");
    const id = (await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201)).id;
    const empty = await h.app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, message: { id: "m", role: "user", parts: [{ type: "text", text: "  " }] } }),
    });
    expect(empty.status).toBe(400);
    const run = await h.ctx.services.runner!.run({ botId: atlas.id, prompt: "ask Juno for status", trigger: { type: "manual" } });
    const dm = (await h.call("GET", "conversations?kind=bot-dm")).items[0];
    expect(dm.botIds).toEqual([atlas.id, juno.id]);
    expect((await h.send(dm.id, "hi")).status).toBe(400);
    expect((await h.send(run.conversationId, "hi")).status).toBe(400);
    expect((await h.send("conv_missing", "hi")).status).toBe(404);
  });
});

describe("BotRunner", () => {
  it("runs a bot unattended in a new run conversation", async () => {
    h = await startHarness();
    const bot = await h.addBot("Pike", { role: "Support triage" });
    const result = await h.ctx.services.runner!.run({ botId: bot.id, prompt: "Summarise today's tickets", trigger: { type: "routine", ref: "rt_1" }, title: "Daily triage" });
    expect(result.text).toContain("Pike here.");
    const conversation = await h.call("GET", `conversations/${result.conversationId}`);
    expect(conversation).toMatchObject({ kind: "run", title: "Daily triage", botIds: [bot.id] });
    const [prompt, answer] = await h.messages(result.conversationId);
    expect(prompt).toMatchObject({ role: "user", author: { type: "system" }, meta: { trigger: "routine:rt_1" }, parts: [{ type: "text", text: "Summarise today's tickets" }] });
    expect(answer).toMatchObject({ id: result.messageId, author: { type: "bot", botId: bot.id }, meta: { trigger: "routine:rt_1", provider: "prv_demo" } });
    expect(String(JSON.stringify(answer!.parts))).not.toContain("data-botyard-status");
    expect(answer!.meta).not.toHaveProperty("incomplete");
    expect((await h.call("GET", "conversations")).items).toEqual([]);
    expect((await h.call("GET", "conversations?kind=run")).items.map((c: Conversation) => c.id)).toEqual([result.conversationId]);
    expect(h.events).toContainEqual({ type: "bot.working", conversationId: result.conversationId, botId: bot.id, active: true });

    // Continuing the same conversation keeps its history.
    const again = await h.ctx.services.runner!.run({ botId: bot.id, conversationId: result.conversationId, prompt: "and tomorrow?", trigger: { type: "webhook", ref: "dlv_1" } });
    expect(again.conversationId).toBe(result.conversationId);
    expect(await h.messages(result.conversationId)).toHaveLength(4);
  });

  it("honours the abort signal, stores the partial answer and releases the computer", async () => {
    h = await startHarness();
    const computer = fakeCoordinator();
    computer.exec = () => new Promise(() => {});
    h.ctx.services.coordinator = computer;
    const bot = await h.addBot("Pike", { computer: ComputerSpec.parse({ enabled: true }) });
    const controller = new AbortController();
    const running = h.ctx.services.runner!.run({ botId: bot.id, prompt: "run sleep 1000", trigger: { type: "manual" }, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 30));
    expect(computer.leasesHeld).toBe(1);
    controller.abort();
    await expect(running).rejects.toThrow("Pike was stopped before it finished.");
    expect(computer.leasesHeld).toBe(0);
    const runs = (await h.call("GET", "conversations?kind=run")).items;
    const [, answer] = await h.messages(runs[0].id);
    expect(answer!.parts.at(-1)).toMatchObject({ type: "data-botyard-status", data: { incomplete: true, reason: "aborted" } });
    expect(answer!.meta.incomplete).toBe(true);
  });

  it("rejects unknown bots", async () => {
    h = await startHarness();
    await expect(h.ctx.services.runner!.run({ botId: "bot_nope", prompt: "x", trigger: { type: "manual" } })).rejects.toThrow('The bot "bot_nope" does not exist.');
  });
});

describe("conversations", () => {
  it("reuses the direct conversation with a bot, including one created before the index existed", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno");
    const first = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201);
    expect(first).toMatchObject({ kind: "direct", botIds: [atlas.id], title: "", maxBotTurns: 3 });
    expect(await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 200)).toEqual(first);

    const seeded = Conversation.parse({ id: "conv_juno", kind: "direct", title: "Juno", botIds: [juno.id], createdAt: 1, updatedAt: 1 });
    await h.ctx.docs.put(keys.workspace, keys.conversation(seeded.id), seeded);
    expect((await h.call("POST", "conversations", { kind: "direct", botIds: [juno.id] }, 200)).id).toBe("conv_juno");

    await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id, juno.id] }, 400);
    await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, atlas.id] }, 400);
    await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, "bot_missing"] }, 400);
  });

  it("lists by newest activity, filters by kind, patches and deletes with all messages", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno");
    const a = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201);
    h.clock.time += 1000;
    const g = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id], title: "Launch" }, 201);
    expect((await h.call("GET", "conversations")).items.map((c: Conversation) => c.id)).toEqual([g.id, a.id]);
    h.clock.time += 1000;
    await readChunks(await h.send(a.id, "hi"));
    await h.idle();
    expect((await h.call("GET", "conversations")).items.map((c: Conversation) => c.id)).toEqual([a.id, g.id]);
    expect((await h.call("GET", "conversations?kind=group")).items.map((c: Conversation) => c.id)).toEqual([g.id]);

    expect(await h.call("PATCH", `conversations/${g.id}`, { title: "Launch room", maxBotTurns: 5, botIds: [juno.id, atlas.id] })).toMatchObject({
      title: "Launch room",
      maxBotTurns: 5,
      botIds: [juno.id, atlas.id],
    });
    await h.call("PATCH", `conversations/${a.id}`, { botIds: [juno.id] }, 400);
    await h.call("PATCH", `conversations/${g.id}`, { botIds: [juno.id] }, 400);
    await h.call("PATCH", "conversations/conv_missing", { title: "x" }, 404);

    // More messages than one delete page.
    for (let i = 0; i < 30; i++) {
      await h.ctx.docs.put(keys.messages(a.id), keys.message(`msg_extra${String(i).padStart(3, "0")}`), { id: `msg_extra${i}` });
    }
    expect(await h.call("DELETE", `conversations/${a.id}`)).toEqual({ ok: true });
    await h.call("GET", `conversations/${a.id}`, undefined, 404);
    // Only who took part is left, for a few minutes, so they hear of the deletion (store.ts GONE_SK).
    const left = (await h.ctx.docs.query(keys.messages(a.id))).items;
    expect(left.map((doc) => doc.sk)).toEqual(["gone#conversation"]);
    expect(left[0]!.expiresAt).toBeGreaterThan(0);
    expect(Object.keys(left[0]!.data as object).sort()).toEqual(["kind", "memberIds", "ownerId"]);
    expect(h.events).toContainEqual({ type: "conversation.changed", conversationId: a.id });
    // The direct index was cleared, so a new direct conversation is made.
    const again = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201);
    expect(again.id).not.toBe(a.id);
  });

  it("refuses to delete a conversation while a bot is answering in it", async () => {
    h = await startHarness({ demoDelayMs: 5 });
    const bot = await h.addBot("Atlas");
    const id = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201)).id;
    const res = await h.send(id, "hi");
    await h.call("DELETE", `conversations/${id}`, undefined, 409);
    await readChunks(res);
    await h.idle();
    await h.call("DELETE", `conversations/${id}`);
  });

  it("pages messages oldest first, or from the newest end with latest=1", async () => {
    h = await startHarness();
    const bot = await h.addBot("Atlas");
    const id = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201)).id;
    for (const text of ["one", "two", "three"]) {
      await readChunks(await h.send(id, text));
      await h.idle();
    }
    const all = await h.messages(id);
    expect(all).toHaveLength(6);
    const ids = all.map((m) => m.id);
    const page1 = await h.call("GET", `conversations/${id}/messages?limit=4`);
    expect(page1.items.map((m: Message) => m.id)).toEqual(ids.slice(0, 4));
    const page2 = await h.call("GET", `conversations/${id}/messages?limit=4&cursor=${encodeURIComponent(page1.cursor)}`);
    expect(page2.items.map((m: Message) => m.id)).toEqual(ids.slice(4));
    expect(page2.cursor).toBeUndefined();
    const newest = await h.call("GET", `conversations/${id}/messages?limit=2&latest=1`);
    expect(newest.items.map((m: Message) => m.id)).toEqual(ids.slice(4));
    const older = await h.call("GET", `conversations/${id}/messages?limit=2&latest=1&cursor=${encodeURIComponent(newest.cursor)}`);
    expect(older.items.map((m: Message) => m.id)).toEqual(ids.slice(2, 4));
    await h.call("GET", `conversations/${id}/messages?limit=500`, undefined, 400);
  });
});

it("resumes the group queue and turn count after approval", async () => {
  h = await startHarness();
  h.ctx.services.coordinator = fakeCoordinator();
  const first = await h.addBot("First");
  const gated = await h.addBot("Gated", { computer: ComputerSpec.parse({ enabled: true }), requireApprovalFor: ["computer_exec"] });
  const last = await h.addBot("Last");
  const extra = await h.addBot("Extra");
  const ids = [gated.id, first.id, last.id, extra.id];
  const id = await group(h, ids, { maxBotTurns: 2 });
  await readChunks(await h.send(id, "run pwd", { mentions: ids }));
  await h.idle();
  const pending = (await h.messages(id))[1]!.parts.find(p => p.state === "approval-requested")!;
  expect((await h.call("GET", `conversations/${id}`)).awaitingApproval).toEqual({ botId: gated.id, since: h.clock.time });
  await h.call("POST", `conversations/${id}/approvals`, { toolCallId: pending.toolCallId, approved: true });
  await h.idle();
  expect((await h.call("GET", `conversations/${id}`)).awaitingApproval).toBeUndefined();
  expect(authors(await h.messages(id))).toEqual(["user", gated.id, first.id, "system"]);
});

it("skips a queued bot deleted before its turn", async () => {
  h = await startHarness();
  const a = await h.addBot("A");
  const b = await h.addBot("B");
  const id = await group(h, [a.id, b.id]);
  const response = await h.send(id, "hello", { mentions: [a.id, b.id] });
  await h.ctx.docs.delete(keys.workspace, keys.bot(b.id));
  await readChunks(response);
  await h.idle();
  expect(authors(await h.messages(id))).toEqual(["user", a.id]);
});

it("an expired holder cannot release a successor's turn lock", async () => {
  h = await startHarness({ lockTtlMs: 9000 });
  const engine = h.chat.engine!;
  const first = await engine.lock("shared", "chat");
  h.clock.time += 9001;
  const next = await engine.lock("shared", "chat");
  expect(next).toBeTruthy();
  await first!.release();
  const third = await engine.lock("shared", "chat");
  await next!.release();
  await third?.release();
  expect(third).toBeNull();
});

it("shutdown waits for an unattended lease to be returned", async () => {
  h = await startHarness();
  const computer = fakeCoordinator();
  let signalEntered!: () => void;
  const entered = new Promise<void>(resolve => { signalEntered = resolve; });
  let signalRelease!: () => void;
  const release = new Promise<void>(resolve => { signalRelease = resolve; });
  const acquire = computer.acquire.bind(computer);
  computer.acquire = async (...args) => {
    const handle = await acquire(...args);
    return { ...handle, release: async () => { await release; await handle.release(); } };
  };
  computer.exec = () => { signalEntered(); return new Promise(() => {}); };
  h.ctx.services.coordinator = computer;
  const bot = await h.addBot("Pike", { computer: ComputerSpec.parse({ enabled: true }) });
  const run = h.ctx.services.runner!.run({ botId: bot.id, prompt: "run pwd", trigger: { type: "manual" } }).catch(() => {});
  await entered;
  let closed = false;
  const closing = h.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  const premature = closed;
  signalRelease();
  await Promise.all([run, closing]);
  expect(premature).toBe(false);
  expect(computer.leasesHeld).toBe(0);
});

it("waits for interactive turn setup during shutdown", async () => {
  h = await startHarness();
  let started!: () => void;
  let proceed!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const loading = new Promise<void>(resolve => { proceed = resolve; });
  h.ctx.services.capabilities = { async forBot() { started(); await loading; return { skills: [], mcpServers: [] }; } };
  const bot = await h.addBot("Atlas");
  const id = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201)).id;
  const response = h.send(id, "hello");
  await entered;
  let closed = false;
  const closing = h.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  const premature = closed;
  proceed();
  await (await response).text();
  await closing;
  expect(premature).toBe(false);
});

it("follows a new handoff when continuing a pending group approval from an older server", async () => {
  const model = scripted([{ tool: "computer_exec", input: { command: "pwd" } }, { text: "@Juno please continue." }]);
  h = await startHarness({ resolveModel: (_provider, ref) => ref.model === "gated" ? model : undefined });
  h.ctx.services.coordinator = fakeCoordinator();
  const atlas = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true }), requireApprovalFor: ["computer_exec"], routing: { primary: { provider: "prv_demo", model: "gated" }, fallbacks: [] } });
  const juno = await h.addBot("Juno");
  const id = await group(h, [atlas.id, juno.id], { maxBotTurns: 2 });
  await readChunks(await h.send(id, "@Atlas please check"));
  await h.idle();
  const [, pending] = await h.messages(id);
  const parts = pending!.parts.filter(p => p.type !== "data-botyard-continuation");
  await h.ctx.docs.put(keys.messages(id), keys.message(pending!.id), { ...pending, parts });
  await h.call("POST", `conversations/${id}/approvals`, { toolCallId: parts.find(p => p.state === "approval-requested")!.toolCallId, approved: true });
  await h.idle();
  expect(authors(await h.messages(id))).toEqual(["user", atlas.id, juno.id]);
});

describe("the turn's hot path", () => {
  it("trims an overflowing history and leaves the summary to the background instead of waiting for it", async () => {
    const prompts: any[][] = [];
    const model = scripted((prompt) => {
      prompts.push(prompt);
      return { text: "ok" };
    });
    h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
    const atlas = await h.addBot("Atlas");
    const id = (await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201)).id as string;
    const huge: Message = { id: "msg_0old", conversationId: id, author: { type: "user" }, role: "user", parts: [{ type: "text", text: "OLD-AND-HUGE " + "手".repeat(70_000) }], meta: {}, createdAt: 1 };
    const calls = { compact: 0, schedule: [] as unknown[] };
    let finishSummary!: () => void;
    const summarised = new Promise<void>((resolve) => (finishSummary = resolve));
    h.ctx.services.compactor = {
      async contextFor(conversationId) {
        const stored = (await h!.ctx.docs.query<Message>(keys.messages(conversationId), { prefix: "msg#" })).items.map((d) => d.data);
        return { pinned: [], messages: [huge, ...stored] };
      },
      async compact() {
        calls.compact++;
        return null;
      },
      async schedule(conversationId, options) {
        calls.schedule.push({ conversationId, ...options });
        await summarised;
      },
    };
    const chunks = await readChunks(await h.send(id, "hi"));
    // The answer finished while the summary was still being written.
    expect(streamedText(chunks)).toBe("ok");
    expect(calls.compact).toBe(0);
    expect(calls.schedule).toEqual([expect.objectContaining({ conversationId: id, botId: atlas.id, budgetTokens: expect.any(Number) })]);
    expect(JSON.stringify(prompts[0])).not.toContain("OLD-AND-HUGE");
    expect(JSON.stringify(prompts[0])).toContain("left out to fit the context window");
    finishSummary();
    await h.idle();
    expect(calls.schedule).toHaveLength(1);
  });

  it("does not ask the complexity judge about short phrases unless the server opts in", async () => {
    h = await startHarness();
    expect(h.chat.engine!.options.judgeShortPhrases).toBe(false);
    const optedIn = await startHarness({}, { BOTYARD_COMPLEXITY_JUDGE: "1" });
    try {
      expect(optedIn.chat.engine!.options.judgeShortPhrases).toBe(true);
    } finally {
      await optedIn.close();
    }
  });

  it("only tries to title a conversation that has no title", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    const titled: string[] = [];
    h.chat.engine!.titleIfNeeded = async (conversationId) => {
      titled.push(conversationId);
    };
    const untitled = (await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201)).id as string;
    const juno = await h.addBot("Juno");
    const named = (await h.call("POST", "conversations", { kind: "direct", botIds: [juno.id], title: "Launch plan" }, 201)).id as string;
    await readChunks(await h.send(untitled, "hello"));
    await readChunks(await h.send(named, "hello"));
    await h.idle();
    expect(titled).toEqual([untitled]);
  });
});

it("stops running turns in the signal phase of shutdown, before anything drains", async () => {
  h = await startHarness();
  const hooks: { fn: () => unknown; phase: string | undefined }[] = [];
  const chat = createChatModule({ demoDelayMs: 0 });
  await chat.setup(new Hono(), { ...h.ctx, onShutdown: (fn, phase) => void hooks.push({ fn, phase }) });
  const engine = chat.engine!;
  expect(hooks.map((hook) => hook.phase)).toEqual(expect.arrayContaining(["signal", "drain"]));
  // Run in reverse registration order (what a server without phases does), the signal step still comes first.
  const ordered = [...hooks].reverse().filter((hook) => hook.phase === "signal" || hook.phase === "drain");
  expect(ordered.map((hook) => hook.phase)).toEqual(["signal", "drain"]);
  await hooks.find((hook) => hook.phase === "signal")!.fn();
  expect(engine.shutdown.signal.aborted).toBe(true);
  expect(() => engine.shutdown.signal.throwIfAborted()).toThrow("The server is shutting down.");
  for (const hook of [...hooks].reverse()) if (hook.phase !== "signal") await hook.fn();
});
