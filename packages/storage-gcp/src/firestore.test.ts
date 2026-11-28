import { ConditionFailedError, StorageError } from "@botyard/core";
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

it("fetches only the shortfall after filtering expired rows", async () => {
  const { firestore, limits } = memoryFirestore();
  const store = new FirestoreDocumentStore({ firestore, now: () => 100 });
  for (const sk of ["a", "b", "c", "d", "e"]) await store.put("p", sk, {}, { expiresAt: sk === "a" ? 100 : 101 });
  expect((await store.query("p", { limit: 3 })).items.map(row => row.sk)).toEqual(["b", "c", "d"]);
  expect(limits).toEqual([4, 1]);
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
