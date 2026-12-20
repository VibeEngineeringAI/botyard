import { Rng } from "./rng.ts";

/**
 * A model-based property: random sequences of commands run against a fresh world, with the
 * invariant checked after every step. A world is whatever the test needs: the system under test,
 * a model of what it should have done, and handles for injecting faults.
 *
 * Commands must be plain data (they are printed and replayed), and generation must depend only on
 * the world and the generator, so the same seed always produces the same run.
 */
export interface Spec<W, C> {
  /** Builds a fresh world. Called for every run and every shrinking attempt. */
  setup(rng: Rng): Promise<W> | W;
  /** The next command for this state, or undefined to end the run early. */
  generate(world: W, rng: Rng): C | undefined;
  run(world: W, command: C): Promise<void> | void;
  /** Whether a command may run in this state. Replays while shrinking skip commands that are no longer valid. */
  valid?(world: W, command: C): boolean;
  /** Throws when the world is in a state that must never happen. Runs after every step. */
  invariant?(world: W): Promise<void> | void;
  teardown?(world: W): Promise<void> | void;
  /** Simpler variants of one command, tried while shrinking. */
  shrink?(command: C): C[];
  show?(command: C): string;
}

export interface CheckOptions {
  /** Base seed for the runs. SIMTEST_BASE_SEED overrides it ("random" picks one). */
  seed?: number;
  /** Number of random runs. SIMTEST_RUNS overrides it. */
  runs?: number;
  /** Commands per run. SIMTEST_STEPS overrides it. */
  steps?: number;
  /** Real-time limit per step, setup or teardown, so a hung step fails instead of stalling the suite. 0 turns it off. */
  stepTimeoutMs?: number;
  /** Most replays spent shrinking a failure. */
  shrinkAttempts?: number;
  /** Whether a failure found while shrinking is the same failure. Defaults to the same error type and first line, ignoring numbers. */
  sameFailure?(original: unknown, candidate: unknown): boolean;
}

export class StepTimeout extends Error {
  constructor(what: string, ms: number) {
    super(`${what} did not finish within ${ms} ms`);
    this.name = "StepTimeout";
  }
}

export class PropertyFailure<C = unknown> extends Error {
  /** The seed of the failing run; SIMTEST_SEED=<seed> repeats it. */
  readonly seed: number;
  /** Every command of the failing run, up to the failure. */
  readonly commands: C[];
  /** The shortest sequence found that still fails the same way. */
  readonly shrunk: C[];
  constructor(message: string, seed: number, commands: C[], shrunk: C[], cause: unknown) {
    super(message, { cause });
    this.name = "PropertyFailure";
    this.seed = seed;
    this.commands = commands;
    this.shrunk = shrunk;
  }
}

interface Outcome<C> {
  ran: C[];
  failed: boolean;
  error?: unknown;
}

function readEnv(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

function envInt(name: string): number | undefined {
  const raw = readEnv(name)?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer, not ${JSON.stringify(raw)}`);
  return value;
}

function isPromiseLike<T>(value: Promise<T> | T): value is Promise<T> {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof (value as PromiseLike<T>).then === "function";
}

function withTimeout<T>(work: Promise<T> | T, ms: number, what: string): Promise<T> {
  if (Number.isNaN(ms)) throw new RangeError("stepTimeoutMs must be a non-negative number");
  if (ms <= 0 || ms === Infinity || !isPromiseLike(work)) return Promise.resolve(work);
  const delay = Math.min(ms, 0x7fffffff);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new StepTimeout(what, ms)), delay);
    Promise.resolve(work).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function normalizeText(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "#")
    .replace(/\b0x[0-9a-f]+\b/gi, "#")
    .replace(/(?<![a-z0-9])(?=[0-9a-f]*\d)[0-9a-f]{6,}(?![a-z0-9])/gi, "#")
    .replace(/\d+/g, "#");
}

function describeNonError(error: unknown): string {
  if (error !== null && typeof error === "object") {
    try {
      const json = JSON.stringify(error);
      if (json !== undefined) return json;
    } catch {
      // Fall back to String() for circular or non-serializable values.
    }
  }
  return String(error);
}

function signature(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const code =
    error instanceof Error && "code" in error && (typeof error.code === "string" || typeof error.code === "number")
      ? `[${error.code}] `
      : "";
  const message = error instanceof Error ? error.message : describeNonError(error);
  return `${name}: ${code}${normalizeText(message.split("\n")[0] ?? "")}`;
}

function defaultSame(original: unknown, candidate: unknown) {
  return signature(original) === signature(candidate);
}

function planKey<C>(plan: C[]): string | undefined {
  try {
    return JSON.stringify(plan, (_k, value: unknown) => {
      if (typeof value === "bigint") return `bigint:${value}`;
      if (value === undefined) return "__simtest_undefined__";
      if (typeof value === "number" && !Number.isFinite(value)) return `number:${value}`;
      if (value instanceof Uint8Array) return `bytes:${Array.from(value).join(",")}`;
      return value;
    });
  } catch {
    return undefined;
  }
}

/**
 * One run. With `plan`, replays those commands (skipping invalid ones) instead of generating.
 * Returns the commands that actually ran, up to and including the failing one.
 */
async function execute<W, C>(spec: Spec<W, C>, seed: number, steps: number, timeoutMs: number, plan?: C[]): Promise<Outcome<C>> {
  const root = new Rng(seed);
  const setupRng = root.fork();
  const commandRng = root.fork();
  const ran: C[] = [];
  let world: W;
  let setupWork: Promise<W> | W | undefined;
  let setupCompleted = false;
  try {
    setupWork = spec.setup(setupRng);
    world = await withTimeout(setupWork, timeoutMs, "setup");
    setupCompleted = true;
  } catch (error) {
    if (!setupCompleted && setupWork !== undefined && isPromiseLike(setupWork)) {
      Promise.resolve(setupWork).then(
        (lateWorld) => Promise.resolve(spec.teardown?.(lateWorld)).catch(() => {}),
        () => {},
      );
    }
    return { ran, failed: true, error };
  }
  let failed = false;
  let error: unknown;
  try {
    await withTimeout(spec.invariant?.(world), timeoutMs, "the invariant before step 1");
    const total = plan ? plan.length : steps;
    for (let i = 0; i < total; i++) {
      let command: C | undefined;
      if (plan) {
        command = plan[i]!;
        if (spec.valid && !spec.valid(world, command)) continue;
      } else {
        command = spec.generate(world, commandRng);
        if (command === undefined) break;
      }
      ran.push(command);
      const label = `step ${ran.length} (${show(spec, command)})`;
      await withTimeout(spec.run(world, command), timeoutMs, label);
      await withTimeout(spec.invariant?.(world), timeoutMs, `the invariant after ${label}`);
    }
  } catch (caught) {
    failed = true;
    error = caught;
  }
  try {
    await withTimeout(spec.teardown?.(world), timeoutMs, "teardown");
  } catch (caught) {
    if (!failed) {
      failed = true;
      error = caught;
    }
  }
  return { ran, failed, error };
}

function show<W, C>(spec: Spec<W, C>, command: C): string {
  return spec.show ? spec.show(command) : JSON.stringify(command);
}

async function shrink<W, C>(spec: Spec<W, C>, seed: number, timeoutMs: number, failing: Outcome<C>, options: CheckOptions) {
  const same = options.sameFailure ?? defaultSame;
  let best = failing;
  let bestKey = planKey(best.ran);
  const seen = new Set<string>();
  if (bestKey !== undefined) seen.add(bestKey);
  let attempts = 0;
  const budget = options.shrinkAttempts ?? 300;
  const attempt = async (plan: C[]) => {
    if (attempts >= budget) return false;
    const key = planKey(plan);
    if (key !== undefined && seen.has(key)) return false;
    if (key !== undefined) seen.add(key);
    attempts++;
    const outcome = await execute(spec, seed, 0, timeoutMs, plan);
    if (!outcome.failed || !same(failing.error, outcome.error)) return false;
    const ranKey = planKey(outcome.ran);
    if (ranKey !== undefined && ranKey === bestKey) return false;
    if (ranKey !== undefined) seen.add(ranKey);
    best = outcome;
    bestKey = ranKey;
    return true;
  };
  let improved = true;
  while (improved && attempts < budget) {
    improved = false;
    // Remove chunks, largest first.
    for (let size = Math.max(1, Math.floor(best.ran.length / 2)); size >= 1 && attempts < budget; size = Math.floor(size / 2)) {
      for (let start = 0; start < best.ran.length && attempts < budget;) {
        const candidate = [...best.ran.slice(0, start), ...best.ran.slice(start + size)];
        if (await attempt(candidate)) improved = true;
        else start += size;
      }
    }
    // Simplify single commands.
    if (spec.shrink) {
      for (let i = 0; i < best.ran.length && attempts < budget; i++) {
        for (const simpler of spec.shrink(best.ran[i]!)) {
          if (attempts >= budget) break;
          if (Object.is(simpler, best.ran[i])) continue;
          const candidate = [...best.ran];
          candidate[i] = simpler;
          if (await attempt(candidate)) {
            improved = true;
            break;
          }
        }
      }
    }
  }
  return { best, attempts };
}

/** Runs the property and throws a PropertyFailure with the shortest failing sequence it finds. */
export async function check<W, C>(spec: Spec<W, C>, options: CheckOptions = {}): Promise<void> {
  const timeoutMs = options.stepTimeoutMs ?? 5000;
  if (Number.isNaN(timeoutMs)) throw new RangeError("stepTimeoutMs must be a non-negative number");
  const steps = envInt("SIMTEST_STEPS") ?? options.steps ?? 30;
  const only = envInt("SIMTEST_SEED");
  let seeds: number[];
  if (only !== undefined) {
    seeds = [only];
  } else {
    const rawBase = readEnv("SIMTEST_BASE_SEED")?.trim();
    const base = rawBase === "random" ? Date.now() >>> 0 : (envInt("SIMTEST_BASE_SEED") ?? options.seed ?? 0x5eed);
    const runs = envInt("SIMTEST_RUNS") ?? options.runs ?? 50;
    const rng = new Rng(base);
    seeds = Array.from({ length: runs }, () => rng.next());
  }
  for (const [index, seed] of seeds.entries()) {
    const outcome = await execute(spec, seed, steps, timeoutMs);
    if (!outcome.failed) continue;
    const { best, attempts } = await shrink(spec, seed, timeoutMs, outcome, options);
    const lines = best.ran.map((command, i) => `  ${i + 1}. ${show(spec, command)}`);
    const firstLine = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    throw new PropertyFailure(
      [
        `Property failed on run ${index + 1} of ${seeds.length} after ${outcome.ran.length} steps.`,
        `  ${firstLine(best.error)}`,
        `Shortest failing sequence (${best.ran.length} steps, ${attempts} shrink replays):`,
        ...lines,
        `Reproduce this run with SIMTEST_SEED=${seed}.`,
      ].join("\n"),
      seed,
      outcome.ran,
      best.ran,
      best.error,
    );
  }
}

/** Replays a fixed sequence, e.g. a shrunk failure pinned as a regression test. Throws what the run threw. */
export async function replay<W, C>(spec: Spec<W, C>, commands: C[], options: { seed?: number; stepTimeoutMs?: number } = {}): Promise<C[]> {
  const timeoutMs = options.stepTimeoutMs ?? 5000;
  if (Number.isNaN(timeoutMs)) throw new RangeError("stepTimeoutMs must be a non-negative number");
  const outcome = await execute(spec, options.seed ?? 0, 0, timeoutMs, commands);
  if (outcome.failed) throw outcome.error;
  return outcome.ran;
}
