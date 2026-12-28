/**
 * What is left to spend at a provider.
 *
 * OpenRouter tells: a key can ask for the limit that applies to it, and some keys for the account's credit.
 * OpenAI and Anthropic tell a key neither, only an organization-wide admin key, which is too much to store
 * for a figure on a page. For those an admin enters a monthly budget and it is compared with recorded usage.
 */
import type { Doc, Provider, ProviderBalance } from "@botyard/core";
import { z } from "zod";
import { need, type AppContext } from "../../context.ts";
import { readCapped } from "../../lib/fetch.ts";
import { secretAad } from "../../lib/secret-rotation.ts";

const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;
/** Several admins with the page open, or one going back and forth, ask OpenRouter once a minute. */
const CACHE_MS = 60_000;

const resets = z.enum(["daily", "weekly", "monthly"]).nullable().catch(null);
const keyReply = z.object({
  data: z.object({
    limit: z.number().nullish(),
    limit_remaining: z.number().nullish(),
    limit_reset: resets,
    /** The budget that blocks requests first, of every one that applies to the key. Null when nothing does. */
    effective_budget: z.object({ limit_usd: z.number(), remaining_usd: z.number(), reset_interval: resets }).nullish(),
  }),
});
const creditsReply = z.object({ data: z.object({ total_credits: z.number(), total_usage: z.number() }) });

type Reported = Pick<ProviderBalance, "limit" | "creditUsd" | "problem">;

function limitOf({ data }: z.infer<typeof keyReply>): NonNullable<ProviderBalance["limit"]> | null {
  const budget = data.effective_budget;
  if (budget) return { limitUsd: budget.limit_usd, remainingUsd: budget.remaining_usd, resets: budget.reset_interval };
  if (data.limit == null || data.limit_remaining == null) return null;
  return { limitUsd: data.limit, remainingUsd: data.limit_remaining, resets: data.limit_reset };
}

async function openRouter(ctx: AppContext, provider: Provider, defaultUrl: string): Promise<Reported> {
  if (!provider.apiKeyEnc) return {};
  const key = ctx.secrets.decrypt(provider.apiKeyEnc, { aad: secretAad.provider(provider.id), allowUnbound: true });
  const signal = AbortSignal.timeout(TIMEOUT_MS);

  /** The parsed answer, or the HTTP status of a refusal. Null when there was no usable answer: a fetch error can echo credentials, so it goes no further. */
  async function ask<T>(path: string, schema: z.ZodType<T>): Promise<T | number | null> {
    const url = new URL(provider.baseUrl ?? defaultUrl);
    url.pathname = url.pathname.replace(/\/+$/, "") + path;
    const headers = new Headers(provider.headers);
    headers.set("Authorization", `Bearer ${key}`);
    try {
      const response = await fetch(url, { headers, signal, redirect: "manual" });
      if (!response.ok) {
        await response.body?.cancel();
        return response.status;
      }
      return schema.safeParse(JSON.parse(await readCapped(response, MAX_BYTES, signal))).data ?? null;
    } catch {
      return null;
    }
  }

  const [limit, credits] = await Promise.all([ask("/key", keyReply), ask("/credits", creditsReply)]);
  if (limit === 401) return { problem: "OpenRouter rejected the API key." };
  const read: Reported = {};
  if (limit !== null && typeof limit !== "number") read.limit = limitOf(limit);
  if (credits === 401 || credits === 403) read.creditUsd = null;
  else if (credits !== null && typeof credits !== "number") read.creditUsd = credits.data.total_credits - credits.data.total_usage;

  const missing = [...(read.limit === undefined ? ["the key's limit"] : []), ...(read.creditUsd === undefined ? ["the account's credit"] : [])];
  if (missing.length) read.problem = `Could not read ${missing.join(" or ")} from OpenRouter.`;
  return read;
}

export function balanceReader(ctx: AppContext, openRouterUrl: string) {
  const reports = new Map<string, { version: number; until: number; value: Promise<Reported> }>();

  function reported(doc: Doc<Provider>): Promise<Reported> {
    const { id } = doc.data;
    const known = reports.get(id);
    if (known && known.version === doc.version && ctx.now() < known.until) return known.value;
    const entry = { version: doc.version, until: ctx.now() + CACHE_MS, value: openRouter(ctx, doc.data, openRouterUrl) };
    reports.set(id, entry);
    const forget = () => {
      if (reports.get(id) === entry) reports.delete(id);
    };
    // Only a complete answer is kept, so asking again after a problem asks OpenRouter again.
    entry.value.then((value) => {
      if (value.problem) forget();
    }, forget);
    return entry.value;
  }

  return {
    async read(doc: Doc<Provider>): Promise<ProviderBalance> {
      const { id, kind, monthlyBudgetUsd } = doc.data;
      if (kind === "openrouter") return reported(doc);
      if (monthlyBudgetUsd === undefined) return {};
      const spent = await need(ctx, "usage").providerThisMonth(id);
      return { budget: { limitUsd: monthlyBudgetUsd, spentUsd: spent.costUsd, unpricedRequests: spent.unpricedRequests } };
    },
    forget(id: string) {
      reports.delete(id);
    },
  };
}
