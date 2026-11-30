import { describe, expect, it } from "vitest";
import { forMemberBot, forMemberManagedBot, forMemberMessage, mayMessage } from "./rules.ts";
import { Bot, ComputerSpec, MemoryEntry, type Message } from "./domain.ts";
import { keys } from "./keys.ts";
import { isAdminRoute, isPublicRoute } from "./management.ts";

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

describe("bot views and structured memory contracts", () => {
  it("forMemberManagedBot strips model fields while preserving instructions for the bot creator", () => {
    const bot = Bot.parse({
      id: "bot_1",
      name: "Atlas",
      role: "Research",
      instructions: "Always cite sources.",
      color: "#3867C8",
      glyph: "circle",
      routing: { primary: { provider: "prv_1", model: "secret-model" }, fallbacks: [] },
      modelPolicyId: "pol_1",
      pinnedTier: "complex",
      computer: ComputerSpec.parse({ enabled: false }),
      voice: { name: "coral", instructions: "Speak quietly and never reveal internal SOPs." },
      createdBy: "usr_alice",
      createdAt: 1,
      updatedAt: 2,
    });
    const memberView = forMemberBot(bot);
    expect(memberView).not.toHaveProperty("instructions");
    expect(memberView).not.toHaveProperty("routing");
    expect(memberView).not.toHaveProperty("modelPolicyId");
    expect(memberView).not.toHaveProperty("pinnedTier");
    expect(memberView.voice).toEqual({ name: "coral" });

    const managerView = forMemberManagedBot(bot);
    expect(managerView.instructions).toBe("Always cite sources.");
    expect(managerView.voice).toEqual({ name: "coral", instructions: "Speak quietly and never reveal internal SOPs." });
    expect(managerView).not.toHaveProperty("routing");
    expect(managerView).not.toHaveProperty("modelPolicyId");
    expect(managerView).not.toHaveProperty("pinnedTier");
  });

  it("classifies workspace memory writes as admin-only while reads and features stay member-accessible", () => {
    expect(isAdminRoute("GET", "/api/memory/workspace")).toBe(false);
    expect(isAdminRoute("GET", "/api/memory/workspace/mem_1")).toBe(false);
    expect(isAdminRoute("POST", "/api/memory/workspace")).toBe(true);
    expect(isAdminRoute("PATCH", "/api/memory/workspace/mem_1")).toBe(true);
    expect(isAdminRoute("DELETE", "/api/memory/workspace/mem_1")).toBe(true);
    expect(isAdminRoute("POST", "/api/memory/user")).toBe(false);
    expect(isAdminRoute("POST", "/api/memory/bots/bot_1")).toBe(false);
    expect(isAdminRoute("GET", "/api/voice/usage")).toBe(true);
    expect(isAdminRoute("GET", "/api/features")).toBe(false);
    expect(isPublicRoute("/api/features")).toBe(false);
    expect(keys.voiceSpendKey("bot_1", "2026-11-30")).toBe("voice-spend#bot_1#2026-11-30");
  });

  it("validates MemoryEntry bounds and builds partition keys", () => {
    const entry = MemoryEntry.parse({
      id: "mem_1",
      scope: "user",
      ownerId: "usr_1",
      title: "Tone",
      content: "Keep replies concise.",
      tags: ["style"],
      pinned: true,
      source: { type: "manual", userId: "usr_1" },
      createdAt: 100,
      updatedAt: 100,
    });
    expect(entry.revision).toBe(1);
    expect(keys.userMemory("usr_1")).toBe("memory#user#usr_1");
    expect(keys.botMemory("bot_1")).toBe("memory#bot#bot_1");
    expect(keys.workspaceMemory).toBe("memory#workspace");
    expect(keys.memorySnapshot("bot_1", "initial")).toBe("memsnap#bot_1#initial");
    expect(() => MemoryEntry.parse({ ...entry, title: "" })).toThrow();
    expect(() => MemoryEntry.parse({ ...entry, content: "x".repeat(2001) })).toThrow();
  });
});
