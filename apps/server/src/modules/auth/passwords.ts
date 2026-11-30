import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { HttpError } from "../../context.ts";

/** scrypt cost (OWASP's minimum). 2^17 with r=8 takes 128 MiB and a few hundred milliseconds. */
export const DEFAULT_COST = 2 ** 17;
const BLOCK_SIZE = 8;
const PARALLELISM = 1;
const KEY_LENGTH = 32;
// Upper bounds on parameters read back from storage, so a tampered hash cannot make verification hang or exhaust memory.
const MAX_COST = 2 ** 20;
const MAX_MEMORY = 256 * 1024 * 1024;

/**
 * At most this many hashes are computed at once (each holds 128 MiB at the
 * default cost), so a burst of sign-ins queues instead of exhausting memory.
 * scrypt runs on libuv's thread pool (4 threads unless UV_THREADPOOL_SIZE says
 * otherwise), which file reads and DNS lookups share: two leaves them room.
 * Beyond MAX_WAITING queued requests, sign-in answers 503.
 */
export const DEFAULT_CONCURRENT_HASHES = 2;
const MAX_WAITING = 200;
let maxConcurrent = DEFAULT_CONCURRENT_HASHES;
let running = 0;
const waiting: (() => void)[] = [];

/** Reads BOTYARD_PASSWORD_HASH_CONCURRENCY. The limit is per process. */
export function configureHashing(env: Record<string, string | undefined>): void {
  const raw = env.BOTYARD_PASSWORD_HASH_CONCURRENCY;
  if (raw === undefined || raw === "") {
    maxConcurrent = DEFAULT_CONCURRENT_HASHES;
    return;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 64) throw new Error("BOTYARD_PASSWORD_HASH_CONCURRENCY must be a whole number from 1 to 64.");
  maxConcurrent = value;
}

async function bounded<T>(work: () => Promise<T>): Promise<T> {
  if (running >= maxConcurrent) {
    if (waiting.length >= MAX_WAITING) {
      const error = new HttpError(503, "busy", "The server is busy signing people in. Try again in a moment.");
      (error as HttpError & { retryAfter?: number }).retryAfter = 5;
      throw error;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    running++;
  }
  try {
    return await work();
  } finally {
    // Hand the slot straight to the next waiter, or give it back.
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/** Hashes running right now, for tests. */
export const hashesRunning = () => running;

function scrypt(password: string, salt: Buffer, length: number, options: ScryptOptions): Promise<Buffer> {
  return bounded(() => new Promise((resolve, reject) =>
    scryptCallback(password.normalize("NFKC"), salt, length, options, (error, key) => (error ? reject(error) : resolve(key))),
  ));
}

// scrypt needs 128 * N * r bytes; Node also counts a little overhead against maxmem.
const memoryFor = (N: number, r: number) => 128 * N * r + 32 * 1024 * 1024;

/** `scrypt$N=<cost>,r=<block size>,p=<parallelism>$<salt base64url>$<key base64url>` */
export async function hashPassword(password: string, cost = DEFAULT_COST): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH, { N: cost, r: BLOCK_SIZE, p: PARALLELISM, maxmem: memoryFor(cost, BLOCK_SIZE) });
  return `scrypt$N=${cost},r=${BLOCK_SIZE},p=${PARALLELISM}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/** Constant-time check of a password against a stored hash. A malformed hash never matches. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const match = /^scrypt\$N=(\d+),r=(\d+),p=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(stored);
  if (!match) return false;
  const [N, r, p] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (N < 2 || N > MAX_COST || (N & (N - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 16 || 128 * N * r > MAX_MEMORY) return false;
  const salt = Buffer.from(match[4]!, "base64url");
  const expected = Buffer.from(match[5]!, "base64url");
  if (expected.length < 16 || expected.length > 128) return false;
  const actual = await scrypt(password, salt, expected.length, { N, r, p, maxmem: memoryFor(N, r) });
  return timingSafeEqual(actual, expected);
}

/** Whether a stored hash was made with weaker parameters than `cost`, so it should be replaced at the next sign-in. */
export function needsRehash(stored: string, cost = DEFAULT_COST): boolean {
  const match = /^scrypt\$N=(\d+),r=(\d+),p=(\d+)\$/.exec(stored);
  if (!match) return false;
  return Number(match[1]) < cost || Number(match[2]) < BLOCK_SIZE || Number(match[3]) < PARALLELISM;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export { secretEquals } from "../../lib/security.ts";

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
