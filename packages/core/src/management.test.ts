import { expect, it } from "vitest";
import { forMemberMessage } from "./management.ts";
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
