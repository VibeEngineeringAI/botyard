/**
 * A turn belongs to the conversation, not to the connection that started it:
 * a reader that goes away leaves it running, Stop is a request of its own,
 * and the stream stays alive while a tool is silent.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { DefaultChatTransport, type UIMessage, type UIMessageChunk } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerSpec, keys, type ExecResult, type Message, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { createChatModule } from "./index.ts";
import { STOP_SK } from "./store.ts";
import { fakeCoordinator, readChunks, scripted, startHarness, type FakeComputer, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await h?.close();
  h = undefined;
});

const withComputer = { computer: ComputerSpec.parse({ enabled: true }) };
const DONE: ExecResult = { stdout: "done after the wait\n", stderr: "", exitCode: 0, timedOut: false };
const status = (message: Message) => message.parts.find((part) => part.type === "data-botyard-status");
const tool = (message: Message) => message.parts.find((part) => part.type === "tool-computer_exec");

/** A computer whose command runs until the test finishes it. */
function slowComputer(harness: Harness): FakeComputer & { started: Promise<void>; finish(): void } {
  const computer = fakeCoordinator() as FakeComputer & { started: Promise<void>; finish(): void };
  let started!: () => void;
  computer.started = new Promise<void>((resolve) => (started = resolve));
  let finish!: () => void;
  const finished = new Promise<ExecResult>((resolve) => (finish = () => resolve(DONE)));
  computer.finish = finish;
  computer.exec = () => {
    started();
    return finished;
  };
  harness.ctx.services.coordinator = computer;
  return computer;
}

async function direct(harness: Harness, botId: string, viewer?: Viewer): Promise<string> {
  return (await harness.call("POST", "conversations", { kind: "direct", botIds: [botId] }, 201, viewer)).id;
}

/** Waits until the conversation's turn lock is free again. */
const settled = (harness: Harness, id: string, viewer?: Viewer) =>
  vi.waitFor(async () => expect((await harness.call("GET", `conversations/${id}/turn`, undefined, 200, viewer)).active).toBe(false), { timeout: 3000, interval: 10 });

describe("a reader that goes away", () => {
  it("leaves the turn running: the command finishes and the answer is stored complete", async () => {
    h = await startHarness();
    const computer = slowComputer(h);
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const res = await h.send(id, "`sleep 100`");
    const reader = res.body!.getReader();
    let seen = "";
    while (!seen.includes("tool-input-available")) seen += new TextDecoder().decode((await reader.read()).value);
    await computer.started;
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Still answering, with its computer, and any device can see that.
    expect(computer.leasesHeld).toBe(1);
    expect(await h.call("GET", `conversations/${id}/turn`)).toEqual({ active: true, botId: bot.id });
    expect((await h.messages(id)).map((m) => m.role)).toEqual(["user"]);
    expect((await h.send(id, "are you there?", { whenBusy: "refuse" })).status).toBe(409);

    computer.finish();
    await h.idle();
    const answer = (await h.messages(id))[1]!;
    expect(status(answer)).toBeUndefined();
    expect(answer.meta.incomplete).toBeUndefined();
    expect(tool(answer)).toMatchObject({ state: "output-available", input: { command: "sleep 100" }, output: { stdout: DONE.stdout, exitCode: 0 } });
    expect(answer.parts.some((part) => part.type === "text" && String(part.text).length > 0)).toBe(true);
    expect(computer.leasesHeld).toBe(0);
    expect(await h.call("GET", `conversations/${id}/turn`)).toEqual({ active: false });

    // The client that lost its stream hears about it through live events.
    const events = h.events.filter((event) => "conversationId" in event && event.conversationId === id);
    expect(events).toContainEqual({ type: "bot.working", conversationId: id, botId: bot.id, active: true });
    expect(events).toContainEqual({ type: "message.created", conversationId: id, messageId: answer.id });
    expect(events.at(-1)?.type === "bot.working" || events.some((event) => event.type === "bot.working" && !event.active)).toBe(true);
    expect((await h.send(id, "hello")).status).toBe(200);
  });

  it("leaves the turn running when the socket of a real HTTP connection is destroyed", async () => {
    h = await startHarness();
    const computer = slowComputer(h);
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const server = serve({ fetch: h.app.fetch, port: 0, hostname: "127.0.0.1" });
    closers.push(() => new Promise((resolve) => server.close(resolve)));
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;

    const body = JSON.stringify({ id, message: { id: "client-msg", role: "user", parts: [{ type: "text", text: "`sleep 100`" }] } });
    const closed = new Promise<void>((resolve) => {
      const request = http.request({ host: "127.0.0.1", port, path: "/api/chat", method: "POST", headers: { "content-type": "application/json" } }, (response) => {
        let seen = "";
        response.on("data", (chunk: Buffer) => {
          seen += chunk.toString();
          // The phone's browser going away: no FIN handshake, no abort message, just a dead socket.
          if (seen.includes("tool-input-available")) void computer.started.then(() => request.destroy());
        });
        response.on("error", () => undefined);
      });
      request.on("error", () => undefined);
      request.on("close", () => resolve());
      request.end(body);
    });
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await h.call("GET", `conversations/${id}/turn`)).toEqual({ active: true, botId: bot.id });

    computer.finish();
    await h.idle();
    const answer = (await h.messages(id))[1]!;
    expect(status(answer)).toBeUndefined();
    expect(answer.meta.incomplete).toBeUndefined();
    expect(tool(answer)).toMatchObject({ state: "output-available", output: { stdout: DONE.stdout } });
    expect(computer.leasesHeld).toBe(0);
  });
});

describe("stopping a turn", () => {
  it("stops it from a second connection and stores what was produced as stopped", async () => {
    h = await startHarness();
    const computer = slowComputer(h);
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const res = await h.send(id, "`sleep 100`");
    await computer.started;

    expect(await h.call("POST", `conversations/${id}/stop`)).toEqual({ stopped: true });
    // The stream of the connection that started the turn ends by itself.
    const chunks = await readChunks(res);
    expect(chunks.some((chunk) => chunk.type === "abort")).toBe(true);
    await h.idle();
    const answer = (await h.messages(id))[1]!;
    expect(status(answer)).toMatchObject({ data: { incomplete: true, reason: "aborted" } });
    expect(answer.meta.incomplete).toBe(true);
    expect(tool(answer)).toMatchObject({ input: { command: "sleep 100" } });
    expect(computer.leasesHeld).toBe(0);

    // Nothing is running any more, and the next turn is not stopped by the old request.
    expect(await h.call("POST", `conversations/${id}/stop`)).toEqual({ stopped: false });
    computer.exec = () => DONE;
    await readChunks(await h.send(id, "`echo again`"));
    await h.idle();
    const next = (await h.messages(id)).at(-1)!;
    expect(status(next)).toBeUndefined();
    expect(tool(next)).toMatchObject({ state: "output-available" });
  });

  it("cancels the command that is running, not only the model, when someone stops the turn", async () => {
    h = await startHarness();
    const computer = fakeCoordinator();
    let killed: unknown;
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const acquire = computer.acquire.bind(computer);
    computer.acquire = async (botId, options) => {
      const handle = await acquire(botId, options);
      return {
        ...handle,
        // Like the real computer: the command is killed when its signal fires, and only then returns.
        exec: (_command, execOptions = {}) => new Promise<ExecResult>((resolve) => {
          started();
          execOptions.signal?.addEventListener("abort", () => {
            killed = execOptions.signal!.reason;
            resolve({ stdout: "", stderr: "", exitCode: null, timedOut: false });
          }, { once: true });
        }),
      };
    };
    h.ctx.services.coordinator = computer;
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const res = await h.send(id, "`sleep 100`");
    await running;
    expect(await h.call("POST", `conversations/${id}/stop`)).toEqual({ stopped: true });
    await readChunks(res);
    await h.idle();
    expect(killed).toBeDefined();
    expect(status((await h.messages(id))[1]!)).toMatchObject({ data: { reason: "aborted" } });
    expect(computer.leasesHeld).toBe(0);
  });

  it("stops a turn whose reader is already gone", async () => {
    h = await startHarness();
    const computer = slowComputer(h);
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const res = await h.send(id, "`sleep 100`");
    await computer.started;
    await res.body!.cancel();
    expect(await h.call("POST", `conversations/${id}/stop`)).toEqual({ stopped: true });
    await h.idle();
    expect(status((await h.messages(id))[1]!)).toMatchObject({ data: { reason: "aborted" } });
    expect(computer.leasesHeld).toBe(0);
  });

  it("lets every person in a group chat stop it, and nobody else", async () => {
    h = await startHarness();
    const computer = slowComputer(h);
    const atlas = await h.addBot("Atlas", withComputer);
    const juno = await h.addBot("Juno");
    const owner = await h.addUser("usr_owner");
    const member = await h.addUser("usr_member");
    const outsider = await h.addUser("usr_outsider");
    const admin = await h.addUser("usr_admin", "admin");
    const id = (await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id], memberIds: [member.userId] }, 201, owner)).id;
    const res = await h.send(id, "@Atlas `sleep 100` and then @Juno", { mentions: [atlas.id, juno.id] }, owner);
    await computer.started;

    // Not being able to read the conversation means not knowing it exists: admins included.
    await h.call("POST", `conversations/${id}/stop`, undefined, 404, outsider);
    await h.call("POST", `conversations/${id}/stop`, undefined, 404, admin);
    await h.call("GET", `conversations/${id}/turn`, undefined, 404, outsider);
    expect(await h.call("GET", `conversations/${id}/turn`, undefined, 200, member)).toEqual({ active: true, botId: atlas.id });

    // The member did not send the message being answered and may stop it all the same.
    expect(await h.call("POST", `conversations/${id}/stop`, undefined, 200, member)).toEqual({ stopped: true });
    await res.text();
    await h.idle();
    const messages = await h.messages(id, owner);
    // Juno, who was due next, does not answer after a stop.
    expect(messages.map((m) => (m.author.type === "bot" ? m.author.botId : m.author.type))).toEqual(["user", atlas.id]);
    expect(status(messages[1]!)).toMatchObject({ data: { reason: "aborted" } });
  });

  it("reaches a turn that runs in another server process sharing the store", async () => {
    h = await startHarness();
    const computer = slowComputer(h);
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const other: BotyardApp = await createTestApp({ modules: [createChatModule()], docs: h.ctx.docs, objects: h.ctx.objects, now: () => h!.clock.time });
    closers.push(async () => {
      // The stores belong to the first app; closing them twice is its business, not this one's.
      await other.close().catch(() => undefined);
    });
    const res = await h.send(id, "`sleep 100`");
    await computer.started;

    const stop = await other.app.request(`/api/conversations/${id}/stop`, { method: "POST" });
    expect(await stop.json()).toEqual({ stopped: true });
    expect((await (await other.app.request(`/api/conversations/${id}/turn`)).json()).active).toBe(true);
    await res.text();
    await h.idle();
    expect(status((await h.messages(id))[1]!)).toMatchObject({ data: { reason: "aborted" } });
    expect(computer.leasesHeld).toBe(0);
  });

  it("still stops when the event that announces the request is lost", async () => {
    // The lock is renewed every 30 ms here; each renewal looks for a stop request.
    h = await startHarness({ lockTtlMs: 90 });
    const computer = slowComputer(h);
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const res = await h.send(id, "`sleep 100`");
    await computer.started;
    const lock = await h.ctx.docs.get<{ holder: string }>(keys.messages(id), keys.turnLock);
    await h.ctx.docs.put(keys.messages(id), STOP_SK, { holder: lock!.data.holder, by: "usr_x", at: h.clock.time });
    await res.text();
    await h.idle();
    expect(status((await h.messages(id))[1]!)).toMatchObject({ data: { reason: "aborted" } });
  });

  it("stops an unattended run for the person it belongs to", async () => {
    h = await startHarness();
    const computer = slowComputer(h);
    const bot = await h.addBot("Atlas", withComputer);
    const owner = await h.addUser("usr_owner");
    const running = h.ctx.services.runner!.run({ botId: bot.id, prompt: "run sleep 100", trigger: { type: "manual" }, ownerId: owner.userId });
    const failed = expect(running).rejects.toThrow("Atlas was stopped before it finished.");
    await computer.started;
    const id = (await h.call("GET", "conversations?kind=run", undefined, 200, owner)).items[0].id;
    expect(await h.call("POST", `conversations/${id}/stop`, undefined, 200, owner)).toEqual({ stopped: true });
    await failed;
    await settled(h, id, owner);
  });
});

describe("the chat stream while a tool is silent", () => {
  it("sends comment lines the AI SDK client skips, and nothing else", async () => {
    h = await startHarness({ keepAliveMs: 20 });
    const computer = slowComputer(h);
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const res = await h.send(id, "`sleep 100`");
    await computer.started;
    setTimeout(() => computer.finish(), 150);
    const raw = await res.text();
    await h.idle();

    const lines = raw.split("\n").filter((line) => line !== "");
    const comments = lines.filter((line) => !line.startsWith("data: "));
    // Only SSE comments besides the data lines, and they say nothing about the turn.
    expect(new Set(comments)).toEqual(new Set([": stream-open", ": keep-alive"]));
    const silence = raw.slice(raw.indexOf("tool-input-available"), raw.indexOf("tool-output-available"));
    expect(silence.match(/^: keep-alive$/gm)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it("is read by the AI SDK's own transport as the same chunks with or without keep-alives", async () => {
    const read = async (keepAliveMs: number) => {
      const model = scripted([{ tool: "computer_exec", input: { command: "sleep 100" } }, { text: "It finished." }]);
      const harness = await startHarness({ keepAliveMs, resolveModel: () => model });
      try {
        const computer = slowComputer(harness);
        const bot = await harness.addBot("Atlas", withComputer);
        const id = await direct(harness, bot.id);
        let raw = "";
        const transport = new DefaultChatTransport<UIMessage>({
          api: "http://botyard.test/api/chat",
          fetch: async (input, init) => {
            const res = await harness.app.request(String(input).replace("http://botyard.test", ""), init as RequestInit);
            const [a, b] = res.body!.tee();
            void new Response(b).text().then((text) => (raw = text));
            return new Response(a, res);
          },
          prepareSendMessagesRequest: ({ id: chatId, messages }) => ({ body: { id: chatId, message: messages.at(-1) } }),
        });
        const stream = await transport.sendMessages({
          chatId: id,
          messages: [{ id: "client-msg", role: "user", parts: [{ type: "text", text: "`sleep 100`" }] }],
          abortSignal: undefined,
          trigger: "submit-message",
          messageId: undefined,
        });
        void computer.started.then(() => setTimeout(() => computer.finish(), 120));
        const chunks: UIMessageChunk[] = [];
        for await (const chunk of stream as unknown as AsyncIterable<UIMessageChunk>) chunks.push(chunk);
        await harness.idle();
        return { raw, types: chunks.map((chunk) => chunk.type) };
      } finally {
        await harness.close();
      }
    };
    const quiet = await read(60_000);
    const pinged = await read(15);
    expect(pinged.raw).toContain(": keep-alive");
    expect(quiet.raw).not.toContain(": keep-alive");
    expect(pinged.types).toEqual(quiet.types);
    expect(pinged.types).toEqual(expect.arrayContaining(["start", "tool-input-available", "tool-output-available", "text-delta", "finish"]));
  });
});

describe("a turn nobody is watching", () => {
  it("is still bounded by the step limit", async () => {
    // A model that would call the tool forever.
    const model = scripted([{ tool: "computer_exec", input: { command: "date" } }]);
    h = await startHarness({ maxSteps: 4, resolveModel: () => model });
    h.ctx.services.coordinator = fakeCoordinator();
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const res = await h.send(id, "`date`");
    await res.body!.cancel();
    await h.idle();
    const answer = (await h.messages(id))[1]!;
    expect(answer.parts.filter((part) => part.type === "tool-computer_exec")).toHaveLength(4);
    expect(await h.call("GET", `conversations/${id}/turn`)).toEqual({ active: false });
  });

  it("ends at the turn's time limit when a command never returns", async () => {
    h = await startHarness({ maxTurnMs: 60 });
    const computer = slowComputer(h);
    const bot = await h.addBot("Atlas", withComputer);
    const id = await direct(h, bot.id);
    const res = await h.send(id, "`sleep 100`");
    await res.body!.cancel();
    await h.idle();
    expect(status((await h.messages(id))[1]!)).toMatchObject({ data: { incomplete: true, reason: "aborted" } });
    expect(computer.leasesHeld).toBe(0);
    expect(await h.call("GET", `conversations/${id}/turn`)).toEqual({ active: false });
  });

  it("is refused once the bot has spent its daily budget", async () => {
    h = await startHarness();
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "demo" }, fallbacks: [], maxDailyUsd: 1 } });
    const id = await direct(h, bot.id);
    await h.ctx.docs.put(keys.workspace, keys.spendKey(bot.id, new Date(h.clock.time).toISOString().slice(0, 10)), { usd: 1 });
    expect((await h.send(id, "hello")).status).toBe(429);
    expect(await h.call("GET", `conversations/${id}/turn`)).toEqual({ active: false });
  });
});
