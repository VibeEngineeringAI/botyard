import { describe, expect, it, vi } from "vitest";
import type { Bot } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { classifyTool, splitMcpName } from "./tools.ts";
import { mergeMessages, resolveAuthor, toChatMessage, type ChatMessage } from "./types.ts";
import { createChatTransport } from "./useConversationChat.ts";
import { chatErrorText } from "./ThreadPage.tsx";

const user = (id: string, text: string, createdAt: number): ChatMessage => ({ id, role: "user", parts: [{ type: "text", text }], metadata: { author: { type: "user" }, createdAt } });

describe("mergeMessages", () => {
  it("drops live messages the server already stored (by id)", () => {
    const history = [user("a", "hi", 1)];
    const live = [user("a", "hi", 1), { id: "b", role: "assistant", parts: [] } as ChatMessage];
    expect(mergeMessages(history, live).map((m) => m.id)).toEqual(["a", "b"]);
  });

  it("matches a live user message stored under a different id by text and time", () => {
    const t = 1_000_000;
    const history = [user("srv1", "same", t - 500_000), user("srv2", "same", t + 300)];
    const live = [user("client1", "same", t)];
    expect(mergeMessages(history, live).map((m) => m.id)).toEqual(["srv1", "srv2"]);
    expect(mergeMessages([user("srv1", "other", t)], live).map((m) => m.id)).toEqual(["srv1", "client1"]);
  });
});

describe("resolveAuthor", () => {
  const bots = new Map([["b1", { id: "b1", name: "Atlas" } as Bot]]);
  it("uses author over role (bot-dm user-role messages are bots)", () => {
    const m = toChatMessage({ id: "x", conversationId: "c", author: { type: "bot", botId: "b1" }, role: "user", parts: [], meta: {}, createdAt: 1 });
    expect(resolveAuthor(m, bots)).toMatchObject({ type: "bot", botId: "b1", bot: { name: "Atlas" } });
  });
  it("uses metadata.botId from the stream, then the direct chat's bot", () => {
    expect(resolveAuthor({ id: "s", role: "assistant", parts: [], metadata: { botId: "b1" } }, bots)).toMatchObject({ botId: "b1" });
    expect(resolveAuthor({ id: "s", role: "assistant", parts: [] }, bots, "b1")).toMatchObject({ botId: "b1" });
  });
});

describe("classifyTool", () => {
  it("knows the PROTOCOL.md tools", () => {
    expect(classifyTool("computer_exec", false)).toBe("command");
    expect(classifyTool("computer_read_file", false)).toBe("file");
    expect(classifyTool("computer_write_file", false)).toBe("file");
    expect(classifyTool("message_bot", false)).toBe("message-bot");
    expect(classifyTool("load_skill", false)).toBe("skill");
    expect(classifyTool("read_skill_file", false)).toBe("skill");
    expect(classifyTool("mcp_github__create_issue", false)).toBe("mcp");
    expect(classifyTool("mcp_skills__list", false)).toBe("mcp");
    expect(classifyTool("weather", false)).toBe("generic");
    expect(splitMcpName("mcp_github__create_issue")).toEqual({ server: "github", tool: "create_issue" });
  });
});

describe("chat transport", () => {
  it("posts only the newest message plus mentions/useComputer", async () => {
    const f = vi.fn(async () => new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }));
    setFetch(f as unknown as typeof fetch);
    const transport = createChatTransport();
    await transport.sendMessages({
      chatId: "conv_1",
      messages: [user("old", "first", 1), { ...user("new", "second", 2), metadata: { author: { type: "user" }, createdAt: 2 } }],
      abortSignal: undefined,
      trigger: "submit-message",
      messageId: undefined,
      body: { mentions: ["b1"], useComputer: false },
    });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/chat");
    expect(JSON.parse(init.body as string)).toEqual({
      id: "conv_1",
      message: { id: "new", role: "user", parts: [{ type: "text", text: "second" }] },
      mentions: ["b1"],
      useComputer: false,
    });
  });
});

describe("chatErrorText", () => {
  it("turns server error bodies into sentences", () => {
    expect(chatErrorText(new Error('{"error":{"code":"turn_in_progress","message":"x"}}'))).toMatch(/still answering/);
    expect(chatErrorText(new Error('{"error":{"code":"not_found","message":"That chat is gone."}}'))).toBe("That chat is gone.");
    expect(chatErrorText(new Error("No model could answer: Provider X is not configured."))).toBe("No model could answer: Provider X is not configured.");
  });
});

it("keeps a repeated send visible when only the previous send is stored", () => {
  const stored = user("server1", "again", 1000);
  stored.parts.push({ type: "data-botyard-client-id", data: "client1" });
  expect(mergeMessages([stored], [user("client2", "again", 1001)]).map(m => m.id)).toEqual(["server1", "client2"]);
  expect(mergeMessages([stored], [user("client1", "again", 800000)]).map(m => m.id)).toEqual(["server1"]);
});

it("uses the current API address when sending from an existing transport", async () => {
  const { setApiBaseUrl } = await import("../../lib/connection.ts");
  const transport = createChatTransport();
  const f = vi.fn(async (_url: RequestInfo | URL) => new Response("data: [DONE]\n\n"));
  setFetch(f);
  setApiBaseUrl("https://new.example");
  try {
    await transport.sendMessages({ chatId: "c", messages: [user("m", "hi", 1)], abortSignal: undefined, trigger: "submit-message", messageId: undefined });
    expect(f.mock.calls[0]?.[0]).toBe("https://new.example/api/chat");
  } finally {
    setApiBaseUrl(null);
  }
});

describe("approvalDecision", () => {
  it("sends the approval id when the request carries one, and omits it otherwise", async () => {
    const { approvalDecision } = await import("./useConversationChat.ts");
    expect(approvalDecision({ toolCallId: "t1", approval: { id: "ap1" } }, true)).toEqual({ toolCallId: "t1", approvalId: "ap1", approved: true });
    expect(approvalDecision({ toolCallId: "t2", approval: undefined }, false)).toEqual({ toolCallId: "t2", approved: false });
  });
});

it("reuses converted history until the stored message changes", () => {
  const original = { id: "a", conversationId: "c", role: "assistant", author: { type: "bot", botId: "b" }, parts: [], meta: {}, createdAt: 1 } as const;
  const message = { ...original, parts: [] };
  const first = toChatMessage(message);
  expect(toChatMessage(message)).toBe(first);
  const pinned = toChatMessage({ ...message, pinned: true });
  expect(pinned).not.toBe(first);
  expect(pinned.metadata?.pinned).toBe(true);
});
