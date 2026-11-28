import type { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeCursor, MemoryDocumentStore, StorageError, type DocumentStore, type QueryOptions, type QueryResult } from "@botyard/core";
import { SqliteDocumentStore } from "./sqlite.ts";

// Every character KEY_PATTERN allows, so bounds are tested at each end of the alphabet.
const ALPHABET = "#-./0123456789:@ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
// A smaller set that makes shared prefixes likely, including the lowest and highest key characters.
const DENSE = "#-./09:@AZ_az";

function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Internals = { db: DatabaseSync; prepare(sql: string): StatementSync; statements: Map<string, StatementSync> };
const internals = (store: SqliteDocumentStore) => store as unknown as Internals;

/** Counts the rows SQLite visits for each query by putting a side-effecting function first in its WHERE. */
function countVisits(store: SqliteDocumentStore): { readonly visits: number; reset(): void } {
  const inner = internals(store);
  let visits = 0;
  inner.db.function("visit", { deterministic: false }, () => (visits++, 1));
  const prepare = inner.prepare.bind(inner);
  inner.prepare = (sql: string) => prepare(sql.includes("ORDER BY sk") ? sql.replace("WHERE ", "WHERE visit() AND ") : sql);
  return { get visits() { return visits; }, reset() { visits = 0; } };
}

async function insertMany(store: SqliteDocumentStore, pk: string, keys: string[]): Promise<void> {
  const { db } = internals(store);
  db.exec("BEGIN");
  const insert = db.prepare("INSERT INTO documents VALUES (?, ?, '{}', 1, 0, NULL)");
  for (const sk of keys) insert.run(pk, sk);
  db.exec("COMMIT");
}

async function pages(store: DocumentStore, pk: string, options: QueryOptions, between?: (last: string) => Promise<void>) {
  const out: QueryResult<unknown>[] = [];
  let cursor = options.cursor;
  do {
    const page = await store.query(pk, { ...options, ...(cursor ? { cursor } : {}) });
    cursor = page.cursor;
    out.push(page);
    if (cursor && between) await between(page.items[page.items.length - 1]!.sk);
  } while (cursor);
  return out;
}

const stores: SqliteDocumentStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(stores.splice(0).map(store => store.close()));
});
function open(now?: () => number): SqliteDocumentStore {
  const store = new SqliteDocumentStore({ path: ":memory:", ...(now ? { now } : {}) });
  stores.push(store);
  return store;
}

describe("query range bounds", () => {
  it("matches the reference store for every combination of prefix, from, to, cursor and direction", async () => {
    const rand = random(7);
    const pick = (chars: string) => chars[Math.floor(rand() * chars.length)]!;
    const word = (max: number, chars = DENSE) => Array.from({ length: 1 + Math.floor(rand() * max) }, () => pick(chars)).join("");
    let time = 1_000;
    const sqlite = open(() => time);
    const memory = new MemoryDocumentStore({ now: () => time });
    const keys = new Set<string>([...ALPHABET, "zzzz", "####", "a".repeat(512), "z".repeat(512)]);
    while (keys.size < 260) keys.add(word(4));
    for (const sk of keys) {
      // A third expire before the first query, a third while paging, and the rest never.
      const roll = rand();
      const options = roll < 0.33 ? { expiresAt: 1_000 + Math.floor(rand() * 2) } : roll < 0.66 ? { expiresAt: 1_002 + Math.floor(rand() * 40) } : {};
      await sqlite.put("p", sk, {}, options);
      await memory.put("p", sk, {}, options);
    }
    const bound = () => [undefined, "", word(3), word(2), word(1, ALPHABET), "\x7f", "a~", "a\x00", "\u00e9", "z".repeat(512)][Math.floor(rand() * 10)];
    for (let round = 0; round < 400; round++) {
      time = 1_001;
      const options: QueryOptions = {
        prefix: bound(), from: bound(), to: bound(), reverse: rand() < 0.5, limit: [1, 2, 5, 1000][Math.floor(rand() * 4)]!,
      };
      // Start some traversals from a cursor that no page returned, as a client may hold one for a deleted key.
      if (rand() < 0.3) options.cursor = encodeCursor(word(3));
      for (const key of ["prefix", "from", "to", "cursor"] as const) if (options[key] === undefined) delete options[key];
      const advance = async () => { time += 1; };
      const expected = await pages(memory, "p", options, advance);
      time = 1_001;
      expect(await pages(sqlite, "p", options, advance), JSON.stringify(options)).toEqual(expected);
    }
  });

  it("continues after the boundary document was deleted or expired between pages", async () => {
    let time = 1_000;
    const sqlite = open(() => time);
    const memory = new MemoryDocumentStore({ now: () => time });
    const keys = Array.from({ length: 40 }, (_, n) => `m#${String(n).padStart(2, "0")}`);
    for (const store of [sqlite, memory]) {
      await store.put("p", "l", {});
      for (const sk of keys) await store.put("p", sk, {});
      await store.put("p", "n", {});
    }
    for (const reverse of [false, true]) {
      for (const how of ["delete", "expire"] as const) {
        const run = async (store: DocumentStore) => {
          time = 1_000;
          for (const sk of keys) await store.put("p", sk, {});
          return pages(store, "p", { prefix: "m#", limit: 3, reverse }, async last => {
            if (how === "delete") expect(await store.delete("p", last)).toBe(true);
            else {
              await store.put("p", last, {}, { expiresAt: time + 1 });
              time += 1;
            }
          });
        };
        const expected = await run(memory);
        expect(expected.flatMap(page => page.items.map(item => item.sk))).toEqual(reverse ? [...keys].reverse() : keys);
        expect(await run(sqlite)).toEqual(expected);
      }
    }
  });

  it("answers empty and inverted ranges without touching the database", async () => {
    const store = open();
    await store.put("p", "m#1", {});
    await store.query("p", { prefix: "m#" });
    const prepare = vi.spyOn(internals(store), "prepare");
    const empty: QueryOptions[] = [
      { from: "b", to: "b" }, { from: "c", to: "b" }, { to: "" }, { prefix: "m#", to: "m#" }, { prefix: "m#", to: "l" },
      { prefix: "m#", from: "n" }, { prefix: "m#", cursor: encodeCursor("m#\x7f") }, { prefix: "m#", cursor: encodeCursor("m"), reverse: true },
      { prefix: "\x7f" }, { prefix: "m#1", cursor: encodeCursor("m#1\x7f") },
    ];
    for (const options of empty) expect(await store.query("p", options), JSON.stringify(options)).toEqual({ items: [] });
    expect(prepare).not.toHaveBeenCalled();
    // Validation still runs, in the reference store's order, before an empty range short-circuits.
    const invalid: [string, QueryOptions, string][] = [
      ["bad pk", { from: "b", to: "a", limit: 0, cursor: "!" }, "invalid_key"],
      ["p", { from: "b", to: "a", limit: 0, cursor: "!" }, "invalid_limit"],
      ["p", { from: "b", to: "a", cursor: "!" }, "invalid_cursor"],
    ];
    for (const [pk, options, code] of invalid) {
      await expect(store.query(pk, options)).rejects.toSatisfy(error => error instanceof StorageError && error.code === code);
    }
  });

  it("seeks straight to each page instead of rescanning the prefix", async () => {
    const store = open();
    const visits = countVisits(store);
    await insertMany(store, "chat", Array.from({ length: 5_000 }, (_, n) => `msg#${String(n).padStart(5, "0")}`));
    await insertMany(store, "chat", ["aaa", "zzz"]);
    for (const reverse of [false, true]) {
      visits.reset();
      const result = await pages(store, "chat", { prefix: "msg#", limit: 50, reverse });
      expect(result.flatMap(page => page.items)).toHaveLength(5_000);
      expect(visits.visits).toBe(100 * 51 - 1);
    }
    visits.reset();
    for (const reverse of [false, true]) {
      visits.reset();
      expect((await store.query("chat", { prefix: "msg#", from: "msg#04990", to: "msg#04995", reverse })).items).toHaveLength(5);
      expect(visits.visits).toBe(5);
      visits.reset();
      const result = await pages(store, "chat", { from: "msg#01000", to: "msg#02000", limit: 100, reverse });
      expect(result.flatMap(page => page.items)).toHaveLength(1_000);
      expect(visits.visits).toBe(10 * 101 - 1);
    }
  });

  it("does not visit future markers when nothing is due", async () => {
    const store = open();
    const visits = countVisits(store);
    await insertMany(store, "jobs", Array.from({ length: 5_000 }, (_, n) => `due#${2_000_000_000_000 + n}#job${n}`));
    await insertMany(store, "jobs", ["job#1", "lease#1"]);
    expect(await store.query("jobs", { prefix: "due#", to: "due#1999999999999~", limit: 100 })).toEqual({ items: [] });
    expect(visits.visits).toBe(0);
    expect((await store.query("jobs", { prefix: "due#", to: "due#2000000000003", limit: 100 })).items).toHaveLength(3);
    expect(visits.visits).toBe(3);
  });

  it("uses a primary-key range seek for every statement shape", async () => {
    const store = open();
    await store.put("p", "a", {});
    const shapes: QueryOptions[] = [{}, { reverse: true }, { prefix: "a" }, { prefix: "a", reverse: true }];
    for (const options of shapes) {
      const first = await store.query("p", { ...options, limit: 1 });
      await store.query("p", { ...options, limit: 1, ...(first.cursor ? { cursor: first.cursor } : { cursor: encodeCursor("a") }) });
    }
    const inner = internals(store);
    const queries = [...inner.statements.keys()].filter(sql => sql.includes("ORDER BY sk"));
    // A reverse cursor only lowers the exclusive upper bound, so `sk > ?` never runs descending.
    expect(queries).toHaveLength(3);
    for (const sql of queries) {
      const plan = inner.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("p", "a", "b", 0, 1).map(row => row.detail);
      expect(plan, sql).toEqual(["SEARCH documents USING PRIMARY KEY (pk=? AND sk>? AND sk<?)"]);
    }
  });
});
