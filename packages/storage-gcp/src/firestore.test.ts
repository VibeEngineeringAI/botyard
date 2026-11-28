import { ConditionFailedError, decodeCursor, StorageError } from "@botyard/core";
import { describeDocumentStore } from "@botyard/core/testing";
import { FieldValue, type Firestore, Timestamp } from "@google-cloud/firestore";
import { expect, it, vi } from "vitest";
import { FirestoreDocumentStore } from "./firestore.ts";

function failingFirestore(code: number) {
  const ref = { id: "row" };
  const node = { doc: () => ({ collection: () => ({ doc: () => ref }) }) };
  return {
    collection: () => node,
    runTransaction: async () => {
      throw Object.assign(new Error("transaction failed"), { code });
    },
  } as unknown as Firestore;
}

it("reports exhausted contention as a storage failure, not a failed condition", async () => {
  // ABORTED after the SDK's retries says nothing about the caller's condition.
  // Callers such as the job queue read ConditionFailedError as "already exists".
  const store = new FirestoreDocumentStore({ firestore: failingFirestore(10) });
  const put = store.transact("p", [{ type: "put", sk: "s", data: {} }]);
  await expect(put).rejects.toBeInstanceOf(StorageError);
  await expect(store.transact("p", [{ type: "put", sk: "a", data: {}, condition: "absent" }]))
    .rejects.not.toBeInstanceOf(ConditionFailedError);
});

function memoryFirestore() {
  type Row = { sk: string; version: number; [field: string]: unknown };
  const rows = new Map<string, Row>();
  const times = new Map<string, Timestamp>();
  let tick = 0;
  const requests = vi.fn();
  const limits: number[] = [];
  function save(path: string, data: Row) {
    rows.set(path, data);
    const writeTime = Timestamp.fromMillis(++tick);
    times.set(path, writeTime);
    return { writeTime };
  }
  function snapshot(ref: { path: string }) {
    const row = rows.get(ref.path);
    return { ref, data: () => row, updateTime: times.get(ref.path), get: (field: string) => row?.[field] };
  }
  function precondition(path: string, expected: { lastUpdateTime: Timestamp }) {
    if (!rows.has(path) || !times.get(path)?.isEqual(expected.lastUpdateTime)) throw { code: 9 };
  }
  function collection(path: string) {
    return {
      doc(id: string) {
        const key = path + "/" + id;
        return {
          path: key,
          collection: (name: string) => collection(key + "/" + name),
          get() { requests("read"); return snapshot(this); },
          create(data: Row) {
            requests("create");
            if (rows.has(key)) throw { code: 6 };
            return save(key, data);
          },
          update(data: Row, guard: { lastUpdateTime: Timestamp }) {
            requests("update");
            precondition(key, guard);
            const next = { ...rows.get(key)!, ...data };
            for (const [name, value] of Object.entries(data)) if (value === FieldValue.delete()) delete next[name];
            return save(key, next);
          },
          delete(guard?: { lastUpdateTime: Timestamp }) {
            requests("delete");
            if (guard) precondition(key, guard);
            rows.delete(key);
          },
        };
      },
      orderBy(_field: string, direction: string) {
        let candidates = [...rows].filter(([key]) => key.startsWith(path + "/")).map(([path]) => snapshot({ path }));
        candidates.sort((a, b) => a.data()!.sk < b.data()!.sk ? -1 : 1);
        if (direction === "desc") candidates.reverse();
        const query = {
          where(_field: string, operator: string, value: string) {
            candidates = candidates.filter(s => operator === ">=" ? s.data()!.sk >= value : s.data()!.sk < value);
            return query;
          },
          startAfter(value: string) {
            candidates = candidates.filter(s => direction === "desc" ? s.data()!.sk < value : s.data()!.sk > value);
            return query;
          },
          limit(n: number) {
            return { get() {
              requests("query");
              limits.push(n);
              const docs = candidates.slice(0, n);
              return { docs, size: docs.length };
            } };
          },
        };
        return query;
      },
    };
  }
  type Ref = { path: string };
  const getAll = (...args: (Ref | { fieldMask: string[] })[]) => {
    requests("read");
    return args.flatMap(arg => "path" in arg ? [snapshot(arg)] : []);
  };
  let tail: Promise<unknown> = Promise.resolve();
  const firestore = {
    collection, getAll,
    runTransaction(fn: (tx: unknown) => Promise<unknown>) {
      const run = tail.then(async () => {
        const writes: (() => void)[] = [];
        const result = await fn({
          getAll, set: (r: Ref, data: Row) => writes.push(() => save(r.path, data)),
          delete: (r: Ref) => writes.push(() => rows.delete(r.path)),
        });
        requests("commit");
        writes.forEach(write => write());
        return result;
      });
      tail = run.catch(() => {});
      return run;
    },
  } as unknown as Firestore;
  return { firestore, limits, requests };
}

describeDocumentStore("offline Firestore", async ({ now }) =>
  new FirestoreDocumentStore({ firestore: memoryFirestore().firestore, now }));

it.each([200, 1000])("reads a full page of %i plus its lookahead in one RPC", async limit => {
  const { firestore, requests, limits } = memoryFirestore();
  const store = new FirestoreDocumentStore({ firestore });
  for (let i = 0; i <= limit; i++) await store.put("p", String(i).padStart(4, "0"), {}, { condition: "absent" });
  requests.mockClear();
  const page = await store.query("p", { limit });
  expect(page.items).toHaveLength(limit);
  expect(page.cursor).toBeTruthy();
  expect(limits).toEqual([limit + 1]);
  expect(requests).toHaveBeenCalledTimes(1);
});

it("doubles the skipped expired rows when that exceeds the shortfall", async () => {
  const { firestore, limits } = memoryFirestore();
  const store = new FirestoreDocumentStore({ firestore, now: () => 100 });
  for (const sk of ["a", "b", "c", "d", "e"]) await store.put("p", sk, {}, { expiresAt: sk === "a" ? 100 : 101 });
  expect((await store.query("p", { limit: 3 })).items.map(row => row.sk)).toEqual(["b", "c", "d"]);
  expect(limits).toEqual([4, 2]);
});

async function expiredGap(live: number, expired: number, tail: number) {
  const env = memoryFirestore();
  let clock = 0;
  const store = new FirestoreDocumentStore({ firestore: env.firestore, now: () => clock });
  const sk = (i: number) => String(i).padStart(5, "0");
  let i = 0;
  for (let n = 0; n < live; n++) await store.put("p", sk(i++), {});
  for (let n = 0; n < expired; n++) await store.put("p", sk(i++), {}, { expiresAt: 50 });
  for (let n = 0; n < tail; n++) await store.put("p", sk(i++), {});
  clock = 100;
  env.limits.length = 0;
  return { ...env, store, sk };
}

it("crosses a long run of expired rows with geometrically growing fetches", async () => {
  const { store, limits, sk } = await expiredGap(100, 2000, 1);
  const first = await store.query("p");
  expect(first.items.map(d => d.sk)).toEqual(Array.from({ length: 100 }, (_, i) => sk(i)));
  expect(decodeCursor(first.cursor!)).toBe(sk(99));
  expect(limits).toEqual([101, 2, 4, 8, 16, 32, 64, 128, 256, 512, 512, 512]);
  limits.length = 0;
  const second = await store.query("p", { cursor: first.cursor });
  expect(second.items.map(d => d.sk)).toEqual([sk(2100)]);
  expect(second.cursor).toBeUndefined();
  expect(limits.length).toBeLessThanOrEqual(12);
});

it("returns no cursor when only expired rows follow a full page", async () => {
  const { store, limits } = await expiredGap(100, 2000, 0);
  const page = await store.query("p");
  expect(page.items).toHaveLength(100);
  expect(page.cursor).toBeUndefined();
  expect(limits.length).toBeLessThanOrEqual(12);
});

it.each([1, 7, 1000])("pages through interleaved expired rows with limit %i, forwards and backwards", async limit => {
  const env = memoryFirestore();
  let clock = 0;
  const store = new FirestoreDocumentStore({ firestore: env.firestore, now: () => clock });
  const expected: string[] = [];
  for (let i = 0; i < 1500; i++) {
    const sk = String(i).padStart(4, "0");
    const dead = i % 5 !== 0 || (i > 300 && i < 1200);
    if (!dead) expected.push(sk);
    await store.put("p", sk, {}, dead ? { expiresAt: 50 } : {});
  }
  clock = 100;
  for (const reverse of [false, true]) {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.query("p", { limit, reverse, cursor });
      expect(page.items.length).toBeLessThanOrEqual(limit);
      if (page.cursor) expect(page.items).toHaveLength(limit);
      seen.push(...page.items.map(d => d.sk));
      cursor = page.cursor;
    } while (cursor);
    expect(seen).toEqual(reverse ? [...expected].reverse() : expected);
  }
  expect(Math.max(...env.limits)).toBeLessThanOrEqual(1001);
});

it("uses one preconditioned RPC and rechecks stale observations across writers", async () => {
  const { firestore, requests } = memoryFirestore();
  const a = new FirestoreDocumentStore({ firestore });
  const b = new FirestoreDocumentStore({ firestore });
  await a.put("p", "key", {}, { condition: "absent" });
  await a.put("p", "key", {}, { condition: { version: 1 } });
  expect(requests.mock.calls.flat()).toEqual(["create", "update"]);
  await b.get("p", "key");
  await a.put("p", "key", {});
  requests.mockClear();
  await expect(b.delete("p", "key", { condition: { version: 2 } })).rejects.toBeInstanceOf(ConditionFailedError);
  expect(requests.mock.calls.flat()).toEqual(["delete", "read"]);
  requests.mockClear();
  expect(await a.delete("p", "key")).toBe(true);
  expect(requests.mock.calls.flat()).toEqual(["delete"]);
});
