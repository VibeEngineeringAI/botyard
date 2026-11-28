/**
 * First-run setup on the built-in demo model, through the whole server: a fresh
 * workspace (only the seeded demo provider), a bot created over HTTP, its kickoff,
 * the manager's answer, and a restart on the same stores.
 */
import { afterEach, describe, expect, it } from "vitest";
import { keys, MemoryDocumentStore, MemoryObjectStore, type Bot, type Message, type Viewer } from "@botyard/core";
import { createTestApp, MODULES, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { DemoModel } from "./demo.ts";
import { createChatModule, type ChatModule } from "./index.ts";
import { setupNotice } from "./setup.ts";
import { readChunks, streamedText, T0 } from "./test-helpers.ts";

interface Server extends BotyardApp {
  chat: ChatModule;
  call(method: string, path: string, viewer: Viewer, body?: unknown, status?: number): Promise<any>;
  send(conversationId: string, text: string, viewer: Viewer): Promise<any[]>;
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

const viewer = (userId: string, role: Viewer["role"] = "member"): Viewer => ({ userId, role, name: userId, email: `${userId}@example.test`, via: "session" });
const ada = viewer("ada");
const bob = viewer("bob");

/** Messages sent so far, so every message id is new, also across a restart on the same stores. */
let sent = 0;

/** Every module, as `pnpm dev` runs them, on stores that a second call can share (a restart). */
async function boot(stores?: Pick<BotyardApp["ctx"], "docs" | "objects">): Promise<Server> {
  const chat = createChatModule({ demoDelayMs: 0 });
  const docs = stores?.docs ?? new MemoryDocumentStore({ now: () => T0 });
  const objects = stores?.objects ?? new MemoryObjectStore({ now: () => T0 });
  const app = await createTestApp({ modules: MODULES.map((m) => (m.name === "chat" ? chat : m)), now: () => T0, docs, objects, config: { env: {} } });
  // The test closes stores itself once, after the last server on them.
  const close = app.close;
  const call: Server["call"] = async (method, path, as, body, status = 200) => {
    const res = await app.app.request(`/api/${path}`, {
      method,
      headers: { [TEST_VIEWER_HEADER]: JSON.stringify(as), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = await res.text();
    expect(res.status, raw).toBe(status);
    return raw ? JSON.parse(raw) : undefined;
  };
  const server: Server = {
    ...app,
    chat,
    close: async () => {
      await chat.idle();
      await close();
    },
    call,
    async send(conversationId, text, as) {
      const res = await app.app.request("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", [TEST_VIEWER_HEADER]: JSON.stringify(as) },
        // A fresh id per message, as the web client sends: the server takes one id once.
        body: JSON.stringify({ id: conversationId, message: { id: `client-msg-${++sent}`, role: "user", parts: [{ type: "text", text }] } }),
      });
      const chunks = await readChunks(res);
      await chat.idle();
      return chunks;
    },
  };
  servers.push(server);
  for (const person of [ada, bob]) {
    await app.ctx.docs.put(keys.workspace, keys.user(person.userId), { id: person.userId, email: person.email, name: person.userId, role: person.role, disabled: false, createdAt: T0, updatedAt: T0 });
  }
  return server;
}

const bytes = async (server: Server, id: string): Promise<Bot> => (await server.ctx.docs.get<Bot>(keys.workspace, keys.bot(id)))!.data;
const toolParts = (message: Message) => message.parts.filter((p) => String(p.type).startsWith("tool-")) as { type: string; input?: any; output?: any; state?: string }[];
const textOf = (message: Message) => message.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("");

/** A member creates a bot without instructions and opens its first chat, as the web client's quick start does. */
async function quickStart(server: Server, name = "Scout", role = "") {
  const providers = (await server.call("GET", "providers", viewer("root", "admin"))).items as { id: string; kind: string }[];
  expect(providers.map((p) => p.kind)).toEqual(["mock"]);
  const bot = (await server.call("POST", "bots", ada, { name, ...(role ? { role } : {}) }, 201)) as Bot;
  expect(bot.setup).toMatchObject({ state: "pending", revision: 0 });
  const conversation = (await server.call("POST", "conversations", ada, { kind: "direct", botIds: [bot.id] }, 201)).id as string;
  expect(await server.call("POST", `conversations/${conversation}/kickoff`, ada)).toEqual({ started: true });
  await server.chat.idle();
  return { bot, conversation };
}

describe("setup on the demo model", () => {
  it("asks what the bot is for instead of echoing the creation notice, saves the answer, and keeps it after a restart", async () => {
    const server = await boot();
    const { bot, conversation } = await quickStart(server);

    let messages = (await server.call("GET", `conversations/${conversation}/messages?limit=200`, ada)).items as Message[];
    expect(messages.map((m) => m.role)).toEqual(["system", "assistant"]);
    expect(textOf(messages[0]!)).toBe(setupNotice("Scout"));
    const asked = messages[1]!;
    expect(textOf(asked)).not.toContain("was just created");
    expect(toolParts(asked)).toEqual([expect.objectContaining({ type: "tool-offer_choices", state: "output-available" })]);
    const question = toolParts(asked)[0]!.input;
    expect(question.question).toBe("What should Scout do for you?");
    expect(question.options.length).toBeGreaterThanOrEqual(2);
    expect((await bytes(server, bot.id)).setup).toMatchObject({ state: "pending", revision: 0 });

    // The manager picks an answer (or types one): setup finishes on it.
    const answer = "Summarise new support tickets every morning";
    const chunks = await server.send(conversation, answer, ada);
    expect(chunks.find((c) => c.type === "tool-input-available")).toMatchObject({ toolName: "finish_setup", input: { purpose: answer, brief: answer } });
    expect(chunks.find((c) => c.type === "tool-output-available").output).toMatchObject({ saved: true, purpose: answer });
    expect(streamedText(chunks)).toBe(`I'm set up now. ${answer} That applies from your next message. This workspace is in demo mode, so my replies are canned.`);

    // The demo model cannot write instructions, so the writer's fallback (the answer itself) is stored.
    const saved = await bytes(server, bot.id);
    expect(saved.setup).toMatchObject({ state: "ready", revision: 1, source: "setup", purpose: answer });
    expect(saved.instructions).toBe(`${answer}\n\nWhat your manager told you when they set you up:\n${answer}`);

    // A restart on the same stores (a reload of the page reads the same): still set up, not asked again.
    const again = await boot(server.ctx);
    expect((await again.call("GET", `bots/${bot.id}`, ada)).setup).toMatchObject({ state: "ready", revision: 1, purpose: answer });
    expect(await again.call("POST", `conversations/${conversation}/kickoff`, ada)).toEqual({ started: false });
    messages = (await again.call("GET", `conversations/${conversation}/messages?limit=200`, ada)).items as Message[];
    expect(messages.map((m) => m.role)).toEqual(["system", "assistant", "user", "assistant"]);

    // The next turn is an ordinary demo reply: no setup tools, nothing changes.
    const next = await again.send(conversation, "What is on today?", ada);
    expect(next.some((c) => c.type === "tool-input-available")).toBe(false);
    expect(streamedText(next)).toContain('Scout here. You said: "What is on today?"');
    expect((await bytes(again, bot.id)).setup).toMatchObject({ state: "ready", revision: 1, purpose: answer });
  });

  it("puts its best guess from the role first", async () => {
    const server = await boot();
    const { conversation } = await quickStart(server, "Wren", "Release notes");
    const asked = ((await server.call("GET", `conversations/${conversation}/messages?limit=200`, ada)).items as Message[])[1]!;
    const question = toolParts(asked)[0]!.input;
    expect(question.question).toBe("My best guess from my name is: draft and edit writing. What should Wren do for you?");
    expect(question.options[0]).toEqual({ label: "Draft and edit writing" });
    expect(new Set(question.options.map((o: { label: string }) => o.label)).size).toBe(question.options.length);
  });

  it("asks again after an answer with nothing to go on, and finishes on the next real one", async () => {
    const server = await boot();
    const { bot, conversation } = await quickStart(server);
    for (const reply of ["ok", "  ?! ", "👍"]) {
      const chunks = await server.send(conversation, reply, ada);
      expect(chunks.find((c) => c.type === "tool-input-available")).toMatchObject({ toolName: "offer_choices" });
      expect((await bytes(server, bot.id)).setup).toMatchObject({ state: "pending", revision: 0 });
    }
    const chunks = await server.send(conversation, "Track my reading list", ada);
    expect(chunks.find((c) => c.type === "tool-input-available")).toMatchObject({ toolName: "finish_setup" });
    expect((await bytes(server, bot.id)).setup).toMatchObject({ state: "ready", revision: 1, purpose: "Track my reading list" });
  });

  it("does not let someone who may not manage the bot set it up", async () => {
    const server = await boot();
    const { bot } = await quickStart(server);
    const bobs = (await server.call("POST", "conversations", bob, { kind: "direct", botIds: [bot.id] }, 201)).id as string;
    expect(await server.call("POST", `conversations/${bobs}/kickoff`, bob)).toEqual({ started: false });
    const chunks = await server.send(bobs, "Summarise the news for me", bob);
    expect(chunks.some((c) => c.type === "tool-input-available")).toBe(false);
    expect(streamedText(chunks)).toContain('Scout here. You said: "Summarise the news for me"');
    expect((await bytes(server, bot.id)).setup).toMatchObject({ state: "pending", revision: 0, purpose: "" });
  });

  it("leaves bots that are already set up on the ordinary demo reply", async () => {
    const server = await boot();
    // Only an admin may give a bot instructions up front.
    const root = viewer("root", "admin");
    const bot = (await server.call("POST", "bots", root, { name: "Juno", role: "Ops", instructions: "Keep the launch on schedule." }, 201)) as Bot;
    expect(bot.setup).toMatchObject({ state: "ready" });
    const conversation = (await server.call("POST", "conversations", root, { kind: "direct", botIds: [bot.id] }, 201)).id as string;
    expect(await server.call("POST", `conversations/${conversation}/kickoff`, root)).toEqual({ started: false });
    const chunks = await server.send(conversation, "Track my reading list", root);
    expect(chunks.some((c) => c.type === "tool-input-available")).toBe(false);
    expect(streamedText(chunks)).toMatch(/^Juno here\. You said: "Track my reading list"\. .+ This workspace is in demo mode, so this is a canned reply\./);
    expect((await bytes(server, bot.id)).instructions).toBe("Keep the launch on schedule.");
  });
});

describe("the demo model in setup", () => {
  const model = new DemoModel({ botName: "Scout", role: "", bots: [], skills: [] }, { delayMs: 0 });
  const userTurn = (text: string) => [{ role: "user" as const, content: [{ type: "text" as const, text }] }];
  const tools = (...names: string[]) => names.map((name) => ({ type: "function" as const, name, inputSchema: {} }));

  it("asks in words when it cannot offer choices", () => {
    const plan = model.plan({ prompt: userTurn(`[Thu 2026-11-26 02:40 UTC] [Botyard] ${setupNotice("Scout")}`), tools: tools("finish_setup") } as never);
    expect(plan).toMatchObject({ kind: "text" });
    expect((plan as { text: string }).text).toMatch(/^Hi, I'm new here\. What should Scout do for you\? For example: /);
  });

  it("never treats the creation notice as the answer", () => {
    const plan = model.plan({ prompt: userTurn(`[Botyard] ${setupNotice("Scout")}`), tools: tools("finish_setup", "offer_choices") } as never);
    expect(plan).toMatchObject({ kind: "tool", toolName: "offer_choices" });
  });

  it("keeps a leading \"Word: \" in a person's answer", () => {
    const plan = model.plan({ prompt: userTurn("[Thu 2026-11-26 02:40 UTC]\nGitHub: triage new issues"), tools: tools("finish_setup", "offer_choices") } as never);
    expect(plan).toMatchObject({ kind: "tool", toolName: "finish_setup", input: { purpose: "GitHub: triage new issues" } });
    const short = model.plan({ prompt: userTurn("[Thu 2026-11-26 02:40 UTC]\nResearch: AI"), tools: tools("finish_setup", "offer_choices") } as never);
    expect(short).toMatchObject({ kind: "tool", toolName: "finish_setup", input: { purpose: "Research: AI" } });
  });

  it("does not take another Botyard note, such as a failed hand-off, as the answer", () => {
    const plan = model.plan({ prompt: userTurn("[Thu 2026-11-26 02:40 UTC] [Botyard] Juno could not answer: it is busy."), tools: tools("finish_setup", "offer_choices") } as never);
    expect(plan).toMatchObject({ kind: "tool", toolName: "offer_choices" });
  });

  it("asks on its creation notice even when its name looks like a cue", () => {
    const asker = new DemoModel({ botName: "Ask Juno", role: "", bots: [{ id: "bot_juno", name: "Juno" }], skills: [] }, { delayMs: 0 });
    const plan = asker.plan({ prompt: userTurn(`[Thu 2026-11-26 02:40 UTC] [Botyard] ${setupNotice("Ask Juno")}`), tools: tools("finish_setup", "offer_choices", "message_bot") } as never);
    expect(plan).toMatchObject({ kind: "tool", toolName: "offer_choices" });
  });

  it("treats a message steered in after finish_setup as an ordinary one", () => {
    const prompt = [
      ...userTurn("[Thu 2026-11-26 02:40 UTC]\nSummarise tickets"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "finish_setup", input: { purpose: "Summarise tickets", brief: "Summarise tickets" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "finish_setup", output: { type: "json", value: { saved: true, purpose: "Summarise tickets" } } }] },
      ...userTurn("[Thu 2026-11-26 02:41 UTC]\nWhat is on today?"),
    ];
    const plan = model.plan({ prompt, tools: tools("finish_setup", "offer_choices") } as never);
    expect(plan).toMatchObject({ kind: "text" });
    expect((plan as { text: string }).text).toContain('Scout here. You said: "What is on today?"');
  });

  it("tries finish_setup again after a call that was denied or failed", () => {
    for (const output of [{ type: "execution-denied" }, { type: "error-text", value: "The bot no longer exists." }]) {
      const prompt = [
        ...userTurn("[Thu 2026-11-26 02:40 UTC]\nSummarise tickets"),
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "finish_setup", input: { purpose: "Summarise tickets", brief: "Summarise tickets" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "finish_setup", output }] },
        { role: "assistant", content: [{ type: "text", text: "The call failed." }] },
        ...userTurn("[Thu 2026-11-26 02:41 UTC]\nSummarise tickets daily"),
      ];
      expect(model.plan({ prompt, tools: tools("finish_setup", "offer_choices") } as never)).toMatchObject({ kind: "tool", toolName: "finish_setup", input: { purpose: "Summarise tickets daily" } });
    }
  });

  it("keeps the old reply when finish_setup is not offered", () => {
    const plan = model.plan({ prompt: userTurn(`[Botyard] ${setupNotice("Scout")}`), tools: tools("offer_choices") } as never);
    expect(plan).toMatchObject({ kind: "text" });
    expect((plan as { text: string }).text).toContain("canned reply");
  });
});
