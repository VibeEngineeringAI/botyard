import type { DocumentStore, ObjectStore, PutOptions, QueryOptions } from "@botyard/core";

/**
 * - `fail`: the call throws and changes nothing.
 * - `hang`: the call never settles until `Faults.release()` (then it throws and changes nothing).
 * - `ambiguous`: the call takes effect and then throws, as when a reply is lost after a write.
 */
export type FaultMode = "fail" | "hang" | "ambiguous";

export interface FaultRule {
  mode: FaultMode;
  /** How many matching calls it affects before it lapses. Default: until cleared. */
  times?: number;
  /** Only calls whose key (object key, or `pk sk` for documents) passes. */
  match?: (key: string) => boolean;
}

export class InjectedFault extends Error {
  readonly op: string;
  readonly mode: FaultMode;
  readonly key: string;
  constructor(op: string, mode: FaultMode, key: string) {
    super(`Injected ${mode} fault on ${op}${key ? ` (${key})` : ""}`);
    this.name = "InjectedFault";
    this.op = op;
    this.mode = mode;
    this.key = key;
  }
}

export interface FaultCall {
  op: string;
  key: string;
  outcome: "ok" | FaultMode | "error";
}

interface Gate {
  op: string;
  match?: (key: string) => boolean;
  arrived: () => void;
  wait: Promise<void>;
}

/**
 * A switchboard of faults shared by any number of wrapped stores. Operation names are
 * `<name>.<method>`, e.g. `objects.put` or `docs.transact`, where `name` is given when wrapping.
 */
export class Faults {
  readonly calls: FaultCall[] = [];
  private readonly rules = new Map<string, FaultRule[]>();
  private readonly gates: Gate[] = [];
  private readonly hung = new Set<() => void>();

  /** Adds a fault for an operation. Rules are tried in the order they were added. */
  inject(op: string, rule: FaultRule | FaultMode): this {
    const copy: FaultRule = typeof rule === "string" ? { mode: rule } : { ...rule };
    if (copy.times !== undefined) {
      if (!Number.isInteger(copy.times) || copy.times < 0) {
        throw new RangeError(`FaultRule.times must be a non-negative integer, not ${copy.times}`);
      }
      if (copy.times === 0) return this;
    }
    const list = this.rules.get(op) ?? [];
    list.push(copy);
    this.rules.set(op, list);
    return this;
  }

  /** Removes the faults of one operation, or all of them. Hung calls stay hung until `release`. */
  clear(op?: string): this {
    if (op !== undefined) this.rules.delete(op);
    else this.rules.clear();
    return this;
  }

  /** Makes every hung call throw now. */
  release(): void {
    const pending = [...this.hung];
    this.hung.clear();
    for (const settle of pending) settle();
  }

  get hanging(): number {
    return this.hung.size;
  }

  count(op: string, outcome?: FaultCall["outcome"]): number {
    return this.calls.filter((c) => c.op === op && (outcome === undefined || c.outcome === outcome)).length;
  }

  /**
   * Pauses the next matching call before it reaches the store. `reached` resolves when a call
   * is waiting; `open()` lets it continue. Use it to force one interleaving of concurrent work.
   */
  pause(op: string, match?: (key: string) => boolean): { reached: Promise<void>; open: () => void } {
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    let open!: () => void;
    const wait = new Promise<void>((resolve) => (open = resolve));
    this.gates.push({ op, match, arrived, wait });
    return { reached, open };
  }

  /** Wraps one call: waits at a gate, applies a fault, or passes through. */
  async run<T>(op: string, key: string, call: () => Promise<T>, onReject?: () => void): Promise<T> {
    const gateIndex = this.gates.findIndex((g) => g.op === op && (!g.match || g.match(key)));
    if (gateIndex >= 0) {
      const [gate] = this.gates.splice(gateIndex, 1);
      gate!.arrived();
      await gate!.wait;
    }
    const rule = this.take(op, key);
    if (!rule) {
      // Logged when the call starts, so the log shows the order calls were made in.
      const entry: FaultCall = { op, key, outcome: "ok" };
      this.calls.push(entry);
      try {
        return await call();
      } catch (error) {
        entry.outcome = "error";
        throw error;
      }
    }
    const entry: FaultCall = { op, key, outcome: rule.mode };
    this.calls.push(entry);
    if (rule.mode === "ambiguous") {
      try {
        await call();
      } catch (error) {
        entry.outcome = "error";
        throw error;
      }
      throw new InjectedFault(op, rule.mode, key);
    }
    if (rule.mode === "hang") {
      await new Promise<void>((resolve) => {
        const settle = () => resolve();
        this.hung.add(settle);
      });
    }
    onReject?.();
    throw new InjectedFault(op, rule.mode, key);
  }

  private take(op: string, key: string): FaultRule | undefined {
    const list = this.rules.get(op);
    if (!list) return undefined;
    const index = list.findIndex((r) => !r.match || r.match(key));
    if (index < 0) return undefined;
    const rule = list[index]!;
    if (rule.times !== undefined) {
      rule.times--;
      if (rule.times <= 0) {
        list.splice(index, 1);
        if (list.length === 0) this.rules.delete(op);
      }
    }
    return rule;
  }
}

function cancel(body: unknown) {
  if (body instanceof ReadableStream) body.cancel(new Error("Injected fault")).catch(() => {});
}

/** A DocumentStore whose calls go through `faults` as `<name>.<method>`. */
export function faultyDocumentStore(inner: DocumentStore, faults: Faults, name = "docs"): DocumentStore {
  const op = (method: string) => `${name}.${method}`;
  return {
    get: <T = unknown>(pk: string, sk: string) => faults.run(op("get"), `${pk} ${sk}`, () => inner.get<T>(pk, sk)),
    put: <T = unknown>(pk: string, sk: string, data: T, options?: PutOptions) =>
      faults.run(op("put"), `${pk} ${sk}`, () => inner.put<T>(pk, sk, data, options)),
    delete: (pk, sk, options) => faults.run(op("delete"), `${pk} ${sk}`, () => inner.delete(pk, sk, options)),
    query: <T = unknown>(pk: string, options?: QueryOptions) => faults.run(op("query"), pk, () => inner.query<T>(pk, options)),
    transact: (pk, ops) => faults.run(op("transact"), `${pk} ${ops.map((o) => o.sk).join(",")}`, () => inner.transact(pk, ops)),
    ping: () => faults.run(op("ping"), "", () => inner.ping()),
    close: () => inner.close(),
  };
}

/** An ObjectStore whose calls go through `faults` as `<name>.<method>`. A rejected put cancels its stream. */
export function faultyObjectStore(inner: ObjectStore, faults: Faults, name = "objects"): ObjectStore {
  const op = (method: string) => `${name}.${method}`;
  return {
    put: (key, body, options) => faults.run(op("put"), key, () => inner.put(key, body, options), () => cancel(body)),
    get: async (key) => {
      let body: ReadableStream<Uint8Array> | undefined;
      try {
        return await faults.run(op("get"), key, async () => {
          const res = await inner.get(key);
          body = res?.body;
          return res;
        });
      } catch (error) {
        cancel(body);
        throw error;
      }
    },
    head: (key) => faults.run(op("head"), key, () => inner.head(key)),
    delete: (key) => faults.run(op("delete"), key, () => inner.delete(key)),
    list: (prefix, options) => faults.run(op("list"), prefix, () => inner.list(prefix, options)),
    signedUrl: (key, options) => faults.run(op("signedUrl"), key, () => inner.signedUrl(key, options)),
    ping: () => faults.run(op("ping"), "", () => inner.ping()),
    close: () => inner.close(),
  };
}
