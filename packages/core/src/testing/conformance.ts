/**
 * Conformance suites. Every storage adapter runs these from its own test file:
 *
 *   import { describeDocumentStore } from "@botyard/core/testing";
 *   describeDocumentStore("dynamodb", async ({ now }) => new DynamoDocumentStore({ ..., now }));
 *
 * The factory must return a store that is EMPTY for the test's purposes (the
 * suite uses a fresh random partition / prefix per test, so a shared table is
 * fine) and that evaluates expiry with the injected `now`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConditionFailedError, MAX_DOC_BYTES, MAX_TRANSACT_BYTES, MAX_TRANSACT_OPS, StorageError, type DocumentStore, type ObjectStore } from "../storage.ts";
import { readAll } from "../memory.ts";

export interface ConformanceClock {
  now: () => number;
}

let counter = 0;
function unique(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function describeDocumentStore(name: string, factory: (clock: ConformanceClock) => Promise<DocumentStore>): void {
  describe(`DocumentStore conformance: ${name}`, () => {
    let store: DocumentStore;
    let offset = 0;
    const now = () => Date.now() + offset;
    const advance = (ms: number) => {
      offset += ms;
    };

    beforeAll(async () => {
      store = await factory({ now });
    });
    afterAll(async () => {
      await store?.close();
    });

    it("pings", async () => {
      await store.ping();
    });

    it("returns null for a missing document", async () => {
      expect(await store.get(unique("p"), "a")).toBeNull();
    });

    it("stores and reads back JSON data with version 1", async () => {
      const pk = unique("p");
      const data = { text: "héllo ✓", n: 1.5, flag: true, nothing: null, list: [1, "two", { three: 3 }], nested: { a: { b: [] } } };
      const before = now();
      const put = await store.put(pk, "a", data);
      expect(put).toMatchObject({ pk, sk: "a", version: 1, data });
      expect(put.updatedAt).toBeGreaterThanOrEqual(before - 5);
      expect(put.expiresAt).toBeUndefined();
      const got = await store.get(pk, "a");
      expect(got).toEqual(put);
    });

    it("increments the version on every put", async () => {
      const pk = unique("p");
      expect((await store.put(pk, "a", { n: 1 })).version).toBe(1);
      expect((await store.put(pk, "a", { n: 2 })).version).toBe(2);
      expect((await store.put(pk, "a", { n: 3 })).version).toBe(3);
      expect((await store.get<{ n: number }>(pk, "a"))?.data.n).toBe(3);
    });

    it("keeps partitions and sort keys separate", async () => {
      const p1 = unique("p");
      const p2 = unique("p");
      await store.put(p1, "a", { v: "p1a" });
      await store.put(p1, "b", { v: "p1b" });
      await store.put(p2, "a", { v: "p2a" });
      expect((await store.get<{ v: string }>(p1, "a"))?.data.v).toBe("p1a");
      expect((await store.get<{ v: string }>(p2, "a"))?.data.v).toBe("p2a");
      expect((await store.query(p2)).items).toHaveLength(1);
    });

    it("accepts every allowed key character", async () => {
      const pk = `${unique("p")}#A_z-0.9:@/x`;
      const sk = "A#b_c-d.e:f@g/h";
      await store.put(pk, sk, { ok: true });
      expect((await store.get(pk, sk))?.sk).toBe(sk);
      expect((await store.query(pk, { prefix: "A#b_" })).items).toHaveLength(1);
    });

    it("rejects invalid keys and data", async () => {
      const pk = unique("p");
      await expect(store.put(pk, "", { a: 1 })).rejects.toMatchObject({ code: "invalid_key" });
      await expect(store.put(pk, "has space", { a: 1 })).rejects.toMatchObject({ code: "invalid_key" });
      await expect(store.put("ünï", "a", { a: 1 })).rejects.toMatchObject({ code: "invalid_key" });
      await expect(store.put(pk, "a", "text" as unknown as object)).rejects.toMatchObject({ code: "invalid_data" });
      await expect(store.put(pk, "a", [1] as unknown as object)).rejects.toMatchObject({ code: "invalid_data" });
      await expect(store.put(pk, "a", { big: "x".repeat(MAX_DOC_BYTES) })).rejects.toMatchObject({ code: "too_large" });
      expect(await store.get(pk, "a")).toBeNull();
    });

    it("accepts a document just under the size limit", async () => {
      const pk = unique("p");
      const big = "x".repeat(MAX_DOC_BYTES - 64);
      await store.put(pk, "a", { big });
      expect((await store.get<{ big: string }>(pk, "a"))?.data.big.length).toBe(big.length);
    });

    describe("conditions", () => {
      it("put absent succeeds once and fails after", async () => {
        const pk = unique("p");
        await store.put(pk, "a", { n: 1 }, { condition: "absent" });
        await expect(store.put(pk, "a", { n: 2 }, { condition: "absent" })).rejects.toBeInstanceOf(ConditionFailedError);
        expect((await store.get<{ n: number }>(pk, "a"))?.data.n).toBe(1);
      });

      it("put absent lets exactly one of many concurrent writers win", async () => {
        const pk = unique("p");
        const results = await Promise.allSettled(
          Array.from({ length: 12 }, (_, n) => store.put(pk, "a", { n }, { condition: "absent" })),
        );
        const won = results.filter((r) => r.status === "fulfilled");
        expect(won).toHaveLength(1);
        for (const r of results) {
          if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ConditionFailedError);
        }
        expect((await store.get(pk, "a"))?.version).toBe(1);
      });

      it("put exists requires a live document", async () => {
        const pk = unique("p");
        await expect(store.put(pk, "a", { n: 1 }, { condition: "exists" })).rejects.toBeInstanceOf(ConditionFailedError);
        await store.put(pk, "a", { n: 1 });
        expect((await store.put(pk, "a", { n: 2 }, { condition: "exists" })).version).toBe(2);
      });

      it("put with a version is a compare-and-swap", async () => {
        const pk = unique("p");
        await expect(store.put(pk, "a", { n: 0 }, { condition: { version: 1 } })).rejects.toBeInstanceOf(ConditionFailedError);
        await store.put(pk, "a", { n: 1 });
        expect((await store.put(pk, "a", { n: 2 }, { condition: { version: 1 } })).version).toBe(2);
        await expect(store.put(pk, "a", { n: 3 }, { condition: { version: 1 } })).rejects.toBeInstanceOf(ConditionFailedError);
        expect((await store.get<{ n: number }>(pk, "a"))?.data.n).toBe(2);
      });

      it("compare-and-swap lets exactly one of many concurrent writers win", async () => {
        const pk = unique("p");
        await store.put(pk, "a", { n: -1 });
        const results = await Promise.allSettled(
          Array.from({ length: 12 }, (_, n) => store.put(pk, "a", { n }, { condition: { version: 1 } })),
        );
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect((await store.get(pk, "a"))?.version).toBe(2);
      });

      it("delete reports whether something was removed and honours conditions", async () => {
        const pk = unique("p");
        expect(await store.delete(pk, "a")).toBe(false);
        await store.put(pk, "a", { n: 1 });
        await expect(store.delete(pk, "a", { condition: { version: 7 } })).rejects.toBeInstanceOf(ConditionFailedError);
        expect(await store.get(pk, "a")).not.toBeNull();
        expect(await store.delete(pk, "a", { condition: { version: 1 } })).toBe(true);
        expect(await store.get(pk, "a")).toBeNull();
        await expect(store.delete(pk, "a", { condition: "exists" })).rejects.toBeInstanceOf(ConditionFailedError);
      });

      it("a put after a delete starts again at version 1", async () => {
        const pk = unique("p");
        await store.put(pk, "a", { n: 1 });
        await store.put(pk, "a", { n: 2 });
        await store.delete(pk, "a");
        expect((await store.put(pk, "a", { n: 3 }, { condition: "absent" })).version).toBe(1);
      });
    });

    describe("expiry", () => {
      it("hides a document at and after expiresAt", async () => {
        const pk = unique("p");
        const expiresAt = now() + 60_000;
        const put = await store.put(pk, "a", { n: 1 }, { expiresAt });
        expect(put.expiresAt).toBe(expiresAt);
        expect((await store.get(pk, "a"))?.expiresAt).toBe(expiresAt);
        expect((await store.query(pk)).items).toHaveLength(1);
        advance(60_000);
        expect(await store.get(pk, "a")).toBeNull();
        expect((await store.query(pk)).items).toHaveLength(0);
        expect(await store.delete(pk, "a")).toBe(false);
      });

      it("treats an expired document as absent for conditions and restarts its version", async () => {
        const pk = unique("p");
        await store.put(pk, "a", { n: 1 }, { expiresAt: now() + 1000 });
        await store.put(pk, "a", { n: 2 }, { expiresAt: now() + 1000 });
        advance(1000);
        await expect(store.put(pk, "a", { n: 3 }, { condition: "exists" })).rejects.toBeInstanceOf(ConditionFailedError);
        await expect(store.put(pk, "a", { n: 3 }, { condition: { version: 2 } })).rejects.toBeInstanceOf(ConditionFailedError);
        const again = await store.put(pk, "a", { n: 4 }, { condition: "absent" });
        expect(again.version).toBe(1);
        expect(again.expiresAt).toBeUndefined();
        expect((await store.get<{ n: number }>(pk, "a"))?.data.n).toBe(4);
      });

      it("a put without expiresAt clears an earlier expiry", async () => {
        const pk = unique("p");
        await store.put(pk, "a", { n: 1 }, { expiresAt: now() + 1000 });
        await store.put(pk, "a", { n: 2 });
        advance(5000);
        expect((await store.get<{ n: number }>(pk, "a"))?.data.n).toBe(2);
      });
    });

    describe("query", () => {
      async function seed(pk: string, keys: string[]): Promise<void> {
        await Promise.all(keys.map((sk) => store.put(pk, sk, { sk })));
      }
      const sks = (result: { items: { sk: string }[] }) => result.items.map((item) => item.sk);

      it("returns an empty page for an empty partition", async () => {
        expect(await store.query(unique("p"))).toEqual({ items: [] });
      });

      it("orders by sort key in byte order, both directions", async () => {
        const pk = unique("p");
        const keys = ["b", "a", "B", "a#1", "a#10", "a#2", "Z", "0", "a/b", "_"];
        await seed(pk, keys);
        const expected = [...keys].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
        expect(sks(await store.query(pk))).toEqual(expected);
        expect(sks(await store.query(pk, { reverse: true }))).toEqual([...expected].reverse());
      });

      it("filters by prefix and range", async () => {
        const pk = unique("p");
        await seed(pk, ["msg#001", "msg#002", "msg#003", "msg#010", "run#001", "m"]);
        expect(sks(await store.query(pk, { prefix: "msg#" }))).toEqual(["msg#001", "msg#002", "msg#003", "msg#010"]);
        expect(sks(await store.query(pk, { from: "msg#002", to: "msg#010" }))).toEqual(["msg#002", "msg#003"]);
        expect(sks(await store.query(pk, { prefix: "msg#", from: "msg#003" }))).toEqual(["msg#003", "msg#010"]);
        expect(sks(await store.query(pk, { prefix: "msg#", to: "msg#002", reverse: true }))).toEqual(["msg#001"]);
        expect(sks(await store.query(pk, { prefix: "nope" }))).toEqual([]);
      });

      it("pages with a cursor and omits the cursor on the last page", async () => {
        const pk = unique("p");
        const keys = Array.from({ length: 25 }, (_, n) => `k#${String(n).padStart(3, "0")}`);
        await seed(pk, keys);
        for (const reverse of [false, true]) {
          const seen: string[] = [];
          let cursor: string | undefined;
          let pages = 0;
          do {
            const page = await store.query(pk, { prefix: "k#", limit: 10, reverse, ...(cursor ? { cursor } : {}) });
            seen.push(...sks(page));
            cursor = page.cursor;
            pages++;
            expect(pages).toBeLessThan(10);
          } while (cursor);
          expect(seen).toEqual(reverse ? [...keys].reverse() : keys);
          expect(pages).toBeGreaterThanOrEqual(3);
        }
      });

      it("does not return a cursor when the page ends exactly at the last document", async () => {
        const pk = unique("p");
        await seed(pk, ["a", "b", "c"]);
        const first = await store.query(pk, { limit: 3 });
        expect(sks(first)).toEqual(["a", "b", "c"]);
        if (first.cursor) {
          // Allowed only if the follow-up page is empty and final.
          expect(await store.query(pk, { limit: 3, cursor: first.cursor })).toEqual({ items: [] });
        }
      });

      it("validates the limit", async () => {
        const pk = unique("p");
        await expect(store.query(pk, { limit: 0 })).rejects.toMatchObject({ code: "invalid_limit" });
        await expect(store.query(pk, { limit: 1001 })).rejects.toMatchObject({ code: "invalid_limit" });
      });

      it("returns full documents", async () => {
        const pk = unique("p");
        const put = await store.put(pk, "a", { hello: "world" });
        expect((await store.query(pk)).items).toEqual([put]);
      });
    });

    describe("transact", () => {
      it("applies puts, deletes and checks together", async () => {
        const pk = unique("p");
        await store.put(pk, "keep", { n: 1 });
        await store.put(pk, "gone", { n: 1 });
        await store.transact(pk, [
          { type: "check", sk: "keep", condition: { version: 1 } },
          { type: "put", sk: "new", data: { n: 1 }, condition: "absent" },
          { type: "put", sk: "keep2", data: { n: 2 } },
          { type: "delete", sk: "gone", condition: "exists" },
        ]);
        expect((await store.get(pk, "new"))?.version).toBe(1);
        expect((await store.get(pk, "keep"))?.version).toBe(1);
        expect(await store.get(pk, "gone")).toBeNull();
        expect((await store.get(pk, "keep2"))?.version).toBe(1);
      });

      it("writes nothing when any condition fails", async () => {
        const pk = unique("p");
        await store.put(pk, "a", { n: 1 });
        await expect(
          store.transact(pk, [
            { type: "put", sk: "b", data: { n: 1 } },
            { type: "delete", sk: "a" },
            { type: "check", sk: "missing", condition: "exists" },
          ]),
        ).rejects.toBeInstanceOf(ConditionFailedError);
        expect(await store.get(pk, "b")).toBeNull();
        expect((await store.get(pk, "a"))?.version).toBe(1);
      });

      it("increments versions and honours expiresAt on puts", async () => {
        const pk = unique("p");
        await store.put(pk, "a", { n: 1 });
        const expiresAt = now() + 30_000;
        await store.transact(pk, [
          { type: "put", sk: "a", data: { n: 2 }, condition: { version: 1 } },
          { type: "put", sk: "t", data: { n: 1 }, expiresAt },
        ]);
        expect((await store.get(pk, "a"))?.version).toBe(2);
        expect((await store.get(pk, "t"))?.expiresAt).toBe(expiresAt);
      });

      it("lets exactly one of two conflicting transactions win", async () => {
        const pk = unique("p");
        await store.put(pk, "counter", { n: 0 });
        const attempt = (who: string) =>
          store.transact(pk, [
            { type: "put", sk: "counter", data: { n: 1, who }, condition: { version: 1 } },
            { type: "put", sk: `claim#${who}`, data: { who }, condition: "absent" },
          ]);
        const results = await Promise.allSettled(["a", "b", "c", "d", "e", "f"].map(attempt));
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect((await store.query(pk, { prefix: "claim#" })).items).toHaveLength(1);
        expect((await store.get(pk, "counter"))?.version).toBe(2);
      });

      it("rejects empty, oversized and duplicate-key transactions", async () => {
        const pk = unique("p");
        await expect(store.transact(pk, [])).rejects.toBeInstanceOf(StorageError);
        await expect(
          store.transact(
            pk,
            Array.from({ length: MAX_TRANSACT_OPS + 1 }, (_, n) => ({ type: "put" as const, sk: `k${n}`, data: { n } })),
          ),
        ).rejects.toBeInstanceOf(StorageError);
        await expect(
          store.transact(pk, [
            { type: "put", sk: "a", data: { n: 1 } },
            { type: "delete", sk: "a" },
          ]),
        ).rejects.toBeInstanceOf(StorageError);
        expect((await store.query(pk)).items).toHaveLength(0);
      });

      it("rejects a transaction whose puts together exceed the size limit", async () => {
        const pk = unique("p");
        const each = Math.ceil(MAX_TRANSACT_BYTES / 5);
        await expect(
          store.transact(
            pk,
            Array.from({ length: 6 }, (_, n) => ({ type: "put" as const, sk: `k${n}`, data: { big: "x".repeat(each) } })),
          ),
        ).rejects.toMatchObject({ code: "too_large" });
        expect((await store.query(pk)).items).toHaveLength(0);
      });

      it("accepts the maximum number of operations", async () => {
        const pk = unique("p");
        await store.transact(
          pk,
          Array.from({ length: MAX_TRANSACT_OPS }, (_, n) => ({ type: "put" as const, sk: `k${String(n).padStart(2, "0")}`, data: { n } })),
        );
        expect((await store.query(pk)).items).toHaveLength(MAX_TRANSACT_OPS);
      });
    });
  });
}

export function describeObjectStore(name: string, factory: (clock: ConformanceClock) => Promise<ObjectStore>): void {
  describe(`ObjectStore conformance: ${name}`, () => {
    let store: ObjectStore;
    const text = (value: string) => new TextEncoder().encode(value);
    const stream = (chunks: Uint8Array[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });

    beforeAll(async () => {
      store = await factory({ now: Date.now });
    });
    afterAll(async () => {
      await store?.close();
    });

    it("pings", async () => {
      await store.ping();
    });

    it("returns null for a missing object", async () => {
      const key = `${unique("o")}/missing.bin`;
      expect(await store.get(key)).toBeNull();
      expect(await store.head(key)).toBeNull();
      expect(await store.delete(key)).toBe(false);
    });

    it("stores bytes with content type and metadata", async () => {
      const key = `${unique("o")}/a.txt`;
      const before = Date.now();
      const info = await store.put(key, text("hello"), { contentType: "text/plain", metadata: { owner: "atlas", "content-sha": "abc123" } });
      expect(info).toMatchObject({ key, size: 5, contentType: "text/plain", metadata: { owner: "atlas", "content-sha": "abc123" } });
      expect(info.etag.length).toBeGreaterThan(0);
      expect(Math.abs(info.updatedAt - before)).toBeLessThan(120_000);
      const got = await store.get(key);
      expect(got).not.toBeNull();
      expect(new TextDecoder().decode(await got!.bytes())).toBe("hello");
      expect(got).toMatchObject({ key, size: 5, contentType: "text/plain", metadata: { owner: "atlas", "content-sha": "abc123" }, etag: info.etag });
      expect(await store.head(key)).toMatchObject({ key, size: 5, etag: info.etag });
    });

    it("round-trips binary data through streams", async () => {
      const key = `${unique("o")}/blob.bin`;
      const bytes = new Uint8Array(300_000);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff;
      const info = await store.put(key, stream([bytes.subarray(0, 1000), bytes.subarray(1000, 150_000), bytes.subarray(150_000)]));
      expect(info.size).toBe(bytes.length);
      const got = await store.get(key);
      const read = await readAll(got!.body);
      expect(read.byteLength).toBe(bytes.length);
      expect(Buffer.from(read).equals(Buffer.from(bytes))).toBe(true);
    });

    it("reads a range of an object", async () => {
      const key = `${unique("o")}/ranged.bin`;
      const bytes = new Uint8Array(200_000);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 17 + 3) & 0xff;
      const info = await store.put(key, bytes, { contentType: "video/mp4" });
      const same = (read: Uint8Array, start: number, end: number) => Buffer.from(read).equals(Buffer.from(bytes.subarray(start, end + 1)));

      const middle = await store.get(key, { range: { start: 1000, end: 150_999 } });
      // The whole object's size and identity, not the range's.
      expect(middle).toMatchObject({ key, size: bytes.length, etag: info.etag, contentType: "video/mp4" });
      const read = await readAll(middle!.body);
      expect(read.byteLength).toBe(150_000);
      expect(same(read, 1000, 150_999)).toBe(true);

      expect(same(await (await store.get(key, { range: { start: 199_990 } }))!.bytes(), 199_990, 199_999)).toBe(true);
      expect(same(await (await store.get(key, { range: { start: 0, end: 0 } }))!.bytes(), 0, 0)).toBe(true);
      // An end past the last byte reads to the end.
      expect(same(await (await store.get(key, { range: { start: 199_000, end: 5_000_000 } }))!.bytes(), 199_000, 199_999)).toBe(true);
      // A start at or past the end reads nothing, and still describes the object.
      const past = await store.get(key, { range: { start: 200_000 } });
      expect(past).toMatchObject({ key, size: bytes.length });
      expect((await past!.bytes()).byteLength).toBe(0);
    });

    it("rejects an invalid range and finds no range of a missing object", async () => {
      const key = `${unique("o")}/ranged.bin`;
      await store.put(key, text("0123456789"));
      for (const range of [{ start: -1 }, { start: 1.5 }, { start: 5, end: 4 }, { start: 0, end: Number.NaN }]) {
        await expect(store.get(key, { range })).rejects.toMatchObject({ code: "invalid_range" });
      }
      expect(await store.get(`${unique("o")}/missing.bin`, { range: { start: 0, end: 9 } })).toBeNull();
      const empty = `${unique("o")}/empty`;
      await store.put(empty, new Uint8Array(0));
      expect((await (await store.get(empty, { range: { start: 0 } }))!.bytes()).byteLength).toBe(0);
    });

    it("stores an empty object", async () => {
      const key = `${unique("o")}/empty`;
      expect((await store.put(key, new Uint8Array(0))).size).toBe(0);
      expect((await (await store.get(key))!.bytes()).byteLength).toBe(0);
    });

    it("replaces content and changes the etag", async () => {
      const key = `${unique("o")}/a.txt`;
      const first = await store.put(key, text("one"), { metadata: { v: "1" } });
      const second = await store.put(key, text("second"));
      expect(second.etag).not.toBe(first.etag);
      expect(second.size).toBe(6);
      const head = await store.head(key);
      expect(head?.metadata).toEqual({});
      expect(head?.size).toBe(6);
    });

    it("ifAbsent refuses to overwrite", async () => {
      const key = `${unique("o")}/once`;
      await store.put(key, text("first"), { ifAbsent: true });
      await expect(store.put(key, text("second"), { ifAbsent: true })).rejects.toBeInstanceOf(ConditionFailedError);
      expect(new TextDecoder().decode(await (await store.get(key))!.bytes())).toBe("first");
    });

    it("deletes", async () => {
      const key = `${unique("o")}/a`;
      await store.put(key, text("x"));
      expect(await store.delete(key)).toBe(true);
      expect(await store.get(key)).toBeNull();
      expect(await store.delete(key)).toBe(false);
    });

    it("lists by prefix in key order with paging", async () => {
      const root = unique("o");
      const keys = Array.from({ length: 7 }, (_, n) => `${root}/dir/f${n}.txt`);
      await Promise.all([...keys, `${root}/other/x.txt`, `${root}/dir2/y.txt`].map((key) => store.put(key, text(key))));
      const all = await store.list(`${root}/dir/`);
      expect(all.items.map((item) => item.key)).toEqual(keys);
      expect(all.cursor).toBeUndefined();
      expect(all.items[0]).toMatchObject({ size: keys[0]!.length });
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await store.list(`${root}/dir/`, { limit: 3, ...(cursor ? { cursor } : {}) });
        seen.push(...page.items.map((item) => item.key));
        cursor = page.cursor;
        expect(++pages).toBeLessThan(6);
      } while (cursor);
      expect(seen).toEqual(keys);
      expect((await store.list(`${root}/nothing/`)).items).toEqual([]);
    });

    it("rejects invalid keys and metadata", async () => {
      await expect(store.put("/leading", text("x"))).rejects.toMatchObject({ code: "invalid_key" });
      await expect(store.put("a//b", text("x"))).rejects.toMatchObject({ code: "invalid_key" });
      await expect(store.put("a/../b", text("x"))).rejects.toMatchObject({ code: "invalid_key" });
      await expect(store.put("trailing/", text("x"))).rejects.toMatchObject({ code: "invalid_key" });
      await expect(store.put("has space", text("x"))).rejects.toMatchObject({ code: "invalid_key" });
      await expect(store.put(`${unique("o")}/a`, text("x"), { metadata: { "Bad Key": "v" } })).rejects.toMatchObject({ code: "invalid_metadata" });
    });

    it("signedUrl returns a URL string or null", async () => {
      const key = `${unique("o")}/signed.txt`;
      await store.put(key, text("signed"));
      const url = await store.signedUrl(key, { method: "GET", expiresInSeconds: 60 });
      if (url !== null) expect(() => new URL(url)).not.toThrow();
    });
  });
}
