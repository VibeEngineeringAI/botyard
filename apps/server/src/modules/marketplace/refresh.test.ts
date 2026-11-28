/**
 * Registry refreshes from several server processes sharing one store. Each
 * "instance" is a full app with its own view of the shared store, so a test
 * can pause or break one process's writes while the other keeps going.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_TRANSACT_BYTES,
  MAX_TRANSACT_OPS,
  MemoryDocumentStore,
  MemoryObjectStore,
  keys,
  type DeleteOptions,
  type Doc,
  type DocumentStore,
  type MarketplaceItem,
  type PutOptions,
  type QueryOptions,
  type QueryResult,
  type TransactOp,
  StorageError,
} from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { createMarketplaceModule } from "./index.ts";

const T0 = 1_760_000_000_000;
const REGISTRY = "https://registry.example.com/items.json";
const OTHER_REGISTRY = "https://other.example.org/catalog.json";
const SUPERSEDED = /newer refresh saved the catalog first/;

/** One process's handle on the shared store. `beforeTransact` runs before each transaction it sends. */
class ProcessView implements DocumentStore {
  readonly shared: MemoryDocumentStore;
  readonly transactions: TransactOp[][] = [];
  beforeTransact: ((count: number, ops: TransactOp[]) => Promise<void> | void) | null = null;
  constructor(shared: MemoryDocumentStore) {
    this.shared = shared;
  }
  beforeGet: ((pk: string, sk: string) => Promise<void> | void) | null = null;
  async get<T = unknown>(pk: string, sk: string): Promise<Doc<T> | null> {
    await this.beforeGet?.(pk, sk);
    return this.shared.get<T>(pk, sk);
  }
  put<T = unknown>(pk: string, sk: string, data: T, options?: PutOptions): Promise<Doc<T>> {
    return this.shared.put<T>(pk, sk, data, options);
  }
  delete(pk: string, sk: string, options?: DeleteOptions): Promise<boolean> {
    return this.shared.delete(pk, sk, options);
  }
  query<T = unknown>(pk: string, options?: QueryOptions): Promise<QueryResult<T>> {
    return this.shared.query<T>(pk, options);
  }
  async transact(pk: string, ops: TransactOp[]): Promise<void> {
    if (pk === keys.catalog) {
      this.transactions.push(ops);
      await this.beforeTransact?.(this.transactions.length, ops);
    }
    return this.shared.transact(pk, ops);
  }
  ping(): Promise<void> {
    return this.shared.ping();
  }
  async close(): Promise<void> {}
}

const opened: BotyardApp[] = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
});

interface World {
  docs: MemoryDocumentStore;
  objects: MemoryObjectStore;
}

function world(): World {
  const now = () => T0;
  return { docs: new MemoryDocumentStore({ now }), objects: new MemoryObjectStore({ now }) };
}

/** A gate a fetch or a write waits on until the test opens it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  return { open, arrived, wait: () => (reached(), opened) };
}

type Serve = () => Promise<Response> | Response;

async function instance(w: World, routes: Record<string, Serve>, registries = REGISTRY) {
  const view = new ProcessView(w.docs);
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const serve = routes[url];
    if (!serve) throw new TypeError("fetch failed");
    return serve();
  }) as unknown as typeof globalThis.fetch;
  const app = await createTestApp({
    modules: [
      createMarketplaceModule({
        refreshOnStartup: false,
        registryTimeoutMs: 10_000,
        registryMaxBytes: 32 * 1024 * 1024,
        resolve: async () => ["93.184.215.14"],
        fetch,
      }),
    ],
    now: () => T0,
    docs: view,
    objects: w.objects,
    config: { env: { NODE_ENV: "test", BOTYARD_REGISTRIES: registries } },
  });
  opened.push(app);
  return {
    view,
    async refresh(): Promise<{ status: number; registries: any[] }> {
      const response = await app.app.request("/api/marketplace/refresh", { method: "POST" });
      const body = (await response.json()) as { registries: any[] };
      return { status: response.status, registries: body.registries };
    },
  };
}

function skillItem(id: string, version: string, padBytes = 0) {
  return {
    id,
    type: "skill",
    name: `Skill ${id}`,
    publisher: "Synthetic",
    description: `Synthetic skill ${id}`,
    version,
    categories: ["synthetic"],
    icon: { glyph: "circle", color: "#123456" },
    skill: {
      files: [
        { path: "SKILL.md", content: `---\nname: ${id}\ndescription: Does ${id} things\n---\n\nVersion ${version}.` },
        ...(padBytes ? [{ path: "pad.txt", content: "x".repeat(padBytes) }] : []),
      ],
    },
  };
}

const serve = (items: unknown[]): Serve => () => new Response(JSON.stringify({ items }), { headers: { "content-type": "application/json" } });
const held = (g: ReturnType<typeof gate>, items: unknown[]): Serve => async () => {
  await g.wait();
  return serve(items)();
};

/** The stored catalog as id -> version@source. */
async function stored(w: World): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let cursor: string | undefined;
  do {
    const page = await w.docs.query<MarketplaceItem>(keys.catalog, { prefix: keys.catalogItem(""), limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const doc of page.items) out[doc.data.id] = `${doc.data.version}@${doc.data.source}`;
    cursor = page.cursor;
  } while (cursor);
  return out;
}

const range = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(3, "0")}`);

describe("registry refreshes from competing server processes", () => {
  it("discards an older fetch that finishes after a newer refresh saved, and tells its caller", async () => {
    const w = world();
    const slow = gate();
    const older = await instance(w, { [REGISTRY]: held(slow, [skillItem("notes", "1.0.0")]) });
    const newer = await instance(w, { [REGISTRY]: serve([skillItem("notes", "2.0.0"), skillItem("just-published", "1.0.0")]) });

    const olderRefresh = older.refresh();
    await slow.arrived;
    const newerResult = await newer.refresh();
    expect(newerResult.registries).toEqual([expect.objectContaining({ ok: true, items: 2 })]);
    slow.open();
    const olderResult = await olderRefresh;

    expect(olderResult.status).toBe(200);
    expect(olderResult.registries).toEqual([expect.objectContaining({ source: "registry.example.com", ok: false, items: 0, error: expect.stringMatching(SUPERSEDED) })]);
    expect(await stored(w)).toEqual({ notes: "2.0.0@registry.example.com", "just-published": "1.0.0@registry.example.com" });
    expect(older.view.transactions).toEqual([]);

    // The fence does not get stuck: the instance that lost can refresh again.
    const again = await older.refresh();
    expect(again.registries).toEqual([expect.objectContaining({ ok: true, items: 1 })]);
    expect(await stored(w)).toEqual({ notes: "1.0.0@registry.example.com" });
  });

  it("stops an older refresh between transactions once a newer one claims the catalog, across many items", async () => {
    const w = world();
    // 40 items of ~150 KiB hit the byte limit per transaction; 160 small ones hit the operation limit.
    const bigIds = range(40, "big");
    const smallIds = range(160, "small");
    const v1 = [...bigIds.map((id) => skillItem(id, "1.0.0", 150 * 1024)), ...smallIds.map((id) => skillItem(id, "1.0.0"))];
    const v2Ids = [...bigIds.slice(0, 30), ...smallIds.slice(0, 120), ...range(30, "fresh")];
    const v2 = v2Ids.map((id) => skillItem(id, "2.0.0", id.startsWith("big") ? 150 * 1024 : 0));

    const older = await instance(w, { [REGISTRY]: serve(v1) });
    const newer = await instance(w, { [REGISTRY]: serve(v2) });
    const paused = gate();
    older.view.beforeTransact = (count) => (count === 3 ? paused.wait() : undefined);

    const olderRefresh = older.refresh();
    await paused.arrived;
    expect(Object.keys(await stored(w)).length).toBeGreaterThan(0);
    const newerResult = await newer.refresh();
    expect(newerResult.registries).toEqual([expect.objectContaining({ ok: true, items: v2Ids.length })]);
    paused.open();
    const olderResult = await olderRefresh;

    expect(olderResult.registries).toEqual([expect.objectContaining({ ok: false, error: expect.stringMatching(SUPERSEDED) })]);
    expect(older.view.transactions.length).toBe(3);
    expect(await stored(w)).toEqual(Object.fromEntries(v2Ids.map((id) => [id, "2.0.0@registry.example.com"])));

    for (const view of [older.view, newer.view]) {
      for (const ops of view.transactions) {
        expect(ops.length).toBeLessThanOrEqual(MAX_TRANSACT_OPS);
        const bytes = ops.reduce((sum, op) => sum + (op.type === "put" ? Buffer.byteLength(JSON.stringify(op.data)) : 0), 0);
        expect(bytes).toBeLessThanOrEqual(MAX_TRANSACT_BYTES / 2);
      }
    }
    expect(newer.view.transactions.length).toBeGreaterThan(5);
  });

  it("finishes the catalog after a writer dies halfway through", async () => {
    const w = world();
    const ids = range(120, "item");
    const crashing = await instance(w, { [REGISTRY]: serve(ids.map((id) => skillItem(id, "1.0.0"))) });
    // Transaction 1 is the claim; the writer dies after two batches of items.
    crashing.view.beforeTransact = (count) => {
      if (count === 4) throw new Error("process killed");
    };
    expect((await crashing.refresh()).status).toBe(500);
    expect(Object.keys(await stored(w)).length).toBe(2 * (MAX_TRANSACT_OPS - 1));

    const next = await instance(w, { [REGISTRY]: serve(ids.map((id) => skillItem(id, "1.0.0"))) });
    expect((await next.refresh()).registries).toEqual([expect.objectContaining({ ok: true, items: 120 })]);
    expect(await stored(w)).toEqual(Object.fromEntries(ids.map((id) => [id, "1.0.0@registry.example.com"])));
    // Only the items the dead writer did not get to are written.
    expect(next.view.transactions.flat().filter((op) => op.type === "put" && op.sk.startsWith(keys.catalogItem(""))).length).toBe(120 - 2 * (MAX_TRANSACT_OPS - 1));

    // A registry that empties out removes everything, across several transactions.
    const emptied = await instance(w, { [REGISTRY]: serve([]) });
    await emptied.refresh();
    expect(await stored(w)).toEqual({});
    expect(emptied.view.transactions.length).toBe(1 + Math.ceil(120 / (MAX_TRANSACT_OPS - 1)));
  });

  it("keeps a failed host's cached items, and a newer refresh that reached no registry does not discard an older one that did", async () => {
    const w = world();
    const both = `${REGISTRY},${OTHER_REGISTRY}`;
    const seed = await instance(w, { [REGISTRY]: serve([skillItem("first-a", "1.0.0")]), [OTHER_REGISTRY]: serve([skillItem("other-a", "1.0.0")]) }, both);
    await seed.refresh();

    // The other host is down: its cached item stays while the first host's items are replaced.
    const partial = await instance(w, { [REGISTRY]: serve([skillItem("first-b", "1.0.0")]) }, both);
    const reports = (await partial.refresh()).registries;
    expect(reports.map((report) => report.ok)).toEqual([true, false]);
    expect(await stored(w)).toEqual({ "first-b": "1.0.0@registry.example.com", "other-a": "1.0.0@other.example.org" });

    // An older refresh that reached both hosts is still waiting on its fetch when a newer one reaches neither.
    const slow = gate();
    const older = await instance(w, { [REGISTRY]: held(slow, [skillItem("first-c", "2.0.0")]), [OTHER_REGISTRY]: serve([skillItem("other-c", "2.0.0")]) }, both);
    const offline = await instance(w, {}, both);
    const olderRefresh = older.refresh();
    await slow.arrived;
    expect((await offline.refresh()).registries.map((report) => report.ok)).toEqual([false, false]);
    slow.open();
    expect((await olderRefresh).registries.map((report) => report.ok)).toEqual([true, true]);
    expect(await stored(w)).toEqual({ "first-c": "2.0.0@registry.example.com", "other-c": "2.0.0@other.example.org" });

    // A refresh that saves nothing leaves even unconfigured registries' items; the next one that saves removes them.
    const reconfigured = await instance(w, {}, REGISTRY);
    await reconfigured.refresh();
    expect(await stored(w)).toEqual({ "first-c": "2.0.0@registry.example.com", "other-c": "2.0.0@other.example.org" });
    const online = await instance(w, { [REGISTRY]: serve([skillItem("first-c", "2.0.0")]) }, REGISTRY);
    await online.refresh();
    expect(await stored(w)).toEqual({ "first-c": "2.0.0@registry.example.com" });
  });

  it("does not let an older refresh that reached no registry delete what a newer one saved", async () => {
    const w = world();
    const slow = gate();
    const older = await instance(w, { [REGISTRY]: async () => (await slow.wait(), new Response("down", { status: 503 })) }, REGISTRY);
    const newer = await instance(w, { [REGISTRY]: serve([skillItem("first", "1.0.0")]), [OTHER_REGISTRY]: serve([skillItem("other", "1.0.0")]) }, `${REGISTRY},${OTHER_REGISTRY}`);
    const olderRefresh = older.refresh();
    await slow.arrived;
    await newer.refresh();
    slow.open();
    expect((await olderRefresh).registries).toEqual([expect.objectContaining({ ok: false, error: expect.stringMatching(/HTTP 503/) })]);
    expect(await stored(w)).toEqual({ first: "1.0.0@registry.example.com", other: "1.0.0@other.example.org" });
    expect(older.view.transactions).toEqual([]);
  });

  it("stops an older writer when a newer process with no registries configured clears the catalog", async () => {
    const w = world();
    const ids = range(50, "item");
    const older = await instance(w, { [REGISTRY]: serve(ids.map((id) => skillItem(id, "1.0.0"))) });
    const paused = gate();
    older.view.beforeTransact = (count) => (count === 3 ? paused.wait() : undefined);
    const olderRefresh = older.refresh();
    await paused.arrived;
    const cleared = await instance(w, {}, "");
    expect((await cleared.refresh()).status).toBe(200);
    paused.open();
    expect((await olderRefresh).registries).toEqual([expect.objectContaining({ ok: false, error: expect.stringMatching(SUPERSEDED) })]);
    expect(await stored(w)).toEqual({});
  });

  it("is not fooled when the bookkeeping documents are deleted while an older writer is paused", async () => {
    const w = world();
    const older = await instance(w, { [REGISTRY]: serve(range(50, "old").map((id) => skillItem(id, "1.0.0"))) });
    const paused = gate();
    older.view.beforeTransact = (count) => (count === 3 ? paused.wait() : undefined);
    const olderRefresh = older.refresh();
    await paused.arrived;
    // Someone wipes the counter and the fence; the paused writer's claim record survives.
    for (const sk of ["refresh#ticket", "refresh#fence"]) expect(await w.docs.delete(keys.catalog, sk)).toBe(true);
    const newer = await instance(w, { [REGISTRY]: serve([skillItem("fresh", "2.0.0")]) });
    expect((await newer.refresh()).registries).toEqual([expect.objectContaining({ ok: true, items: 1 })]);
    paused.open();
    expect((await olderRefresh).registries).toEqual([expect.objectContaining({ ok: false, error: expect.stringMatching(SUPERSEDED) })]);
    expect(await stored(w)).toEqual({ fresh: "2.0.0@registry.example.com" });

    // With every bookkeeping document gone, refreshes start over instead of locking out.
    for (const doc of (await w.docs.query(keys.catalog, { prefix: "refresh#" })).items) await w.docs.delete(keys.catalog, doc.sk);
    expect((await older.refresh()).registries).toEqual([expect.objectContaining({ ok: true, items: 50 })]);
    expect(Object.keys(await stored(w)).length).toBe(50);
  });

  it("does not discard an older refresh when a newer one saves nothing because another URL on the same host failed", async () => {
    const w = world();
    const second = "https://registry.example.com/more.json";
    const both = `${REGISTRY},${second}`;
    const slow = gate();
    const older = await instance(w, { [REGISTRY]: held(slow, [skillItem("one", "1.0.0")]), [second]: serve([skillItem("two", "1.0.0")]) }, both);
    const newer = await instance(w, { [REGISTRY]: serve([skillItem("one", "1.0.0")]) }, both);
    const olderRefresh = older.refresh();
    await slow.arrived;
    expect((await newer.refresh()).registries.map((report) => report.ok)).toEqual([true, false]);
    slow.open();
    expect((await olderRefresh).registries.map((report) => report.ok)).toEqual([true, true]);
    expect(await stored(w)).toEqual({ one: "1.0.0@registry.example.com", two: "1.0.0@registry.example.com" });
  });

  it("removes an older claim that lands while a newer refresh is reading the fence", async () => {
    const w = world();
    const olderFetch = gate();
    const older = await instance(w, { [REGISTRY]: held(olderFetch, range(30, "old").map((id) => skillItem(id, "1.0.0"))) });
    const newer = await instance(w, { [REGISTRY]: serve([skillItem("notes", "2.0.0")]) });
    // The older refresh, once it claims, pauses before its first batch of items.
    const olderPaused = gate();
    older.view.beforeTransact = (count) => (count === 2 ? olderPaused.wait() : undefined);
    // Fence reads of the newer refresh: the first takes its ticket, the second is its claim's.
    const fenceRead = gate();
    let fenceReads = 0;
    newer.view.beforeGet = (_pk, sk) => {
      if (sk === "refresh#fence" && ++fenceReads === 2) return fenceRead.wait();
    };

    const olderRefresh = older.refresh();
    await olderFetch.arrived; // the older refresh holds the lower ticket
    const newerRefresh = newer.refresh();
    await fenceRead.arrived; // the newer refresh is inside its claim
    olderFetch.open();
    await olderPaused.arrived; // the older claim has landed
    fenceRead.open();
    expect((await newerRefresh).registries).toEqual([expect.objectContaining({ ok: true, items: 1 })]);
    olderPaused.open();
    expect((await olderRefresh).registries).toEqual([expect.objectContaining({ ok: false, error: expect.stringMatching(SUPERSEDED) })]);
    expect(await stored(w)).toEqual({ notes: "2.0.0@registry.example.com" });
    expect((await w.docs.query(keys.catalog, { prefix: "refresh#holder#" })).items.length).toBe(1);
  });

  it("reports a superseded refresh even when it had nothing to change", async () => {
    const w = world();
    const items = [skillItem("same", "1.0.0")];
    const older = await instance(w, { [REGISTRY]: serve(items) });
    const newer = await instance(w, { [REGISTRY]: serve(items) });
    await newer.refresh();
    // The older refresh claims (count 1) with nothing to write; a newer claim lands before its check.
    older.view.beforeTransact = async (count) => {
      if (count === 2) await newer.refresh();
    };
    expect((await older.refresh()).registries).toEqual([expect.objectContaining({ ok: false, error: expect.stringMatching(SUPERSEDED) })]);
    expect(older.view.transactions.at(-1)).toEqual([expect.objectContaining({ type: "check" })]);
  });

  it("clears leftover claim records instead of locking refreshes out", async () => {
    const w = world();
    for (let i = 0; i < 40; i++) await w.docs.put(keys.catalog, `refresh#holder#leftover-${String(i).padStart(2, "0")}`, { ticket: i });
    const p = await instance(w, { [REGISTRY]: serve([skillItem("one", "1.0.0")]) });
    expect((await p.refresh()).registries).toEqual([expect.objectContaining({ ok: true, items: 1 })]);
    expect((await w.docs.query(keys.catalog, { prefix: "refresh#holder#" })).items.length).toBe(1);
  });

  it("retries bookkeeping writes when the backend reports contention", async () => {
    const w = world();
    const p = await instance(w, { [REGISTRY]: serve([skillItem("one", "1.0.0")]) });
    let failures = 2;
    p.view.beforeTransact = () => {
      if (failures-- > 0) throw new StorageError("conflict", "The documents changed repeatedly during the transaction.");
    };
    expect((await p.refresh()).registries).toEqual([expect.objectContaining({ ok: true, items: 1 })]);
    expect(await stored(w)).toEqual({ one: "1.0.0@registry.example.com" });
  });

  it("serializes many concurrent refreshes so the last one to claim the catalog wins whole", async () => {
    const w = world();
    const processes = await Promise.all(
      [1, 2, 3, 4].map((n) => instance(w, { [REGISTRY]: serve(range(30, `gen${n}`).map((id) => skillItem(id, `${n}.0.0`))) })),
    );
    const results = await Promise.all(processes.map((p) => p.refresh()));
    const winners = results.filter((result) => result.registries[0].ok);
    expect(winners.length).toBeGreaterThanOrEqual(1);
    const versions = new Set(Object.values(await stored(w)));
    expect(versions.size).toBe(1);
    expect(Object.keys(await stored(w)).length).toBe(30);
  });
});
