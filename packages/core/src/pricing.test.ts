import { describe, expect, it } from "vitest";
import { listPrice, tokenCharge } from "./pricing.ts";

describe("listPrice", () => {
  it("knows the published prices of first-party models", () => {
    expect(listPrice("anthropic", "claude-opus-5-5")).toEqual({ inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5 });
    expect(listPrice("anthropic", "claude-sonnet-5-5")).toMatchObject({ inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5 });
    expect(listPrice("openai", "gpt-5.4-mini")).toEqual({ inputPerMTok: 0.75, outputPerMTok: 4.5, cacheReadPerMTok: 0.075 });
    expect(listPrice("openai", "gpt-6.2-astra")).toMatchObject({ inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.4, long: { aboveInputTokens: 272_000, inputPerMTok: 16, outputPerMTok: 60 } });
    expect(listPrice("openai", "gpt-6-luna")).toMatchObject({ inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01 });
  });

  it("prices a dated snapshot or a latest alias as its model, and nothing else by resemblance", () => {
    expect(listPrice("anthropic", "claude-opus-4-5-20251101")).toEqual(listPrice("anthropic", "claude-opus-4-5"));
    expect(listPrice("openai", "gpt-5.4-mini-2026-03-17")).toEqual(listPrice("openai", "gpt-5.4-mini"));
    expect(listPrice("anthropic", "Claude-Haiku-5-5-latest")).toEqual(listPrice("anthropic", "claude-haiku-5-5"));
    for (const model of ["gpt-5.4-mini-preview", "gpt-5.4-minimal", "claude-opus-5-5-fast", "gpt-7", "", "constructor", "__proto__"]) {
      expect(listPrice("openai", model), model).toBeUndefined();
      expect(listPrice("anthropic", model), model).toBeUndefined();
    }
  });

  it("has no default for providers that report their own cost or could be anyone's", () => {
    for (const kind of ["openrouter", "openai-compatible", "mock", undefined] as const) {
      expect(listPrice(kind, "gpt-5.4-mini")).toBeUndefined();
      expect(listPrice(kind, "claude-opus-5-5")).toBeUndefined();
    }
    // A model is priced by the provider it is called at, not by its name.
    expect(listPrice("openai", "claude-opus-5-5")).toBeUndefined();
  });
});

describe("tokenCharge", () => {
  it("charges fresh, cached and written input at their own rates", () => {
    const opus = listPrice("anthropic", "claude-opus-5-5")!;
    // 100k input of which 60k read from cache and 10k written: 30k fresh at $4, 60k at $0.20, 10k at $5; 2k out at $20.
    expect(tokenCharge(opus, { input: 100_000, cacheRead: 60_000, cacheWrite: 10_000, output: 2_000 })).toBeCloseTo(0.12 + 0.012 + 0.05 + 0.04, 10);
    // Without cache rates, cached input costs what input costs.
    expect(tokenCharge({ inputPerMTok: 3, outputPerMTok: 15 }, { input: 1_000_000, cacheRead: 400_000, cacheWrite: 0, output: 0 })).toBe(3);
  });

  it("charges a whole call at the long-prompt prices once its prompt is past the size", () => {
    const haiku = listPrice("anthropic", "claude-haiku-5-5")!;
    expect(tokenCharge(haiku, { input: 100_000, cacheRead: 0, cacheWrite: 0, output: 1_000 })).toBeCloseTo(0.01 + 0.0005, 10);
    expect(tokenCharge(haiku, { input: 100_001, cacheRead: 0, cacheWrite: 0, output: 1_000 })).toBeCloseTo(0.0500005 + 0.0025, 10);
    // Cached tokens count towards the size, and are charged at the long cache rate.
    expect(tokenCharge(haiku, { input: 200_000, cacheRead: 200_000, cacheWrite: 0, output: 0 })).toBeCloseTo(0.01, 10);
    const astra = listPrice("openai", "gpt-6.2-astra")!;
    expect(tokenCharge(astra, { input: 300_000, cacheRead: 100_000, cacheWrite: 0, output: 10_000 })).toBeCloseTo(3.2 + 0.08 + 0.6, 10);
  });
});
