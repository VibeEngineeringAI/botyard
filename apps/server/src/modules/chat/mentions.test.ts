/**
 * @mentions in a direct chat. A bot the person picked with @ (sent as
 * `mentions`) is asked by Botyard before the chat's bot answers, and its reply
 * is a Botyard note in the chat (handoff.ts). A typed @Name that was not picked
 * is left to the bot's judgment through its prompt. In a group chat the server
 * routes mentions to members itself (group.ts).
 */
import { afterEach, describe, expect, it } from "vitest";
import { Bot, keys, type Conversation, type Message, type ModelRef } from "@botyard/core";
import { mentionedBots } from "./group.ts";
import { owedHandoffs } from "./handoff.ts";
import { systemPrompt } from "./prompt.ts";
import type { LanguageModelV4 } from "./router.ts";
import { messagesSinceAnswer, putMessage } from "./store.ts";
import { gated, readChunks, scripted, startHarness, streamedText, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function direct(harness: Harness, botId: string): Promise<string> {
  return (await harness.call("POST", "conversations", { kind: "direct", botIds: [botId] }, 201)).id;
}

const SCRIPTED = { routing: { primary: { provider: "prv_demo", model: "scripted" }, fallbacks: [] } };
const byModel = (models: Record<string, LanguageModelV4>) => (_p: unknown, ref: ModelRef) => models[ref.model];
const toolCalls = (chunks: any[]) => chunks.filter((c) => c.type === "tool-input-available").map((c) => c.toolName);
const dms = async (harness: Harness) => (await harness.call("GET", "conversations?kind=bot-dm")).items as Conversation[];
const text = (m: Message) => m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(" ");
const result = (m: Message) => (m.parts.find((p) => p.type === "data-botyard-handoff-result") as { data: Record<string, unknown> } | undefined)?.data;

describe("a bot picked with @ in a direct chat", () => {
  it("is asked by Botyard before the chat's bot answers, and its reply is a note the bot reads", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas", { role: "Research" });
    const juno = await h.addBot("Juno", { role: "Ops" });
    const id = await direct(h, atlas.id);
    const chunks = await readChunks(await h.send(id, "@Juno is staging on the new build?", { mentions: [juno.id] }));
    // Atlas did not have to call a tool for it: the hand-off was already made.
    expect(toolCalls(chunks)).toEqual([]);
    expect(streamedText(chunks)).toContain('Juno replied: "Juno here.');

    const [asked, note, answer] = await h.messages(id);
    expect(asked!.parts).toContainEqual({ type: "data-botyard-handoff", data: { botIds: [juno.id], useComputer: true } });
    expect(note).toMatchObject({ role: "system", author: { type: "system" } });
    expect(text(note!)).toMatch(/^The person picked Juno for their message above, so Botyard passed it on\. Juno replied:\n\nJuno here\./);
    const [dm] = await dms(h);
    expect(result(note!)).toEqual({ for: asked!.id, botId: juno.id, state: "done", ok: true, conversationId: dm!.id });
    expect(answer).toMatchObject({ role: "assistant", author: { type: "bot", botId: atlas.id } });

    // Juno got the person's words, said to be theirs, in its chat with Atlas.
    expect(dm).toMatchObject({ kind: "bot-dm", botIds: [atlas.id, juno.id], sourceConversationId: id });
    const [request] = await h.messages(dm!.id);
    expect(text(request!)).toBe("The person I am chatting with picked you to answer this (Botyard passed it on):\n\n@Juno is staging on the new build?");
    expect(h.events).toContainEqual({ type: "bot.working", conversationId: id, botId: juno.id, active: true });
    expect(h.events).toContainEqual({ type: "bot.working", conversationId: id, botId: juno.id, active: false });
    // The person's chat list still has one chat with Atlas.
    expect((await h.call("GET", "conversations")).items.map((c: { id: string }) => c.id)).toEqual([id]);
  });

  it("asks each picked bot once, in order, whatever the names look like", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    const ops = await h.addBot("Ops", { id: "bot_ops" });
    const lead = await h.addBot("Ops Lead", { id: "bot_ops_lead" });
    const hn = await h.addBot("Hacker News Bot", { id: "bot_hn" });
    const id = await direct(h, atlas.id);
    await readChunks(await h.send(id, "@Ops Lead and @Hacker News Bot, what is trending in ops? `pwd`", { mentions: [lead.id, hn.id] }));
    const notes = (await h.messages(id)).filter((m) => m.role === "system");
    expect(notes.map((n) => result(n)!.botId)).toEqual([lead.id, hn.id]);
    expect((await dms(h)).some((c) => c.botIds.includes(ops.id))).toBe(false);

    // A later message without picks asks nobody again.
    await readChunks(await h.send(id, "thanks"));
    expect((await h.messages(id)).filter((m) => m.role === "system")).toHaveLength(2);
  });

  it("is refused before anything is stored when the chat's bot may not message it, it is gone, or it is the bot itself", async () => {
    h = await startHarness();
    const wren = await h.addBot("Wren");
    const atlas = await h.addBot("Atlas", { canMessage: [wren.id] });
    const juno = await h.addBot("Juno");
    const id = await direct(h, atlas.id);
    const refused = async (mentions: string[]) => {
      const res = await h!.send(id, "@someone hi", { mentions });
      expect(res.status).toBe(400);
      return ((await res.json()) as { error: { message: string } }).error.message;
    };
    expect(await refused([juno.id])).toBe("Atlas is not allowed to message Juno. Change who it may message in its details.");
    expect(await refused(["bot_gone"])).toBe("A bot you mentioned no longer exists. Remove the mention and send again.");
    expect(await refused([atlas.id])).toBe("Atlas is the bot in this chat already.");
    expect(await h.messages(id)).toEqual([]);
  });

  it("says so in the note when the picked bot cannot answer, and the chat's bot still answers", async () => {
    h = await startHarness({ resolveModel: byModel({ broken: scripted([{ fail: "provider down" }]) }) });
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno", { routing: { primary: { provider: "prv_demo", model: "broken" }, fallbacks: [] } });
    const id = await direct(h, atlas.id);
    await readChunks(await h.send(id, "@Juno status?", { mentions: [juno.id] }));
    const [, note, answer] = await h.messages(id);
    expect(result(note!)).toMatchObject({ botId: juno.id, ok: false });
    expect(text(note!)).toMatch(/^Juno could not answer the person's message: /);
    expect(text(note!)).not.toContain("provider down");
    expect(answer).toMatchObject({ role: "assistant", author: { type: "bot", botId: atlas.id } });
  });

  it("sent while the bot is answering, waits for that answer, then is passed on before the next one", async () => {
    const play = gated((prompt) => {
      const last = (prompt as { role: string; content: any[] }[]).at(-1)!;
      if (last.role === "tool") return { text: "Plan drawn." };
      if (JSON.stringify(last.content).includes("[Botyard]")) return { text: "Juno says yes." };
      return { tool: "show_html", input: { title: "Plan", html: "<p>plan</p>" } };
    });
    h = await startHarness({ resolveModel: byModel({ scripted: play.model as LanguageModelV4 }), busyGraceMs: 0 });
    const atlas = await h.addBot("Atlas", SCRIPTED);
    const juno = await h.addBot("Juno");
    const id = await direct(h, atlas.id);
    const first = h.send(id, "draw the plan");
    await play.reached(0);
    const res = await h.send(id, "@Juno is staging green?", { mentions: [juno.id] });
    expect(res.status).toBe(202);
    // It does not join the running answer, even though the sender asked to steer.
    expect((await res.json()).waiting.parts).toContainEqual({ type: "data-botyard-waiting", data: { mode: "queue", addressed: [] } });
    play.openAll();
    await readChunks(await first);
    await h.idle();
    const shape = (await h.messages(id)).map((m) => `${m.role}:${m.role === "system" ? result(m)!.botId : text(m)}`);
    expect(shape).toEqual(["user:draw the plan", "assistant:Plan drawn.", "user:@Juno is staging green?", `system:${juno.id}`, "assistant:Juno says yes."]);
  });
});

describe("a hand-off that does not run to the end", () => {
  const JUNO_SLOW = { routing: { primary: { provider: "prv_demo", model: "slow" }, fallbacks: [] } };

  it("when the person presses Stop, notes the bot that was being asked and the ones never asked", async () => {
    const slow = gated([{ text: "too late" }]);
    h = await startHarness({ resolveModel: byModel({ slow: slow.model as LanguageModelV4 }) });
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno", JUNO_SLOW);
    const wren = await h.addBot("Wren");
    const id = await direct(h, atlas.id);
    const sent = h.send(id, "@Juno @Wren status?", { mentions: [juno.id, wren.id] });
    await slow.reached(0);
    expect(await h.call("POST", `conversations/${id}/stop`)).toEqual({ stopped: true });
    slow.openAll();
    await readChunks(await sent);
    await h.idle();
    const notes = (await h.messages(id)).filter((m) => m.role === "system");
    expect(notes.map((n) => [result(n)!.botId, result(n)!.state, result(n)!.ok])).toEqual([
      [juno.id, "done", false],
      [wren.id, "done", false],
    ]);
    expect(text(notes[0]!)).toBe("Juno was asked, but the person stopped Atlas before it answered.");
    expect(text(notes[1]!)).toBe("Wren was not asked: the person stopped Atlas first.");
    expect((await dms(h)).some((c) => c.botIds.includes(wren.id))).toBe(false);

    // Nothing is owed any more: the next message asks nobody.
    await readChunks(await h.send(id, "ok"));
    expect((await h.messages(id)).filter((m) => m.role === "system")).toHaveLength(2);
  });

  it("after a server stopped mid hand-off, settles the note without asking the bot again", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno");
    const id = await direct(h, atlas.id);
    // What a server leaves behind when it stops after asking Juno and before noting the reply.
    const at = Date.now();
    const asked = { id: "msg_0001", conversationId: id, author: { type: "user" }, role: "user", parts: [{ type: "text", text: "@Juno status?" }, { type: "data-botyard-handoff", data: { botIds: [juno.id] } }], meta: {}, createdAt: at } as Message;
    const left = { id: "msg_0002", conversationId: id, author: { type: "system" }, role: "system", parts: [{ type: "text", text: "Asking Juno…" }, { type: "data-botyard-handoff-result", data: { for: asked.id, botId: juno.id, state: "asking", ok: false } }], meta: {}, createdAt: at } as Message;
    await putMessage(h.ctx, asked);
    await putMessage(h.ctx, left);

    await readChunks(await h.send(id, "and now?"));
    const notes = (await h.messages(id)).filter((m) => m.role === "system");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.id).toBe(left.id);
    expect(result(notes[0]!)).toMatchObject({ state: "done", ok: false });
    expect(text(notes[0]!)).toBe("Juno was asked, but Botyard stopped before it could pass on the reply. Any answer is in the bots' conversation.");
    expect(await dms(h)).toHaveLength(0);
  });

  it("checks who the bot may message for each pick, not only when the message was sent", async () => {
    const slow = gated([{ text: "Juno: fine." }]);
    h = await startHarness({ resolveModel: byModel({ slow: slow.model as LanguageModelV4 }) });
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno", JUNO_SLOW);
    const wren = await h.addBot("Wren");
    const id = await direct(h, atlas.id);
    const sent = h.send(id, "@Juno @Wren status?", { mentions: [juno.id, wren.id] });
    await slow.reached(0);
    // While Juno answers, Atlas loses the right to message Wren.
    await h.addBot("Atlas", { id: atlas.id, canMessage: [juno.id] });
    slow.openAll();
    await readChunks(await sent);
    const notes = (await h.messages(id)).filter((m) => m.role === "system");
    expect(notes.map((n) => [result(n)!.botId, result(n)!.ok])).toEqual([
      [juno.id, true],
      [wren.id, false],
    ]);
    expect(text(notes[1]!)).toBe("Wren was not asked. Atlas is not allowed to message Wren.");
  });
});

describe("stopping and revoking before a message reaches a bot", () => {
  it("settles a pick that waited when the person pressed Stop, so a later message does not pass it on", async () => {
    const play = gated((prompt) => ((prompt as { role: string }[]).at(-1)!.role === "tool" ? { text: "Plan drawn." } : { tool: "show_html", input: { title: "Plan", html: "<p>plan</p>" } }));
    h = await startHarness({ resolveModel: byModel({ scripted: play.model as LanguageModelV4 }), busyGraceMs: 0 });
    const atlas = await h.addBot("Atlas", SCRIPTED);
    const juno = await h.addBot("Juno");
    const id = await direct(h, atlas.id);
    const first = h.send(id, "draw the plan");
    await play.reached(0);
    expect((await h.send(id, "@Juno is staging green?", { mentions: [juno.id] })).status).toBe(202);
    expect(await h.call("POST", `conversations/${id}/stop`)).toEqual({ stopped: true });
    play.openAll();
    await readChunks(await first);
    await h.idle();
    const notes = () => h!.messages(id).then((all) => all.filter((m) => m.role === "system"));
    expect((await notes()).map(text)).toEqual(["Juno was not asked: the person stopped Atlas first."]);
    await readChunks(await h.send(id, "never mind"));
    await h.idle();
    expect(await notes()).toHaveLength(1);
    expect(await dms(h)).toHaveLength(0);
  });

  it("checks the connection again when the bot calls message_bot, not only when its turn started", async () => {
    let atlasModel: LanguageModelV4 | undefined;
    h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "scripted" ? atlasModel : undefined) });
    const atlas = await h.addBot("Atlas", { ...SCRIPTED, createdBy: "u_ada", connectedBots: ["bot_juno"] });
    const juno = await h.addBot("Juno", { createdBy: "u_mo", connectedBots: [atlas.id] });
    atlasModel = scripted((prompt) => ((prompt as { role: string }[]).at(-1)!.role === "tool" ? { text: "ok" } : { tool: "message_bot", input: { bot: "Juno", message: "hi" } }), {
      // Juno's creator disconnects while Atlas is thinking, after its turn offered it message_bot.
      before: async (call) => {
        if (call === 0) await h!.ctx.docs.put(keys.workspace, keys.bot(juno.id), { ...juno, connectedBots: [] });
      },
    }) as LanguageModelV4;
    const chunks = await readChunks(await h.send(await direct(h, atlas.id), "ask Juno"));
    expect(chunks.find((c) => c.type === "tool-output-error")?.errorText).toBe("Juno has a different creator, who has not agreed to it talking with Atlas (or has stopped it).");
    expect(await dms(h)).toHaveLength(0);
  });

  it("finds a pick however many messages waited since the last answer", async () => {
    h = await startHarness();
    const id = await direct(h, (await h.addBot("Atlas")).id);
    const at = Date.now();
    const msg = (n: number, extra: Partial<Message>) => ({ id: `msg_${String(n).padStart(4, "0")}`, conversationId: id, author: { type: "user" }, role: "user", parts: [{ type: "text", text: `m${n}` }], meta: {}, createdAt: at, ...extra }) as Message;
    await putMessage(h.ctx, msg(0, { role: "assistant", author: { type: "bot", botId: "bot_atlas" } }));
    await putMessage(h.ctx, msg(1, { parts: [{ type: "text", text: "@Juno?" }, { type: "data-botyard-handoff", data: { botIds: ["bot_juno"] } }] as Message["parts"] }));
    for (let n = 2; n < 260; n++) await putMessage(h.ctx, msg(n, {}));
    expect(owedHandoffs(await messagesSinceAnswer(h.ctx, id))).toEqual([{ messageId: "msg_0001", botId: "bot_juno", text: "@Juno?" }]);
  });
});

describe("a typed @Name that was not picked", () => {
  it("asks nobody by itself: the demo model does not message a bot it only sees quoted", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    await h.addBot("Juno");
    const chunks = await readChunks(await h.send(await direct(h, atlas.id), 'Proofread this: "Thanks @Juno, shipping now."'));
    expect(toolCalls(chunks)).toEqual([]);
    expect(await dms(h)).toHaveLength(0);
  });
});

describe("asking a bot by name in the demo model", () => {
  it("picks the longest name, so asking Ops Lead does not reach Ops, and still takes an id", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    await h.addBot("Ops", { id: "bot_ops" });
    await h.addBot("Ops Lead", { id: "bot_ops_lead" });
    const id = await direct(h, atlas.id);
    const input = (chunks: any[]) => chunks.find((c) => c.type === "tool-input-available")?.input;
    expect(input(await readChunks(await h.send(id, "ask @Ops Lead whether the pager is quiet")))).toEqual({ bot: "Ops Lead", message: "the pager is quiet" });
    expect(input(await readChunks(await h.send(id, "ask bot_ops about the rota")))).toEqual({ bot: "Ops", message: "the rota" });
  });
});

describe("@mentions in a group chat", () => {
  it("take the longest name at a spot, so @Ops Lead does not also summon Ops", () => {
    const bot = (id: string, name: string) => Bot.parse({ id, name, color: "#3867C8", glyph: "circle", createdAt: 1, updatedAt: 1, computer: {} });
    const ops = bot("o", "Ops");
    const lead = bot("l", "Ops Lead");
    expect(mentionedBots("@Ops Lead, what is on?", [ops, lead])).toEqual([lead]);
    expect(mentionedBots("@ops lead then @Ops", [ops, lead])).toEqual([lead, ops]);
  });


  it("hand the turn from one bot to another only where it may message that bot", async () => {
    const atlasSays = scripted([{ text: "@Juno over to you." }]);
    h = await startHarness({ resolveModel: byModel({ scripted: atlasSays as LanguageModelV4, juno: scripted([{ text: "Juno here." }]) as LanguageModelV4 }) });
    const atlas = await h.addBot("Atlas", { ...SCRIPTED, createdBy: "u_ada" });
    const juno = await h.addBot("Juno", { routing: { primary: { provider: "prv_demo", model: "juno" }, fallbacks: [] }, createdBy: "u_mo" });
    const group = (await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id] }, 201)).id;
    const said = async () => {
      await readChunks(await h!.send(group, "@Atlas go", { mentions: [atlas.id] }));
      await h!.idle();
      return (await h!.messages(group)).slice(-2).map((m) => (m.role === "assistant" ? `${m.author.type === "bot" ? m.author.botId : ""}: ${text(m)}` : text(m)));
    };
    // Different creators who have not connected them: Juno does not take over.
    expect(await said()).toEqual([`${atlas.id}: @Juno over to you.`, "Juno did not take over from Atlas. Juno has a different creator. Atlas can talk with it only while both creators have connected the two bots in their details."]);
    await h.ctx.docs.put(keys.workspace, keys.bot(atlas.id), { ...atlas, connectedBots: [juno.id] });
    await h.ctx.docs.put(keys.workspace, keys.bot(juno.id), { ...juno, connectedBots: [atlas.id] });
    expect(await said()).toEqual([`${atlas.id}: @Juno over to you.`, `${juno.id}: Juno here.`]);
  });

  it("are routed by the server, not passed on", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno");
    const group = (await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id] }, 201)).id;
    const chunks = await readChunks(await h.send(group, "@Juno status please", { mentions: [juno.id] }));
    expect(toolCalls(chunks)).toEqual([]);
    expect(await dms(h)).toHaveLength(0);
    expect((await h.messages(group)).some((m) => m.role === "system")).toBe(false);
  });
});

describe("what a turn still owes", () => {
  let n = 0;
  const msg = (role: Message["role"], parts: Message["parts"] = []): Message =>
    ({ id: `m${++n}`, conversationId: "c", author: role === "user" ? { type: "user" } : { type: "system" }, role, parts, meta: {}, createdAt: 1 }) as Message;
  const picks = (...botIds: string[]) => [{ type: "text", text: "hi" }, { type: "data-botyard-handoff", data: { botIds } }] as Message["parts"];
  const noteFor = (m: Message, botId: string) => msg("system", [{ type: "data-botyard-handoff-result", data: { for: m.id, botId, ok: true } }] as Message["parts"]);

  it("every pick since the bot last answered, without a note yet, including from messages taken together", () => {
    const earlier = msg("user", picks("a"));
    const one = msg("user", picks("b"));
    const two = msg("user", picks("c", "b"));
    expect(owedHandoffs([earlier, msg("assistant"), one, msg("user"), two]).map((o) => [o.messageId, o.botId])).toEqual([
      [one.id, "b"],
      [two.id, "c"],
      [two.id, "b"],
    ]);
  });

  it("nothing for a pick already noted, so a turn that fails after asking does not ask twice", () => {
    const asked = msg("user", picks("a", "b"));
    // The server stopped after the first note: the second pick is still owed, the first is not.
    expect(owedHandoffs([asked, noteFor(asked, "a")]).map((o) => o.botId)).toEqual(["b"]);
    expect(owedHandoffs([asked, noteFor(asked, "a"), noteFor(asked, "b")])).toEqual([]);
    expect(owedHandoffs([asked, msg("assistant")])).toEqual([]);
  });
});

describe("the direct-chat prompt", () => {
  const atlas = Bot.parse({ id: "bot_a", name: "Atlas", color: "#3867C8", glyph: "circle", createdAt: 1, updatedAt: 1, computer: {} });
  const juno = Bot.parse({ ...atlas, id: "bot_j", name: "Juno" });
  const prompt = (kind: Conversation["kind"], toolNames: string[]) =>
    systemPrompt({
      bot: atlas,
      conversation: { id: "c", kind, title: "", botIds: kind === "group" ? [atlas.id, juno.id] : [atlas.id], maxBotTurns: 3, memberIds: [], createdAt: 1, updatedAt: 1 },
      members: kind === "group" ? [atlas, juno] : [atlas],
      messageable: [juno],
      skills: [],
      approvalTools: [],
      notes: [],
      unattended: false,
      toolNames,
      computer: null,
    });

  it("explains @mentions only where the bot can bring another bot in", () => {
    const rule = "An @Name from the user asks you to bring that bot in. If a [Botyard] note";
    expect(prompt("direct", ["message_bot"])).toContain(rule);
    expect(prompt("direct", [])).not.toContain(rule);
    expect(prompt("group", ["message_bot"])).not.toContain(rule);
    expect(prompt("bot-dm", ["message_bot"])).not.toContain(rule);
  });
});
