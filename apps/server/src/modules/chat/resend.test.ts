/**
 * A message sent again under the same client id (a resend after a lost response, the Retry
 * button), and messages that opt out of the computer while a turn that uses it is running.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ComputerSpec, type Bot, type Message, type ModelRef, type Viewer } from "@botyard/core";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import type { ChatOptions } from "./engine.ts";
import type { LanguageModelV4 } from "./router.ts";
import { fakeCoordinator, gated, lastUserText, readChunks, scripted, startHarness, T0, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
let second: Harness | undefined;
afterEach(async () => {
  await second?.close();
  await h?.close();
  h = second = undefined;
});

const ROUTING = { primary: { provider: "prv_demo", model: "scripted" }, fallbacks: [] };
const COMPUTER = { computer: ComputerSpec.parse({ enabled: true }) };

async function start(model: LanguageModelV4, options: ChatOptions = {}): Promise<Harness> {
  return startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "scripted" ? model : undefined), busyGraceMs: 0, ...options });
}

async function direct(harness: Harness, bot: Bot): Promise<string> {
  return (await harness.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201)).id;
}

function post(harness: Harness, conversationId: string, text: string, clientId: string, extra: Record<string, unknown> = {}, viewer?: Viewer): Promise<Response> {
  return Promise.resolve(
    harness.app.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", ...(viewer ? { [TEST_VIEWER_HEADER]: JSON.stringify(viewer) } : {}) },
      body: JSON.stringify({ id: conversationId, message: { id: clientId, role: "user", parts: [{ type: "text", text }] }, ...extra }),
    }),
  );
}

const texts = (message: Message) => message.parts.filter((p) => p.type === "text").map((p) => p.text).join(" ");
const shape = (messages: Message[]) => messages.map((m) => `${m.role}:${texts(m)}`);
const usersSent = (messages: Message[], clientId: string) =>
  messages.filter((m) => m.role === "user" && m.parts.some((p) => p.type === "data-botyard-client-id" && p.data === clientId));
const computerOffered = (model: { doStreamCalls: { tools?: { name: string }[] }[] }, call: number) =>
  (model.doStreamCalls[call]!.tools ?? []).some((tool) => tool.name.startsWith("computer_"));
const waitingOf = async (harness: Harness, id: string) => (await harness.call("GET", `conversations/${id}/messages?latest=1&limit=50`)).waiting ?? [];

describe("a message sent again", () => {
  it("is taken once while it waits for the running turn", async () => {
    const play = gated([{ text: "First." }, { text: "Second." }]);
    h = await start(play.model);
    const bot = await h.addBot("ResendWait", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await post(h, id, "start", "rsnd-wait-1");
    await play.reached(0);

    const first = await post(h, id, "and this", "rsnd-wait-2", { whenBusy: "queue", detached: true });
    expect(first.status).toBe(202);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    const accepted = (await first.json()).waiting as Message;
    // The response was lost: the client sends the same message again.
    const again = await post(h, id, "and this", "rsnd-wait-2", { whenBusy: "queue", detached: true });
    expect(again.status).toBe(202);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect((await again.json()).waiting).toEqual(accepted);
    expect(await waitingOf(h, id)).toEqual([accepted]);

    play.openAll();
    await readChunks(res);
    await h.idle();
    const stored = await h.messages(id);
    expect(usersSent(stored, "rsnd-wait-2")).toHaveLength(1);
    expect(play.model.doStreamCalls).toHaveLength(2);
  });

  it("is not stored or answered again once its turn has answered it", async () => {
    const model = scripted([{ text: "Hello." }, { text: "Never." }]);
    h = await start(model);
    const bot = await h.addBot("ResendDone", { routing: ROUTING });
    const id = await direct(h, bot);
    await readChunks(await post(h, id, "hi", "rsnd-done-1"));
    await h.idle();

    const again = await post(h, id, "hi", "rsnd-done-1");
    expect(again.status).toBe(202);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    await h.idle();
    expect(shape(await h.messages(id))).toEqual(["user:hi", "assistant:Hello."]);
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it("is taken once when two server processes get it at the same time", async () => {
    const play = gated([{ text: "First." }, { text: "Second." }]);
    h = await start(play.model);
    second = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "scripted" ? play.model : undefined), busyGraceMs: 0 }, {}, h);
    const bot = await h.addBot("ResendTwo", { routing: ROUTING });
    const id = await direct(h, bot);
    const res = await post(h, id, "start", "rsnd-two-1");
    await play.reached(0);

    const both = await Promise.all([
      post(h, id, "follow up", "rsnd-two-2", { detached: true }),
      post(second, id, "follow up", "rsnd-two-2", { detached: true }),
    ]);
    expect(both.map((r) => r.status)).toEqual([202, 202]);
    expect(both.filter((r) => r.headers.get("idempotent-replayed") === "true")).toHaveLength(1);
    expect(await waitingOf(h, id)).toHaveLength(1);

    play.openAll();
    await readChunks(res);
    await h.idle();
    await second.idle();
    expect(usersSent(await h.messages(id), "rsnd-two-2")).toHaveLength(1);
  });

  it("is recognised by a process that never saw it (a restart)", async () => {
    const model = scripted([{ text: "Hello." }]);
    h = await start(model);
    const bot = await h.addBot("ResendRestart", { routing: ROUTING });
    const id = await direct(h, bot);
    await readChunks(await post(h, id, "hi", "rsnd-restart-1"));
    await h.idle();

    // A fresh process on the same store: nothing about the first send is held in memory.
    second = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "scripted" ? model : undefined), busyGraceMs: 0 }, {}, h);
    const again = await post(second, id, "hi", "rsnd-restart-1");
    expect(again.status).toBe(202);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    await second.idle();
    expect(shape(await h.messages(id))).toEqual(["user:hi", "assistant:Hello."]);
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it("is answered again, without a second copy, when its answer failed (the Retry button), keeping its choices", async () => {
    const model = scripted([{ fail: "upstream broke" }, { text: "Here it is." }, { text: "Never." }]);
    h = await start(model);
    h.ctx.services.coordinator = fakeCoordinator();
    const bot = await h.addBot("ResendRetry", { routing: ROUTING, ...COMPUTER });
    const id = await direct(h, bot);
    const failed = await readChunks(await post(h, id, "do it", "rsnd-retry-1", { useComputer: false }));
    expect(failed.some((c) => c.type === "error")).toBe(true);
    await h.idle();

    const retried = await readChunks(await post(h, id, "do it", "rsnd-retry-1", { useComputer: false }));
    expect(retried.filter((c) => c.type === "text-delta").map((c) => c.delta).join("")).toBe("Here it is.");
    await h.idle();
    const stored = await h.messages(id);
    expect(usersSent(stored, "rsnd-retry-1")).toHaveLength(1);
    expect(stored.at(-1)).toMatchObject({ role: "assistant" });
    expect(texts(stored.at(-1)!)).toBe("Here it is.");
    expect(computerOffered(model, 1)).toBe(false);

    // Answered now: a further resend changes nothing.
    const third = await post(h, id, "do it", "rsnd-retry-1", { useComputer: false });
    expect(third.status).toBe(202);
    await h.idle();
    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("is refused, not confirmed, when the same client id comes with other content or choices", async () => {
    const play = gated([{ text: "First." }, { text: "Second." }]);
    h = await start(play.model);
    h.ctx.services.coordinator = fakeCoordinator();
    const bot = await h.addBot("ResendEdited", { routing: ROUTING, ...COMPUTER });
    const id = await direct(h, bot);
    const res = await post(h, id, "start", "rsnd-edit-1");
    await play.reached(0);
    expect((await post(h, id, "deploy to staging", "rsnd-edit-2", { detached: true })).status).toBe(202);

    // Edited text, then the same text with another computer choice, then another mode: each refused while it waits.
    for (const [text, extra] of [["deploy to production", {}], ["deploy to staging", { useComputer: false }], ["deploy to staging", { whenBusy: "queue" }]] as const) {
      const edited = await post(h, id, text, "rsnd-edit-2", { detached: true, ...extra });
      expect(edited.status).toBe(409);
      expect(edited.headers.get("idempotent-replayed")).toBeNull();
      expect((await edited.json()).error.code).toBe("client_id_reused");
    }
    expect((await waitingOf(h, id)).map(texts)).toEqual(["deploy to staging"]);

    play.openAll();
    await readChunks(res);
    await h.idle();
    // And once stored: still refused, and nothing was answered twice.
    const after = await post(h, id, "deploy to production", "rsnd-edit-2");
    expect(after.status).toBe(409);
    await h.idle();
    const stored = await h.messages(id);
    expect(usersSent(stored, "rsnd-edit-2").map(texts)).toEqual(["deploy to staging"]);
    expect(JSON.stringify(stored)).not.toContain("deploy to production");
    expect(play.model.doStreamCalls).toHaveLength(2);
  });

  it("refuses a Retry of a failed answer whose choices changed, and answers the unchanged one", async () => {
    const model = scripted([{ fail: "upstream broke" }, { text: "Done." }]);
    h = await start(model);
    h.ctx.services.coordinator = fakeCoordinator();
    const bot = await h.addBot("ResendRetryEdited", { routing: ROUTING, ...COMPUTER });
    const id = await direct(h, bot);
    await readChunks(await post(h, id, "do it", "rsnd-retry-edit", { useComputer: false }));
    await h.idle();
    const changed = await post(h, id, "do it", "rsnd-retry-edit");
    expect(changed.status).toBe(409);
    expect(model.doStreamCalls).toHaveLength(1);
    const retried = await readChunks(await post(h, id, "do it", "rsnd-retry-edit", { useComputer: false }));
    expect(retried.filter((c) => c.type === "text-delta").map((c) => c.delta).join("")).toBe("Done.");
    await h.idle();
    expect(usersSent(await h.messages(id), "rsnd-retry-edit")).toHaveLength(1);
  });

  it("is told apart per person: the same client id from someone else is their own message", async () => {
    const model = scripted([{ text: "Noted." }]);
    h = await start(model);
    const owner = await h.addUser("rsnd-owner");
    const member = await h.addUser("rsnd-member");
    const atlas = await h.addBot("ResendGroupA", { routing: ROUTING });
    const juno = await h.addBot("ResendGroupB", { routing: ROUTING });
    const { id } = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id], memberIds: [member.userId], maxBotTurns: 1 }, 201, owner);
    await readChunks(await post(h, id, "from the owner", "rsnd-same-id", { mentions: [atlas.id] }, owner));
    await h.idle();
    await readChunks(await post(h, id, "from the member", "rsnd-same-id", { mentions: [atlas.id] }, member));
    await h.idle();
    const users = (await h.messages(id, owner)).filter((m) => m.role === "user");
    expect(users.map(texts)).toEqual(["from the owner", "from the member"]);
  });
});

describe("a message that opts out of the computer while a turn uses it", () => {
  it("is not labelled as a turn of its own when it agrees with the running turn", async () => {
    const play = gated([{ text: "One." }, { text: "Two." }]);
    h = await start(play.model);
    h.ctx.services.coordinator = fakeCoordinator();
    const bot = await h.addBot("OptOutSame", { routing: ROUTING, ...COMPUTER });
    const id = await direct(h, bot);
    const res = await post(h, id, "first", "optout-same-1", { useComputer: false });
    await play.reached(0);
    const waiting = (await (await post(h, id, "also without", "optout-same-2", { useComputer: false })).json()).waiting as Message;
    expect(waiting.parts.at(-1)).toEqual({ type: "data-botyard-waiting", data: { mode: "steer", addressed: [] } });
    play.openAll();
    await readChunks(res);
    await h.idle();
    expect(play.model.doStreamCalls).toHaveLength(2);
    expect(computerOffered(play.model, 1)).toBe(false);
  });

  it("does not join the running turn and is answered by a turn without the computer", async () => {
    const play = gated([{ text: "With the computer." }, { text: "Without it." }]);
    h = await start(play.model);
    h.ctx.services.coordinator = fakeCoordinator();
    const bot = await h.addBot("OptOutSteer", { routing: ROUTING, ...COMPUTER });
    const id = await direct(h, bot);
    const res = await post(h, id, "use your computer", "optout-steer-1");
    await play.reached(0);
    h.clock.time = T0 + 10_000;
    const waiting = await post(h, id, "but not for this", "optout-steer-2", { useComputer: false });
    expect(waiting.status).toBe(202);
    // Labelled as what will happen: not read at the next step, but answered in a turn of its own.
    const accepted = (await waiting.json()).waiting as Message;
    expect(accepted.parts.at(-1)).toEqual({ type: "data-botyard-waiting", data: { mode: "steer", addressed: [], ownTurn: true } });
    expect(await waitingOf(h, id)).toEqual([accepted]);

    play.openAll();
    const chunks = await readChunks(res);
    expect(chunks.some((c) => c.type === "steering-message")).toBe(false);
    await h.idle();
    expect(play.model.doStreamCalls).toHaveLength(2);
    expect(computerOffered(play.model, 0)).toBe(true);
    expect(computerOffered(play.model, 1)).toBe(false);
    expect(lastUserText(play.model.doStreamCalls[1]!.prompt)).toBe("but not for this");
    expect(shape(await h.messages(id))).toEqual(["user:use your computer", "assistant:With the computer.", "user:but not for this", "assistant:Without it."]);
  });

  it("is answered on its own, in order, when queued messages chose differently", async () => {
    const play = gated([{ text: "One." }, { text: "Two." }, { text: "Three." }]);
    h = await start(play.model);
    h.ctx.services.coordinator = fakeCoordinator();
    const bot = await h.addBot("OptOutQueue", { routing: ROUTING, ...COMPUTER });
    const id = await direct(h, bot);
    const res = await post(h, id, "first", "optout-queue-1");
    await play.reached(0);
    h.clock.time = T0 + 10_000;
    expect((await post(h, id, "second, no computer", "optout-queue-2", { useComputer: false, whenBusy: "queue" })).status).toBe(202);
    h.clock.time = T0 + 20_000;
    // Compatible with the running turn, but sent after the opted-out one: it must not jump ahead.
    expect((await post(h, id, "third, computer again", "optout-queue-3", { whenBusy: "queue" })).status).toBe(202);
    // The third agrees with the running turn but waits behind the second, so it is labelled the same way.
    expect((await waitingOf(h, id)).map((m: Message) => (m.parts.at(-1)!.data as { ownTurn?: boolean }).ownTurn)).toEqual([true, true]);

    play.openAll();
    await readChunks(res);
    await h.idle();
    expect(play.model.doStreamCalls).toHaveLength(3);
    expect([0, 1, 2].map((call) => computerOffered(play.model, call))).toEqual([true, false, true]);
    expect([1, 2].map((call) => lastUserText(play.model.doStreamCalls[call]!.prompt))).toEqual(["second, no computer", "third, computer again"]);
    expect(shape(await h.messages(id))).toEqual([
      "user:first", "assistant:One.",
      "user:second, no computer", "assistant:Two.",
      "user:third, computer again", "assistant:Three.",
    ]);
  });
});
