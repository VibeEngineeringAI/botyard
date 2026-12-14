/**
 * Seeded randomized ("simulation") tests: random sequences of operations and faults, replayable from a seed.
 * A failing run reports its seed; set the matching env vars to replay or widen it.
 * Test-only: production code never imports this.
 */

/** Small seeded generator (mulberry32): returns floats in [0, 1). */
export function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** An integer in [0, n). */
export function pickInt(random: () => number, n: number): number {
  return Math.floor(random() * n);
}

/** One element of a non-empty array. */
export function pickOne<T>(random: () => number, items: readonly T[]): T {
  return items[pickInt(random, items.length)]!;
}

/**
 * Seed, run and step counts for one randomized test, read from `<PREFIX>_SEED`, `<PREFIX>_RUNS` and `<PREFIX>_STEPS`
 * so a failure can be replayed (same seed, one run) or widened (more runs and steps) without editing the test.
 * Defaults keep the default suite fast.
 */
export function simulationParams(prefix: string, defaults: { runs: number; steps: number }) {
  const env = process.env;
  return {
    seed: Number(env[`${prefix}_SEED`] ?? 1),
    runs: Number(env[`${prefix}_RUNS`] ?? defaults.runs),
    steps: Number(env[`${prefix}_STEPS`] ?? defaults.steps),
  };
}

/** Runs `body` once per seed and prefixes any failure with the seed and the env vars that replay it. */
export async function forEachSeed(
  prefix: string,
  params: { seed: number; runs: number },
  body: (seed: number, random: () => number) => Promise<void> | void,
): Promise<void> {
  for (let run = 0; run < params.runs; run++) {
    const seed = params.seed + run;
    try {
      await body(seed, rng(seed));
    } catch (error) {
      const replay = `${prefix}_SEED=${seed} ${prefix}_RUNS=1`;
      if (error instanceof Error) {
        error.message = `[seed ${seed}; replay with ${replay}] ${error.message}`;
        throw error;
      }
      throw new Error(`[seed ${seed}; replay with ${replay}] ${String(error)}`);
    }
  }
}
