import { describe, expect, it } from "vitest";
import { forMemberMessage, mayMessage } from "./management.ts";
import type { Message } from "./domain.ts";

it("forMemberMessage removes what names the model or provider, from the metadata and from the parts", () => {
  const message: Message = {
    id: "msg_1",
    conversationId: "conv_1",
    author: { type: "bot", botId: "bot_1" },
    role: "assistant",
    parts: [
      { type: "step-start" },
      { type: "custom", kind: "anthropic.message_start" },
      { type: "reasoning", text: "Checking the retry code.", state: "done", providerMetadata: { anthropic: { signature: "sealed" } } },
      { type: "tool-computer_exec", toolCallId: "t1", state: "output-available", input: { command: "ls" }, output: { stdout: "a" }, callProviderMetadata: { openai: { itemId: "fc_1" } } },
      { type: "text", text: "Done.", state: "done" },
    ],
    meta: { provider: "prv_1", model: "claude-haiku-5-5", fellBack: false, inputTokens: 10, cacheReadTokens: 4, outputTokens: 3, routingId: "dec_1", trigger: "routine:r1", incomplete: true },
    createdAt: 1,
  };
  const before = structuredClone(message);
  expect(forMemberMessage(message)).toEqual({
    ...message,
    parts: [
      { type: "step-start" },
      { type: "reasoning", text: "Checking the retry code.", state: "done" },
      { type: "tool-computer_exec", toolCallId: "t1", state: "output-available", input: { command: "ls" }, output: { stdout: "a" } },
      { type: "text", text: "Done.", state: "done" },
    ],
    meta: { trigger: "routine:r1", incomplete: true },
  });
  // The stored message is left as it was.
  expect(message).toEqual(before);
});

describe("mayMessage", () => {
  const b = (id: string, createdBy: string | undefined, canMessage: "all" | string[] = "all", connectedBots?: string[]) => ({ id, createdBy, canMessage, connectedBots });

  it("follows the sender's canMessage between bots with one creator, workspace bots included", () => {
    expect(mayMessage(b("a", "u1"), b("b", "u1"))).toBe(true);
    expect(mayMessage(b("a", "u1", ["c"]), b("b", "u1"))).toBe(false);
    expect(mayMessage(b("a", undefined), b("b", undefined))).toBe(true);
    expect(mayMessage(b("a", "u1"), b("a", "u1"))).toBe(false);
  });

  it("needs both creators to connect bots of different creators, and either can end it", () => {
    // "all" covers only the sender's own creator.
    expect(mayMessage(b("a", "u1"), b("b", "u2"))).toBe(false);
    expect(mayMessage(b("a", "u1", "all", ["b"]), b("b", "u2"))).toBe(false);
    expect(mayMessage(b("a", "u1", "all", ["b"]), b("b", "u2", "all", ["a"]))).toBe(true);
    expect(mayMessage(b("b", "u2", [], ["a"]), b("a", "u1", [], ["b"]))).toBe(true);
    expect(mayMessage(b("a", "u1", "all", []), b("b", "u2", "all", ["a"]))).toBe(false);
    // A workspace bot (no creator) is someone else's to a person's bot.
    expect(mayMessage(b("a", undefined), b("b", "u2"))).toBe(false);
    expect(mayMessage(b("a", undefined, "all", ["b"]), b("b", "u2", "all", ["a"]))).toBe(true);
  });
});
