/** Small seeded generator (mulberry32). Same seed, same sequence, on every machine. */
export class Rng {
  readonly seed: number;
  private state: number;
  constructor(seed: number) {
    this.seed = seed;
    this.state = seed >>> 0;
  }
  /** Uniform 32-bit unsigned integer. */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }
  /** Integer in [min, max], both inclusive. */
  int(min: number, max: number): number {
    if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) throw new RangeError(`Bad range ${min}..${max}`);
    const span = max - min + 1;
    if (!Number.isSafeInteger(span) || span > 0x1_0000_0000) throw new RangeError(`Range too large ${min}..${max}`);
    return min + (this.next() % span);
  }
  bool(probability = 0.5): boolean {
    return this.next() / 0x1_0000_0000 < probability;
  }
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new RangeError("pick from an empty list");
    return items[this.int(0, items.length - 1)]!;
  }
  /** Picks a value with probability proportional to its weight. Zero weights are never picked. */
  weighted<T>(entries: readonly (readonly [weight: number, value: T])[]): T {
    let total = 0;
    for (const [w] of entries) {
      if (!Number.isFinite(w)) throw new RangeError(`Bad weight ${w}`);
      if (w > 0) total += w;
    }
    if (!Number.isFinite(total) || total <= 0) throw new RangeError("weighted needs a positive weight");
    let roll = (this.next() / 0x1_0000_0000) * total;
    for (const [w, value] of entries) {
      if (w <= 0) continue;
      roll -= w;
      if (roll < 0) return value;
    }
    return entries.findLast(([w]) => w > 0)![1];
  }
  /** An independent generator derived from this one, so adding draws in one place does not shift another. */
  fork(): Rng {
    return new Rng(this.next());
  }
}
