import { ConditionFailedError, keys } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { HttpError } from "../../context.ts";
import { sha256 } from "./passwords.ts";

/**
 * Fixed-window attempt counters in expiring documents, so every server process
 * sharing the store enforces the same limits. Each attempt is counted with a
 * conditional write BEFORE the password is checked, so parallel guesses cannot
 * all slip under the limit.
 */
export interface Limit {
  kind: string;
  value: string;
  max: number;
}

export const WINDOW_MS = 15 * 60_000;

async function increment(ctx: AppContext, sk: string, expiresAt: number): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    const doc = await ctx.docs.get<{ count: number }>(keys.authThrottle, sk);
    const count = (doc?.data.count ?? 0) + 1;
    try {
      await ctx.docs.put(keys.authThrottle, sk, { count }, { condition: doc ? { version: doc.version } : "absent", expiresAt });
      return count;
    } catch (error) {
      if (!(error instanceof ConditionFailedError) || attempt >= 20) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 2 ** Math.min(attempt, 6)));
    }
  }
}

const keyFor = (limit: Pick<Limit, "kind" | "value">, window: number) => `${limit.kind}#${sha256(limit.value)}#${window}`;

/** Counts one attempt against every limit; answers 429 when any is exceeded. */
export async function countAttempt(ctx: AppContext, limits: Limit[]): Promise<void> {
  const now = ctx.now();
  const window = Math.floor(now / WINDOW_MS);
  const expiresAt = (window + 1) * WINDOW_MS;
  let exceeded = false;
  for (const limit of limits) {
    if ((await increment(ctx, keyFor(limit, window), expiresAt)) > limit.max) exceeded = true;
  }
  if (exceeded) {
    const minutes = Math.max(1, Math.ceil((expiresAt - now) / 60_000));
    const error = new HttpError(429, "too_many_attempts", `Too many sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
    (error as HttpError & { retryAfter?: number }).retryAfter = Math.ceil((expiresAt - now) / 1000);
    throw error;
  }
}

/** Clears a counter after a successful sign-in (used for the per-email limit only). */
export async function resetAttempts(ctx: AppContext, limit: Pick<Limit, "kind" | "value">): Promise<void> {
  await ctx.docs.delete(keys.authThrottle, keyFor(limit, Math.floor(ctx.now() / WINDOW_MS)));
}
