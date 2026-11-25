/**
 * Fixed-window counters in expiring documents, so every server process that
 * shares the store enforces the same limits. Each hit is a conditional write,
 * so parallel requests cannot all slip under a limit.
 */
import { ConditionFailedError } from "@botyard/core";
import { HttpError, type AppContext } from "../context.ts";

/** Adds one to a counter document and returns the new count. */
export async function incrementCounter(ctx: AppContext, pk: string, sk: string, expiresAt: number): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    const doc = await ctx.docs.get<{ count: number }>(pk, sk);
    const count = (doc?.data.count ?? 0) + 1;
    try {
      await ctx.docs.put(pk, sk, { count }, { condition: doc ? { version: doc.version } : "absent", expiresAt });
      return count;
    } catch (error) {
      if (!(error instanceof ConditionFailedError) || attempt >= 20) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 2 ** Math.min(attempt, 6)));
    }
  }
}

/** A 429 that tells the client when to come back (app.ts turns `retryAfter` into the Retry-After header). */
export function tooMany(code: string, message: string, retryAfterSeconds: number): HttpError {
  const error = new HttpError(429, code, message);
  (error as HttpError & { retryAfter?: number }).retryAfter = Math.max(1, Math.ceil(retryAfterSeconds));
  return error;
}

export interface Rate {
  /** Sort-key prefix of the counter, unique per thing limited (no `#` needed at the end). */
  key: string;
  max: number;
}

/**
 * Counts one hit against every rate in partition `pk` for the current window
 * of `windowMs`, and throws a 429 when any is over its maximum.
 */
export async function limitRate(ctx: AppContext, pk: string, rates: Rate[], windowMs: number, error: (retryAfterSeconds: number) => HttpError): Promise<void> {
  const now = ctx.now();
  const window = Math.floor(now / windowMs);
  const expiresAt = (window + 1) * windowMs;
  let exceeded = false;
  for (const rate of rates) {
    if ((await incrementCounter(ctx, pk, `${rate.key}#${window}`, expiresAt)) > rate.max) exceeded = true;
  }
  if (exceeded) {
    const thrown = error((expiresAt - now) / 1000);
    (thrown as HttpError & { retryAfter?: number }).retryAfter ??= Math.max(1, Math.ceil((expiresAt - now) / 1000));
    throw thrown;
  }
}
