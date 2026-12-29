import { describe, expect, it } from "vitest";
import { callPrice, listPrice, tokenCharge } from "./pricing.ts";

describe("listPrice", () => {
  it("knows the published prices of first-party models", () => {
    expect(listPrice("anthropic", "claude-opus-5-5")).toEqual({ inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5 });
    expect(listPrice("anthropic", "claude-sonnet-5-5")).toMatchObject({ inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5 });
    expect(listPrice("openai", "gpt-5.4-mini")).toEqual({ inputPerMTok: 0.75, outputPerMTok: 4.5, cacheReadPerMTok: 0.075 });
    expect(listPrice("openai", "gpt-6.2-astra")).toMatchObject({ inputPerMTok: 8, outputPerMTok: 40, cacheReadPerMTok: 0.4, long: { aboveInputTokens: 272_000, inputPerMTok: 16, outputPerMTok: 60 } });
    expect(listPrice("openai", "gpt-6-luna")).toMatchObject({ inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01 });
  });

  it("uses standard SubQ rates for Savant cache hits and text-only Snap decisions", () => {
    expect(listPrice("subq", "subq-savant-1.5")).toEqual({ inputPerMTok: 0.1, cacheReadPerMTok: 0.01, outputPerMTok: 0.5 });
    expect(listPrice("subq", "subq-snap-latest")).toEqual({ inputPerMTok: 0.04, outputPerMTok: 0 });
    expect(listPrice("openai-compatible", "subq-savant-1.5")).toBeUndefined();
  });

  it("knows what OpenAI charges for writing to the prompt cache, for the models that charge for it", () => {
    // The "30m write" column: 1.25 times input, at the short and the long-context prices.
    expect(listPrice("openai", "gpt-6.2-astra")).toMatchObject({ cacheWritePerMTok: 10, long: { cacheWritePerMTok: 20 } });
    expect(listPrice("openai", "gpt-6-luna")).toMatchObject({ cacheWritePerMTok: 0.125, long: { cacheWritePerMTok: 0.25 } });
    expect(listPrice("openai", "gpt-5.6-terra")).toMatchObject({ cacheWritePerMTok: 2.5, long: { cacheWritePerMTok: 5 } });
    // GPT-5.5 and earlier do not charge for a write.
    for (const model of ["gpt-5.5", "gpt-5.5-pro", "gpt-5.4", "gpt-5.4-mini", "gpt-5", "gpt-4.1", "o3"]) {
      const price = listPrice("openai", model)!;
      expect(price, model).not.toHaveProperty("cacheWritePerMTok");
      if (price.long) expect(price.long, model).not.toHaveProperty("cacheWritePerMTok");
    }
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

  it("charges input an OpenAI model writes to its cache at the write price", () => {
    const astra = listPrice("openai", "gpt-6.2-astra")!;
    // 100k input, all of it written: $10 per million, not the $8 of plain input.
    expect(tokenCharge(astra, { input: 100_000, cacheRead: 0, cacheWrite: 100_000, output: 0 })).toBeCloseTo(1, 10);
    // 40k fresh at $8, 50k read at $0.40, 10k written at $10; 1k out at $40.
    expect(tokenCharge(astra, { input: 100_000, cacheRead: 50_000, cacheWrite: 10_000, output: 1_000 })).toBeCloseTo(0.32 + 0.02 + 0.1 + 0.04, 10);
    // Past 272k input tokens: 200k fresh at $16, 100k written at $20.
    expect(tokenCharge(astra, { input: 300_000, cacheRead: 0, cacheWrite: 100_000, output: 0 })).toBeCloseTo(3.2 + 2, 10);
    // A model that does not charge for writing: written input costs what input costs.
    expect(tokenCharge(listPrice("openai", "gpt-5.5")!, { input: 100_000, cacheRead: 0, cacheWrite: 100_000, output: 0 })).toBeCloseTo(0.5, 10);
  });
});

describe("callPrice", () => {
  const call = { provider: "prv_openai", model: "gpt-5.4-mini" };
  const own = { inputPerMTok: 1, outputPerMTok: 2 };

  it("is the profile's own price, else the published one, else none", () => {
    expect(callPrice(call, { ...call, price: own }, "openai")).toEqual(own);
    expect(callPrice(call, { ...call, price: undefined }, "openai")).toEqual(listPrice("openai", "gpt-5.4-mini"));
    expect(callPrice(call, undefined, "openai")).toEqual(listPrice("openai", "gpt-5.4-mini"));
    expect(callPrice({ provider: "prv_gateway", model: "house-model" }, undefined, "openai-compatible")).toBeUndefined();
    // A profile's price also covers a model nobody publishes a price for.
    expect(callPrice({ provider: "prv_gateway", model: "house-model" }, { provider: "prv_gateway", model: "house-model", price: own }, "openai-compatible")).toEqual(own);
  });

  it("does not take the price of a profile that now names another model or provider", () => {
    // The profile was pointed at another model after the call: the call keeps its own model's price.
    expect(callPrice(call, { provider: "prv_openai", model: "gpt-6.2-astra", price: own }, "openai")).toEqual(listPrice("openai", "gpt-5.4-mini"));
    expect(callPrice(call, { provider: "prv_other", model: "gpt-5.4-mini", price: own }, "openai")).toEqual(listPrice("openai", "gpt-5.4-mini"));
    expect(callPrice({ provider: "prv_gateway", model: "house-model" }, { provider: "prv_gateway", model: "other-model", price: own }, "openai-compatible")).toBeUndefined();
  });
});
