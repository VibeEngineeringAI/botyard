/**
 * Published API prices, used to estimate what a call cost when the provider
 * does not report it and the model's profile sets no price of its own.
 *
 * - A profile's own `price` always wins. These are only the default.
 * - They are the providers' public list prices for standard processing, in US
 *   dollars per million tokens. They know nothing of a negotiated discount, a
 *   batch, flex or fast tier, or regional pricing, so a cost worked out from
 *   them is an estimate and is shown as one.
 * - Only first-party endpoints get a default: provider kinds `anthropic`,
 *   `openai` and `subq`. OpenRouter reports the cost of each call itself, and an
 *   `openai-compatible` endpoint can be anyone's, at any price.
 * - A model that is not listed has no default: its cost stays unknown until
 *   its profile is given a price.
 *
 * Prices change. Check prices against the sources when updating and move
 * LIST_PRICES_AS_OF (SUBQ_PRICES_AS_OF for SubQ).
 *   Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
 *   OpenAI:    https://developers.openai.com/api/docs/pricing
 *              https://developers.openai.com/api/docs/guides/prompt-caching (what a cache write costs)
 */
import type { ProviderKind } from "./domain.ts";
import type { ModelProfile } from "./management.ts";

/** US dollars per million tokens, as on a model profile. */
export type TokenPrice = NonNullable<ModelProfile["price"]>;

/** A published price. Some models charge more for a whole call once its prompt passes a size. */
export interface ListPrice extends TokenPrice {
  long?: TokenPrice & {
    /** Input tokens of one call, cached ones included, above which `long` applies to all of it. */
    aboveInputTokens: number;
  };
}

/** The day OpenAI and Anthropic were last checked against the providers' pricing pages. */
export const LIST_PRICES_AS_OF = "2026-11-26";

/**
 * Anthropic: input, output and cache read as listed. Writing to the 5-minute
 * cache, which is what Botyard's prompts ask for, is 1.25 times the input price.
 */
const claude = (input: number, output: number, cacheRead: number): TokenPrice => ({ inputPerMTok: input, outputPerMTok: output, cacheReadPerMTok: cacheRead, cacheWritePerMTok: input * 1.25 });

const ANTHROPIC: Record<string, ListPrice> = {
  "claude-fable-5-2": claude(8, 40, 0.2),
  "claude-mythos-5-2": claude(8, 40, 0.2),
  "claude-fable-5-1": claude(10, 50, 0.25),
  "claude-mythos-5-1": claude(10, 50, 0.25),
  "claude-fable-5": claude(10, 50, 1),
  "claude-mythos-5": claude(10, 50, 1),
  "claude-opus-5-5": claude(4, 20, 0.2),
  "claude-opus-5": claude(5, 25, 0.5),
  "claude-opus-4-8": claude(5, 25, 0.5),
  "claude-opus-4-7": claude(5, 25, 0.5),
  "claude-opus-4-6": claude(5, 25, 0.5),
  "claude-opus-4-5": claude(5, 25, 0.5),
  "claude-sonnet-5-5": claude(2, 10, 0.1),
  "claude-sonnet-5": claude(2, 10, 0.2),
  "claude-sonnet-4-6": claude(3, 15, 0.3),
  "claude-sonnet-4-5": claude(3, 15, 0.3),
  // Priced by prompt length: a call whose prompt is over 100,000 tokens pays the higher prices throughout.
  "claude-haiku-5-5": { ...claude(0.1, 0.5, 0.01), long: { aboveInputTokens: 100_000, ...claude(0.5, 2.5, 0.05) } },
  "claude-haiku-4-5": claude(1, 5, 0.1),
};

/**
 * OpenAI, standard tier: input, cached input, output. No cached price means the
 * model has no cached-input discount. The long-context prices, where a model
 * has them, apply to calls with more than 272,000 input tokens.
 */
const gpt = (input: number, cached: number | undefined, output: number, long?: [input: number, cached: number, output: number]): ListPrice => ({
  inputPerMTok: input,
  outputPerMTok: output,
  ...(cached !== undefined ? { cacheReadPerMTok: cached } : {}),
  ...(long ? { long: { aboveInputTokens: 272_000, inputPerMTok: long[0], cacheReadPerMTok: long[1], outputPerMTok: long[2] } } : {}),
});

/**
 * GPT-5.6 and later charge for input they write to the prompt cache: 1.25 times
 * the input price at the 30-minute lifetime, which is the default and what
 * Botyard's calls get (they set no lifetime; the 12-hour one is 2.5 times). It
 * is the "30m write" column of the price table, and the same factor in the
 * long-context prices. Earlier models have no charge for writing.
 */
const writes = (price: ListPrice): ListPrice => ({
  ...price,
  cacheWritePerMTok: price.inputPerMTok * 1.25,
  ...(price.long ? { long: { ...price.long, cacheWritePerMTok: price.long.inputPerMTok * 1.25 } } : {}),
});

const OPENAI: Record<string, ListPrice> = {
  "gpt-6.2-astra": writes(gpt(8, 0.4, 40, [16, 0.8, 60])),
  "gpt-6.2-sol": writes(gpt(2, 0.1, 10, [4, 0.2, 15])),
  "gpt-6.1-sol": writes(gpt(2, 0.1, 10, [4, 0.2, 15])),
  "gpt-6.1-terra": writes(gpt(1, 0.05, 5, [2, 0.1, 7.5])),
  "gpt-6-astra": writes(gpt(10, 1, 50, [20, 2, 75])),
  "gpt-6-sol": writes(gpt(2, 0.2, 10, [4, 0.4, 15])),
  "gpt-6-luna": writes(gpt(0.1, 0.01, 0.5, [0.2, 0.02, 0.75])),
  "gpt-5.6-sol": writes(gpt(4, 0.4, 20, [8, 0.8, 30])),
  "gpt-5.6-terra": writes(gpt(2, 0.2, 12, [4, 0.4, 18])),
  "gpt-5.6-luna": writes(gpt(0.2, 0.02, 1.2, [0.4, 0.04, 1.8])),
  "gpt-5.5": gpt(5, 0.5, 30, [10, 1, 45]),
  "gpt-5.5-pro": { ...gpt(30, undefined, 180), long: { aboveInputTokens: 272_000, inputPerMTok: 60, outputPerMTok: 270 } },
  "gpt-5.4": gpt(2.5, 0.25, 15, [5, 0.5, 22.5]),
  "gpt-5.4-pro": { ...gpt(30, undefined, 180), long: { aboveInputTokens: 272_000, inputPerMTok: 60, outputPerMTok: 270 } },
  "gpt-5.4-mini": gpt(0.75, 0.075, 4.5),
  "gpt-5.4-nano": gpt(0.2, 0.02, 1.25),
  "gpt-5.3-codex": gpt(1.75, 0.175, 14),
  "gpt-5.2": gpt(1.75, 0.175, 14),
  "gpt-5.2-pro": gpt(21, undefined, 168),
  "gpt-5.1": gpt(1.25, 0.125, 10),
  "gpt-5": gpt(1.25, 0.125, 10),
  "gpt-5-mini": gpt(0.25, 0.025, 2),
  "gpt-5-nano": gpt(0.05, 0.005, 0.4),
  "gpt-5-pro": gpt(15, undefined, 120),
  "gpt-4.1": gpt(2, 0.5, 8),
  "gpt-4.1-mini": gpt(0.4, 0.1, 1.6),
  "gpt-4o": gpt(2.5, 1.25, 10),
  "gpt-4o-mini": gpt(0.15, 0.075, 0.6),
  "o3": gpt(2, 0.5, 8),
  "o3-pro": gpt(20, undefined, 80),
};

// https://subq.ai/pricing (standard rates, excluding temporary discounts).
export const SUBQ_PRICES_AS_OF = "2026-12-29";
const savant: ListPrice = { inputPerMTok: 0.1, cacheReadPerMTok: 0.01, outputPerMTok: 0.5 };
const snap: ListPrice = { inputPerMTok: 0.04, outputPerMTok: 0 };
const SUBQ: Record<string, ListPrice> = {
  "subq-savant-1.4": savant, "subq-savant-1.5": savant, "subq-savant-latest": savant,
  "subq-snap-1.3": snap, "subq-snap-latest": snap,
};

const TABLES: Partial<Record<ProviderKind, Record<string, ListPrice>>> = { anthropic: ANTHROPIC, openai: OPENAI, subq: SUBQ };

/**
 * The published price of a model at a provider of this kind, or undefined
 * when there is none to go by. A dated snapshot (`claude-opus-4-5-20251101`,
 * `gpt-5.4-mini-2026-03-17`) or a `-latest` alias is priced as its model; any
 * other name must match exactly, so a variant is never priced as its namesake.
 */
export function listPrice(kind: ProviderKind | undefined, model: string): ListPrice | undefined {
  const table = kind ? TABLES[kind] : undefined;
  if (!table) return undefined;
  const name = model.trim().toLowerCase();
  const plain = name.replace(/-latest$/, "").replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, "");
  return Object.hasOwn(table, name) ? table[name] : Object.hasOwn(table, plain) ? table[plain] : undefined;
}

/**
 * The price a call is charged at when it comes without a cost: its profile's
 * own price, else the provider's published one, else none. A profile can be
 * edited to name another model after a call was made, and its price is then
 * not that call's, so the profile only counts while it still names the model
 * the call went to.
 */
export function callPrice(
  chosen: { provider: string; model: string },
  profile: Pick<ModelProfile, "provider" | "model" | "price"> | undefined,
  kind: ProviderKind | undefined,
): ListPrice | undefined {
  const own = profile && profile.provider === chosen.provider && profile.model === chosen.model ? profile.price : undefined;
  return own ?? listPrice(kind, chosen.model);
}

export interface TokenCounts {
  /** All input tokens, including the ones read from or written to the provider's cache. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/**
 * What a call costs at a price, in US dollars. Input read from the provider's
 * cache and input written to it have their own rates; each falls back to the
 * plain input rate when the price has none. A price with a long-prompt tier
 * charges the whole call at that tier once the prompt is past its size.
 */
export function tokenCharge(price: ListPrice, tokens: TokenCounts): number {
  const rate: TokenPrice = price.long && tokens.input > price.long.aboveInputTokens ? price.long : price;
  const fresh = Math.max(0, tokens.input - tokens.cacheRead - tokens.cacheWrite);
  return (fresh * rate.inputPerMTok
    + tokens.cacheRead * (rate.cacheReadPerMTok ?? rate.inputPerMTok)
    + tokens.cacheWrite * (rate.cacheWritePerMTok ?? rate.inputPerMTok)
    + tokens.output * rate.outputPerMTok) / 1_000_000;
}
