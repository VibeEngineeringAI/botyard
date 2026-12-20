import { describe, expect, it } from "vitest";
import { check, PropertyFailure, replay, Rng, StepTimeout, type Spec } from "./index.ts";

// A toy key-value cache with a planted bug: a delete followed by two writes to the same key
// leaves the cache serving the first of those writes. The property compares it to a plain map.
type Cmd = { op: "put"; key: string; value: number } | { op: "delete"; key: string } | { op: "noise" };
class BuggyCache {
  private store = new Map<string, number>();
  private cache = new Map<string, number>();
  private tombstone = new Set<string>();
  put(key: string, value: number) {
    this.store.set(key, value);
    if (this.tombstone.has(key)) {
      this.tombstone.delete(key);
      this.cache.set(key, value);
      return;
    }
    if (!this.cache.has(key) || !this.stale.has(key)) this.cache.set(key, value);
    this.stale.delete(key);
  }
  private stale = new Set<string>();
  delete(key: string) {
    this.store.delete(key);
    this.cache.delete(key);
    this.tombstone.add(key);
    this.stale.add(key);
  }
  get(key: string) {
    return this.cache.get(key) ?? this.store.get(key);
  }
}
type World = { cache: BuggyCache; model: Map<string, number>; steps: number };
const toy = (buggy = true): Spec<World, Cmd> => ({
  setup: () => ({ cache: buggy ? new BuggyCache() : new (class extends BuggyCache {
    override put(key: string, value: number) { super.delete(key); super.put(key, value); }
  })(), model: new Map(), steps: 0 }),
  generate: (_w, rng) => rng.weighted<Cmd>([
    [4, { op: "put", key: rng.pick(["a", "b", "c"]), value: rng.int(0, 99) }],
    [2, { op: "delete", key: rng.pick(["a", "b", "c"]) }],
    [3, { op: "noise" }],
  ]),
  run: (w, c) => {
    w.steps++;
    if (c.op === "put") { w.cache.put(c.key, c.value); w.model.set(c.key, c.value); }
    if (c.op === "delete") { w.cache.delete(c.key); w.model.delete(c.key); }
  },
  invariant: (w) => {
    for (const key of ["a", "b", "c"]) {
      if (w.cache.get(key) !== w.model.get(key)) throw new Error(`cache serves ${w.cache.get(key)} for ${key}, model has ${w.model.get(key)}`);
    }
  },
  shrink: (c) => (c.op === "put" && c.value !== 0 ? [{ ...c, value: 0 }] : []),
});

describe("Rng", () => {
  it("repeats for a seed and stays in range", () => {
    const a = new Rng(42), b = new Rng(42);
    const draws = Array.from({ length: 1000 }, () => a.int(-3, 3));
    expect(Array.from({ length: 1000 }, () => b.int(-3, 3))).toEqual(draws);
    expect(new Set(draws)).toEqual(new Set([-3, -2, -1, 0, 1, 2, 3]));
    expect(() => a.weighted([[0, "x"]])).toThrow(RangeError);
    expect(() => a.weighted([[Number.NaN, "x"]])).toThrow(RangeError);
    expect(() => a.weighted([[Number.NaN, "x"], [1, "y"]])).toThrow(RangeError);
    expect(() => a.weighted([[Number.POSITIVE_INFINITY, "x"]])).toThrow(RangeError);
    expect(() => a.int(0, 0x1_0000_0000)).toThrow(RangeError);
    for (let i = 0; i < 200; i++) expect(a.weighted([[0, "never"], [1, "always"]])).toBe("always");
  });
});

describe("check", () => {
  it("passes a correct system", async () => {
    await check(toy(false), { runs: 30, steps: 40 });
  });

  it("finds the planted bug and shrinks it to the essential steps", async () => {
    const failure = await check(toy(), { runs: 200, steps: 40 }).then(() => undefined, (e: unknown) => e);
    expect(failure).toBeInstanceOf(PropertyFailure);
    const f = failure as PropertyFailure<Cmd>;
    // delete k, put k, put k is the shortest sequence that shows it.
    expect(f.shrunk.map((c) => c.op)).toEqual(["delete", "put", "put"]);
    expect(f.message).toContain(`SIMTEST_SEED=${f.seed}`);
    // The reported seed reproduces the original run, and the shrunk sequence still fails on replay.
    await expect(replay(toy(), f.shrunk)).rejects.toThrow(/cache serves/);
    expect(f.commands.length).toBeGreaterThanOrEqual(f.shrunk.length);
  });

  it("is deterministic for a base seed", async () => {
    const seen: string[][] = [[], []];
    for (const out of seen) {
      await check<{ log: string[] }, number>({
        setup: () => ({ log: out }),
        generate: (_w, rng) => rng.int(0, 1000),
        run: (w, n) => void w.log.push(String(n)),
      }, { seed: 7, runs: 5, steps: 10 });
    }
    expect(seen[0]).toHaveLength(50);
    expect(seen[1]).toEqual(seen[0]);
  });

  it("turns a hung step into a failure instead of stalling", async () => {
    const failure = await check<object, string>({
      setup: () => ({}),
      generate: () => "hang",
      run: () => new Promise(() => {}),
    }, { runs: 1, steps: 1, stepTimeoutMs: 50, shrinkAttempts: 0 }).catch((e: unknown) => e);
    expect((failure as PropertyFailure).cause).toBeInstanceOf(StepTimeout);
  });

  it("skips commands that are not valid while shrinking", async () => {
    // "use" is only valid after "open"; removing the open while shrinking must not create a new failure.
    type C = "open" | "use" | "boom";
    const spec: Spec<{ open: boolean; uses: number }, C> = {
      setup: () => ({ open: false, uses: 0 }),
      generate: (w, rng) => (w.open ? rng.pick<C>(["use", "use", "boom"]) : "open"),
      valid: (w, c) => c === "open" || w.open,
      run: (w, c) => {
        if (c === "open") w.open = true;
        if (c === "use") { if (!w.open) throw new Error("used before open"); w.uses++; }
        if (c === "boom" && w.uses >= 1) throw new Error("boom after use");
      },
    };
    const f = (await check(spec, { runs: 50, steps: 10 }).catch((e: unknown) => e)) as PropertyFailure<C>;
    expect(f.shrunk).toEqual(["open", "use", "boom"]);
  });

  it("terminates promptly when spec.shrink returns itself or cycles", async () => {
    let runs = 0;
    const selfSpec: Spec<object, number> = {
      setup: () => ({}),
      generate: () => 0,
      run: () => {
        runs++;
        throw new Error("always fails");
      },
      shrink: (n) => [n],
    };
    const f1 = (await check(selfSpec, { runs: 1, steps: 1, shrinkAttempts: 50 }).catch((e: unknown) => e)) as PropertyFailure<number>;
    expect(f1).toBeInstanceOf(PropertyFailure);
    // 1 initial run + at most 1 chunk-removal attempt ([]), never 50 self-shrink loops.
    expect(runs).toBeLessThanOrEqual(2);

    let cycleRuns = 0;
    const cycleSpec: Spec<object, "a" | "b"> = {
      setup: () => ({}),
      generate: () => "a",
      run: () => {
        cycleRuns++;
        throw new Error("always fails");
      },
      shrink: (c) => [c === "a" ? "b" : "a"],
    };
    const f2 = (await check(cycleSpec, { runs: 1, steps: 1, shrinkAttempts: 50 }).catch((e: unknown) => e)) as PropertyFailure<"a" | "b">;
    expect(f2).toBeInstanceOf(PropertyFailure);
    // 1 initial run + [] + ["b"], then ["a"] is recognized as visited.
    expect(cycleRuns).toBeLessThanOrEqual(4);
  });

  it("does not drift to a different failure across plain words, error codes, or thrown objects", async () => {
    // Plain English [a-f] words ("facade" vs "decade") must not collapse to the same signature.
    type W = { sawPrep: boolean };
    type C = "prep" | "trigger";
    const wordSpec: Spec<W, C> = {
      setup: () => ({ sawPrep: false }),
      generate: (w) => (w.sawPrep ? "trigger" : "prep"),
      run: (w, c) => {
        if (c === "prep") { w.sawPrep = true; return; }
        throw new Error(w.sawPrep ? "facade mismatch" : "decade mismatch");
      },
    };
    const fWords = (await check(wordSpec, { runs: 1, steps: 2 }).catch((e: unknown) => e)) as PropertyFailure<C>;
    expect(fWords.shrunk).toEqual(["prep", "trigger"]);
    expect((fWords.cause as Error).message).toBe("facade mismatch");

    // Errors with different .code must not be treated as the same failure.
    class CodedError extends Error {
      readonly code: string;
      constructor(code: string, message: string) {
        super(message);
        this.name = "CodedError";
        this.code = code;
      }
    }
    const codeSpec: Spec<W, C> = {
      setup: () => ({ sawPrep: false }),
      generate: (w) => (w.sawPrep ? "trigger" : "prep"),
      run: (w, c) => {
        if (c === "prep") { w.sawPrep = true; return; }
        throw new CodedError(w.sawPrep ? "ERR_A" : "ERR_B", "storage failure");
      },
    };
    const fCodes = (await check(codeSpec, { runs: 1, steps: 2 }).catch((e: unknown) => e)) as PropertyFailure<C>;
    expect(fCodes.shrunk).toEqual(["prep", "trigger"]);
    expect((fCodes.cause as CodedError).code).toBe("ERR_A");

    // Distinct plain thrown objects must not both collapse to "[object Object]".
    const objSpec: Spec<W, C> = {
      setup: () => ({ sawPrep: false }),
      generate: (w) => (w.sawPrep ? "trigger" : "prep"),
      run: (w, c) => {
        if (c === "prep") { w.sawPrep = true; return; }
        throw w.sawPrep ? { kind: "first" } : { kind: "second" };
      },
    };
    const fObjs = (await check(objSpec, { runs: 1, steps: 2 }).catch((e: unknown) => e)) as PropertyFailure<C>;
    expect(fObjs.shrunk).toEqual(["prep", "trigger"]);
    expect(fObjs.cause).toEqual({ kind: "first" });

    // UUIDs with all-letter hex segments still normalize to the same failure during shrinking.
    const uuidSpec: Spec<{ steps: number }, "noop" | "boom"> = {
      setup: () => ({ steps: 0 }),
      generate: (w) => (w.steps === 0 ? "noop" : "boom"),
      run: (w, c) => {
        w.steps++;
        if (c === "boom") {
          const id = w.steps > 1 ? "550e8400-e29b-41d4-a716-446655440000" : "550e8400-abcd-41d4-beef-446655440000";
          throw new Error(`missing ${id}`);
        }
      },
    };
    const fUuid = (await check(uuidSpec, { runs: 1, steps: 2 }).catch((e: unknown) => e)) as PropertyFailure<"noop" | "boom">;
    expect(fUuid.shrunk).toEqual(["boom"]);
  });

  it("handles non-finite stepTimeoutMs, late setup teardown, and thrown undefined", async () => {
    // stepTimeoutMs: Infinity must disable timeout rather than overflowing setTimeout to 1ms.
    await check<object, string>({
      setup: () => ({}),
      generate: () => "wait",
      run: () => new Promise((resolve) => setTimeout(resolve, 25)),
    }, { runs: 1, steps: 1, stepTimeoutMs: Number.POSITIVE_INFINITY });

    // stepTimeoutMs: NaN must reject loudly instead of timing out in 1ms.
    await expect(check<object, string>({
      setup: () => ({}),
      generate: () => "wait",
      run: () => {},
    }, { runs: 1, steps: 1, stepTimeoutMs: Number.NaN })).rejects.toThrow(RangeError);

    // A timed-out setup that resolves later still gets torn down.
    let resolveSetup!: (world: { id: number }) => void;
    let tornDown: number | undefined;
    const setupTimeout = await check<{ id: number }, string>({
      setup: () => new Promise((resolve) => { resolveSetup = resolve; }),
      generate: () => "x",
      run: () => {},
      teardown: (w) => { tornDown = w.id; },
    }, { runs: 1, steps: 1, stepTimeoutMs: 15, shrinkAttempts: 0 }).catch((e: unknown) => e);
    expect((setupTimeout as PropertyFailure).cause).toBeInstanceOf(StepTimeout);
    resolveSetup({ id: 99 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(tornDown).toBe(99);

    // Throwing undefined is still reported as a failure.
    const undefFailure = await check<object, string>({
      setup: () => ({}),
      generate: () => "x",
      run: () => { throw undefined; },
    }, { runs: 1, steps: 1, shrinkAttempts: 0 }).catch((e: unknown) => e);
    expect(undefFailure).toBeInstanceOf(PropertyFailure);
    expect((undefFailure as PropertyFailure).cause).toBeUndefined();

    // Teardown runs after a hung step; rejecting the hung promise in teardown must not leak an unhandledRejection.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectHung!: (e: Error) => void;
      let teardownRan = false;
      const hungFailure = await check<object, string>({
        setup: () => ({}),
        generate: () => "hang",
        run: () => new Promise((_, reject) => { rejectHung = reject; }),
        teardown: () => {
          teardownRan = true;
          rejectHung(new Error("released during teardown"));
        },
      }, { runs: 1, steps: 1, stepTimeoutMs: 15, shrinkAttempts: 0 }).catch((e: unknown) => e);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect((hungFailure as PropertyFailure).cause).toBeInstanceOf(StepTimeout);
      expect(teardownRan).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("ignores whitespace-only SIMTEST_* env vars", async () => {
    const prevRuns = process.env.SIMTEST_RUNS;
    const prevSeed = process.env.SIMTEST_SEED;
    try {
      process.env.SIMTEST_RUNS = "   ";
      process.env.SIMTEST_SEED = "   ";
      let executed = 0;
      await check<object, string>({
        setup: () => ({}),
        generate: () => "x",
        run: () => { executed++; },
      }, { runs: 3, steps: 2 });
      expect(executed).toBe(6);
    } finally {
      if (prevRuns === undefined) delete process.env.SIMTEST_RUNS;
      else process.env.SIMTEST_RUNS = prevRuns;
      if (prevSeed === undefined) delete process.env.SIMTEST_SEED;
      else process.env.SIMTEST_SEED = prevSeed;
    }
  });
});
