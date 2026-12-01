import { Chat } from "@ai-sdk/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { pendingLabel, pendingMessages, pruneOutbox, sendWhileBusy, splitSteered, steersInGroup, streamingRowId, waitingIn, type Outgoing } from "./steer.ts";
import { toChatMessage, type ChatMessage } from "./types.ts";
import { createChatTransport } from "./useConversationChat.ts";

afterEach(() => setFetch(fetch));

const waitingMessage = (id: string, clientId: string, text: string, data: Record<string, unknown> = { mode: "steer", addressed: [] }): Message => ({
  id,
  conversationId: "conv_1",
  author: { type: "user" },
  role: "user",
  userId: "usr_me",
  parts: [{ type: "text", text }, { type: "data-botyard-client-id", data: clientId }, { type: "data-botyard-waiting", data }],
  meta: {},
  createdAt: 1_000,
});
const stored = (id: string, clientId: string, text: string): ChatMessage =>
  toChatMessage({ id, conversationId: "conv_1", author: { type: "user" }, role: "user", parts: [{ type: "text", text }, { type: "data-botyard-client-id", data: clientId }], meta: {}, createdAt: 1_000 });
const steered: ChatMessage = {
  id: "msg_a",
  role: "assistant",
  metadata: { botId: "b_atlas" },
  parts: [
    { type: "step-start" },
    { type: "text", text: "Looking at Paris." },
    { type: "steering-message", id: "wait_1", parts: [{ type: "text", text: "I meant Texas" }] },
    { type: "step-start" },
    { type: "text", text: "Texas it is." },
  ] as ChatMessage["parts"],
};

describe("splitSteered", () => {
  it("shows a steered answer as the bot's parts, the person's message, the bot's further parts", () => {
    const sent = new Map([["wait_1", toChatMessage(waitingMessage("wait_1", "c1", "I meant Texas"))]]);
    const rows = splitSteered([steered], sent);
    expect(rows.map((m) => [m.id, m.role])).toEqual([["msg_a", "assistant"], ["wait_1", "user"], ["msg_a:1", "assistant"]]);
    expect(rows[0]!.parts).toHaveLength(2);
    expect(rows[1]).toMatchObject({ parts: [{ type: "text", text: "I meant Texas" }], metadata: { author: { type: "user" }, createdAt: 1_000, userId: "usr_me" } });
    expect(rows[2]).toMatchObject({ metadata: { botId: "b_atlas" }, parts: [{ type: "step-start" }, { type: "text", text: "Texas it is." }] });
    // The stretch still streaming is the last one.
    expect(streamingRowId(rows, "msg_a")).toBe("msg_a:1");
    expect(streamingRowId([rows[0]!], "msg_a")).toBe("msg_a");
  });

  it("leaves other messages as they are", () => {
    const plain: ChatMessage[] = [{ id: "u", role: "user", parts: [{ type: "text", text: "hi" }] }];
    expect(splitSteered(plain)).toBe(plain);
  });
});

describe("pendingMessages", () => {
  const sending: Outgoing = { clientId: "c2", text: "and bigger", mentions: [], whenBusy: "steer", createdAt: 2_000, state: "sending" };

  it("lists the server's waiting messages, then this tab's that the server does not list yet", () => {
    const pending = pendingMessages([waitingMessage("wait_1", "c1", "in blue")], [sending], [], []);
    expect(pending.map((p) => [p.key, p.state])).toEqual([["wait_1", "waiting"], ["c2", "sending"]]);
  });

  it("carries the server's word that a message waits for a turn of its own", () => {
    const apart = waitingMessage("wait_1", "c1", "no computer", { mode: "steer", addressed: [], ownTurn: true });
    expect(pendingMessages([apart, waitingMessage("wait_2", "c3", "plain")], [], [], []).map((p) => p.ownTurn)).toEqual([true, undefined]);
  });

  it("shows a message once: accepted by this tab and listed by the server", () => {
    const accepted: Outgoing = { ...sending, clientId: "c1", state: "accepted", waiting: waitingMessage("wait_1", "c1", "in blue") };
    expect(pendingMessages([waitingMessage("wait_1", "c1", "in blue")], [accepted], [], [])).toHaveLength(1);
    // Before the list catches up, the accepted copy stands in.
    expect(pendingMessages([], [accepted], [], []).map((p) => p.state)).toEqual(["waiting"]);
  });

  it("drops a message when the streaming answer has taken it, and when it is stored", () => {
    const waiting = [waitingMessage("wait_1", "c1", "I meant Texas")];
    expect(pendingMessages(waiting, [], [steered], [])).toEqual([]);
    expect(pendingMessages(waiting, [], [], [stored("msg_u", "c1", "I meant Texas")])).toEqual([]);
    const accepted: Outgoing = { ...sending, clientId: "c1", state: "accepted", waiting: waiting[0]! };
    expect(pruneOutbox([accepted, sending], [stored("msg_u", "c1", "I meant Texas")])).toEqual([sending]);
  });

  it("keeps a failed message with its error so it can be sent again", () => {
    const failed: Outgoing = { ...sending, state: "failed", error: "Couldn't reach the Botyard server." };
    expect(pendingMessages([], [failed], [], [])[0]).toMatchObject({ state: "failed", clientId: "c2", error: "Couldn't reach the Botyard server." });
  });

  it("reads `waiting` from a page of the messages route", () => {
    expect(waitingIn({ items: [] })).toEqual([]);
    expect(waitingIn({ items: [], waiting: [waitingMessage("wait_1", "c1", "x")] })).toHaveLength(1);
  });
});

describe("pendingLabel", () => {
  const atlas = { id: "b_atlas", name: "Atlas" };
  const juno = { id: "b_juno", name: "Juno" };
  const nameOf = (id: string) => [atlas, juno].find((b) => b.id === id)?.name;
  const direct = { group: false, answering: [atlas], botName: "Atlas", nameOf, approvalOpen: false };
  const waiting = { state: "waiting" as const, whenBusy: "steer" as const, addressed: [] as string[] };

  it("says when the bot will read the message", () => {
    expect(pendingLabel(waiting, direct)).toBe("Atlas reads this at its next step.");
    expect(pendingLabel({ ...waiting, whenBusy: "queue" }, direct)).toBe("Atlas reads this after its current answer.");
    expect(pendingLabel(waiting, { ...direct, answering: [], approvalOpen: true })).toBe("Atlas reads this once you have answered the request above.");
    expect(pendingLabel(waiting, { ...direct, answering: [] })).toBe("Not read yet. Atlas reads it with your next message.");
    expect(pendingLabel({ ...waiting, state: "sending" }, direct)).toBe("Sending…");
    // A different computer choice than the running turn's: answered after it, not at its next step.
    expect(pendingLabel({ ...waiting, ownTurn: true }, direct)).toBe("Atlas answers this in a turn of its own after the current answer.");
    expect(pendingLabel({ ...waiting, whenBusy: "queue", ownTurn: true }, direct)).toBe("Atlas answers this in a turn of its own after the current answer.");
    expect(pendingLabel({ ...waiting, ownTurn: true }, { ...direct, answering: [] })).toBe("Not read yet. Atlas reads it with your next message.");
    expect(pendingLabel({ ...waiting, state: "failed", error: "Atlas cannot answer more today." }, direct)).toBe("Not sent. Atlas cannot answer more today.");
  });

  it("in a group, only a message that names the answering bot alone reaches it now", () => {
    const group = { ...direct, group: true };
    expect(pendingLabel(waiting, group)).toBe("The bots read this when they have finished answering.");
    expect(pendingLabel({ ...waiting, addressed: [atlas.id] }, group)).toBe("Atlas reads this at its next step.");
    expect(pendingLabel({ ...waiting, addressed: [juno.id] }, group)).toBe("Juno reads this when its turn comes.");
    expect(steersInGroup([atlas.id, juno.id], [atlas])).toBe(false);
  });
});

describe("sending while a bot is answering", () => {
  it("posts with detached and returns the waiting message of a 202", async () => {
    let sent: any;
    setFetch((async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ waiting: waitingMessage("wait_1", "c1", "I meant Texas") }), { status: 202, headers: { "content-type": "application/json" } });
    }) as typeof fetch);
    const waiting = await sendWhileBusy("conv_1", { clientId: "c1", text: "I meant Texas", mentions: ["b_atlas"], useComputer: false, whenBusy: "queue" });
    expect(waiting.id).toBe("wait_1");
    expect(sent).toEqual({ id: "conv_1", message: { id: "c1", role: "user", parts: [{ type: "text", text: "I meant Texas" }] }, mentions: ["b_atlas"], useComputer: false, whenBusy: "queue", detached: true });
  });

  it("omits an empty text part when sending an attachment-only message while busy", async () => {
    const image = { type: "file" as const, mediaType: "image/png", filename: "shot.png", url: "data:image/png;base64,iVBORw0KGgo=" };
    let sent: any;
    setFetch((async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ waiting: { ...waitingMessage("wait_img", "c_img", ""), parts: [image, { type: "data-botyard-client-id", data: "c_img" }, { type: "data-botyard-waiting", data: { mode: "steer", addressed: [] } }] } }),
        { status: 202, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch);
    await sendWhileBusy("conv_1", { clientId: "c_img", text: "", files: [image], mentions: [], whenBusy: "steer" });
    expect(sent.message.parts).toEqual([image]);
  });

  it("turns a refusal into its sentence", async () => {
    setFetch((async () => new Response(JSON.stringify({ error: { code: "budget_exceeded", message: "Atlas cannot answer more today." } }), { status: 429 })) as typeof fetch);
    await expect(sendWhileBusy("conv_1", { clientId: "c1", text: "x", mentions: [], whenBusy: "steer" })).rejects.toThrow("Atlas cannot answer more today.");
  });

  it("ends a useChat request quietly when the server answers 202: no answer, no error, the message handed over", async () => {
    setFetch((async () => new Response(JSON.stringify({ waiting: waitingMessage("wait_1", "c1", "hello") }), { status: 202, headers: { "content-type": "application/json" } })) as typeof fetch);
    const handed: Message[] = [];
    const chat = new Chat<ChatMessage>({ id: "conv_1", transport: createChatTransport((waiting) => handed.push(waiting)) });
    await chat.sendMessage({ text: "hello" });
    expect(handed.map((m) => m.id)).toEqual(["wait_1"]);
    expect(chat.status).toBe("ready");
    expect(chat.error).toBeUndefined();
    expect(chat.messages.map((m) => m.role)).toEqual(["user"]);
  });
});
