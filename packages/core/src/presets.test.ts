import { describe, expect, it } from "vitest";
import { listPrice } from "./pricing.ts";
import { buildTasksFromSimpleSlots, inspectSimpleSlots, mergeOpenRouterRouting, PROVIDER_PRESETS, providerPresetFor, recommendedWorkingTokens, uniquePresetSpecs } from "./presets.ts";

describe("model presets and simple policy slots", () => {
  it("provides presets for all first-party providers and deduplicates shared slugs", () => {
    expect(providerPresetFor("mock")).toBeUndefined();
    expect(providerPresetFor("openai-compatible")).toBeUndefined();
    const anthropic = providerPresetFor("anthropic")!;
    expect(uniquePresetSpecs(anthropic).map((s) => s.model)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6"]);
    const openrouter = providerPresetFor("openrouter")!;
    expect(uniquePresetSpecs(openrouter)).toHaveLength(3);
  });

  it("recommends OpenAI and Anthropic models whose price is known, summarizing before a long prompt costs more", () => {
    for (const kind of ["openai", "anthropic"] as const) {
      for (const spec of uniquePresetSpecs(PROVIDER_PRESETS[kind])) {
        const price = listPrice(kind, spec.model);
        expect(price, spec.model).toBeDefined();
        expect(spec.workingTokens, spec.model).toBe(recommendedWorkingTokens(spec.contextTokens, price!.long?.aboveInputTokens));
      }
    }
    expect(recommendedWorkingTokens(32_000)).toBe(32_000);
  });

  it("lets a bot refine the provider's OpenRouter preferences but never loosen privacy", () => {
    expect(mergeOpenRouterRouting(undefined, { sort: "price" })).toEqual({ sort: "price" });
    expect(mergeOpenRouterRouting({ zdr: true }, undefined)).toEqual({ zdr: true });
    expect(mergeOpenRouterRouting(
      { dataCollection: "deny", zdr: true, sort: "price", ignore: ["a"], only: ["x", "y"] },
      { dataCollection: "allow", zdr: false, sort: "latency", ignore: ["b"], only: ["y", "z"] },
    )).toEqual({ dataCollection: "deny", zdr: true, sort: "latency", ignore: ["a", "b"], only: ["y"] });
    expect(mergeOpenRouterRouting({ only: ["x"] }, { only: ["z"] })?.only).toEqual(["x"]);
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
