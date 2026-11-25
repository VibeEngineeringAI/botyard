import { keys } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { HttpError } from "../../context.ts";
import { incrementCounter, tooMany } from "../../lib/ratelimit.ts";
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

/**
 * Sign-in limits, per 15-minute window.
 *
 * - One email from one address: 10 attempts, then that pair is locked for the
 *   rest of the window. A person mistyping needs a handful; ten leaves room and
 *   still makes guessing from one place hopeless. Locking the pair, not the
 *   email, means someone hammering an account cannot lock its owner out.
 * - One address, all emails: 100 attempts, for offices behind one NAT.
 * - One email, all addresses: past 50 attempts the account is under attack
 *   from several places. Nothing is locked; addresses that have already failed
 *   on it get one attempt a minute, so a distributed guesser slows to a crawl
 *   while the owner, signing in from an address that has not been failing,
 *   gets straight in.
 */
export const LOGIN_PAIR_LIMIT = 10;
export const LOGIN_ADDRESS_LIMIT = 100;
export const LOGIN_EMAIL_CEILING = 50;
export const COOL_OFF_MS = 60_000;

const keyFor = (limit: Pick<Limit, "kind" | "value">, window: number) => `${limit.kind}#${sha256(limit.value)}#${window}`;

/** Counts one attempt against every counter and returns the new counts, in order. */
async function count(ctx: AppContext, limits: Pick<Limit, "kind" | "value">[], windowMs = WINDOW_MS): Promise<number[]> {
  const window = Math.floor(ctx.now() / windowMs);
  const expiresAt = (window + 1) * windowMs;
  const counts: number[] = [];
  for (const limit of limits) counts.push(await incrementCounter(ctx, keys.authThrottle, keyFor(limit, window), expiresAt));
  return counts;
}

function locked(ctx: AppContext, windowMs = WINDOW_MS, message?: string): HttpError {
  const now = ctx.now();
  const end = (Math.floor(now / windowMs) + 1) * windowMs;
  const seconds = Math.ceil((end - now) / 1000);
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return tooMany("too_many_attempts", message ?? `Too many sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, seconds);
}

/** Counts one attempt against every limit; answers 429 when any is exceeded. */
export async function countAttempt(ctx: AppContext, limits: Limit[]): Promise<void> {
  const counts = await count(ctx, limits);
  if (counts.some((value, i) => value > limits[i]!.max)) throw locked(ctx);
}

const pairOf = (email: string, address: string) => `${email}\n${address}`;

/** Counts a password attempt for an email from an address, applying the limits above. */
export async function countPasswordAttempt(ctx: AppContext, email: string, address: string): Promise<void> {
  const [pair, fromAddress, forEmail] = await count(ctx, [
    { kind: "login-pair", value: pairOf(email, address) },
    { kind: "login-ip", value: address },
    { kind: "login-email", value: email },
  ]);
  if (pair! > LOGIN_PAIR_LIMIT || fromAddress! > LOGIN_ADDRESS_LIMIT) throw locked(ctx);
  // `pair > 1`: this address has already tried this email in the window without succeeding.
  if (forEmail! > LOGIN_EMAIL_CEILING && pair! > 1) {
    const [recent] = await count(ctx, [{ kind: "login-cool", value: pairOf(email, address) }], COOL_OFF_MS);
    if (recent! > 1) {
      const now = ctx.now();
      const seconds = Math.ceil(((Math.floor(now / COOL_OFF_MS) + 1) * COOL_OFF_MS - now) / 1000);
      throw tooMany("too_many_attempts", `This account has had many failed sign-ins. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`, seconds);
    }
  }
}

/** Forgets an address's attempts on an email after it signed in. The email's own count stays: it measures an attack. */
export async function resetPasswordAttempts(ctx: AppContext, email: string, address: string): Promise<void> {
  await ctx.docs.delete(keys.authThrottle, keyFor({ kind: "login-pair", value: pairOf(email, address) }, Math.floor(ctx.now() / WINDOW_MS)));
}
