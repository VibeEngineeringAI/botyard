import { describe, expect, it } from "vitest";
import { buildTasksFromSimpleSlots, inspectSimpleSlots, providerPresetFor, uniquePresetSpecs } from "./presets.ts";

describe("model presets and simple policy slots", () => {
  it("provides presets for all first-party providers and deduplicates shared slugs", () => {
    expect(providerPresetFor("mock")).toBeUndefined();
    expect(providerPresetFor("openai-compatible")).toBeUndefined();
    const anthropic = providerPresetFor("anthropic")!;
    expect(uniquePresetSpecs(anthropic).map((s) => s.model)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]);
    expect(uniquePresetSpecs(providerPresetFor("subq")!)).toEqual([
      expect.objectContaining({ model: "subq-savant-1.5", contextTokens: 4_000_000, supports: { tools: true, images: true, reasoning: true } }),
    ]);
    const openrouter = providerPresetFor("openrouter")!;
    expect(uniquePresetSpecs(openrouter)).toHaveLength(1);
  });

  it("round-trips simple Fast/Everyday/Heavy slots cleanly and detects per-task customization", () => {
    const tasks = buildTasksFromSimpleSlots({ fast: ["p_fast"], standard: ["p_std"], complex: ["p_heavy"], voice: ["p_voice"] });
    expect(tasks.chat).toEqual({ simple: ["p_fast"], standard: ["p_std"], complex: ["p_heavy"] });
    expect(tasks["tool-use"]).toEqual({ simple: ["p_fast"], standard: ["p_std"], complex: ["p_heavy"] });
    expect(tasks.title).toEqual({ simple: [], standard: ["p_fast"], complex: [] });
    expect(tasks.instruct).toEqual({ simple: [], standard: ["p_heavy"], complex: [] });
    expect(tasks.voice).toEqual({ simple: [], standard: ["p_voice"], complex: [] });

    const inspected = inspectSimpleSlots(tasks);
    expect(inspected.customized).toBe(false);
    expect(inspected.slots).toEqual({ fast: ["p_fast"], standard: ["p_std"], complex: ["p_heavy"], voice: ["p_voice"] });

    const custom = { ...tasks, route: { simple: [], standard: ["p_other"], complex: [] } };
    expect(inspectSimpleSlots(custom).customized).toBe(true);
  });
});
