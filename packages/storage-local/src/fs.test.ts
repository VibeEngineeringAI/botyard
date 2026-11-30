import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describeObjectStore } from "@botyard/core/testing";
import { afterAll, expect, it, vi } from "vitest";
import { FsObjectStore } from "./fs.ts";

const root = await mkdtemp(join(tmpdir(), "botyard-storage-local-fs-"));
afterAll(() => rm(root, { recursive: true, force: true }));
describeObjectStore("fs", async ({ now }) => new FsObjectStore({ root: join(root, "contract"), now }));

it("rejects escaping paths for every key-based operation", async () => {
  const store = new FsObjectStore({ root: join(root, "paths") });
  for (const key of ["../escape", "/tmp/escape", "a/../../escape", "a\\..\\escape"]) {
    for (const op of [store.put(key, new Uint8Array()), store.head(key), store.get(key), store.delete(key),
      store.signedUrl(key, { method: "GET", expiresInSeconds: 30 })]) {
      await expect(op).rejects.toMatchObject({ code: "invalid_key" });
    }
  }
});

it("publishes once across instances and keeps an open reader on its original version", async () => {
  const dir = join(root, "race");
  const writers = Array.from({ length: 8 }, () => new FsObjectStore({ root: dir }));
  const results = await Promise.allSettled(writers.map((store, n) =>
    store.put("a", Buffer.alloc(1024 * 1024, n), { ifAbsent: true, metadata: { n: String(n) } })));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  for (const result of results) if (result.status === "rejected") expect(result.reason.code).toBe("condition_failed");
  const store = writers[0]!;
  const original = (await store.get("a"))!;
  await store.put("a", Buffer.from("replacement"));
  expect(Buffer.from(await original.bytes()).equals(Buffer.alloc(original.size, Number(original.metadata.n)))).toBe(true);
  expect(await readdir(dir)).toHaveLength(1);
});

it("leaves the previous version intact when an upload stream fails", async () => {
  const dir = join(root, "interrupted");
  const store = new FsObjectStore({ root: dir });
  const original = await store.put("a", Buffer.from("complete"));
  const broken = new ReadableStream<Uint8Array>({ pull() { throw new Error("Upload interrupted."); } });
  await expect(store.put("a", broken)).rejects.toThrow("Upload interrupted.");
  expect(await store.head("a")).toEqual(original);
  expect(await readdir(dir)).toHaveLength(1);
});

it("streams 50 MiB in each direction with bounded live buffer memory", async () => {
  const { stdout } = await promisify(execFile)(process.execPath,
    ["--expose-gc", "stream-memory.fixture.ts", join(root, "large")], { cwd: import.meta.dirname });
  const result = JSON.parse(stdout);
  expect(result.size).toBe(50 * 1024 * 1024);
  expect(result.read).toBe(result.size);
  expect(result.actualHash).toBe(result.expectedHash);
  expect(result.peak).toBeLessThan(12 * 1024 * 1024);
});

it("lists a page without reading objects outside it", async () => {
  const dir = join(root, "paged");
  const store = new FsObjectStore({ root: dir });
  for (let i = 0; i < 10; i++) await store.put(`a/${i}`, Buffer.from(String(i)));
  const before = new Set(await readdir(dir));
  await store.put("a/9-late", Buffer.from("late"));
  const [late] = (await readdir(dir)).filter((name) => !before.has(name));
  // A damaged object far from the first page must not be opened to list it.
  await writeFile(join(dir, late!), "");
  const reads = vi.spyOn(store as unknown as { headPath(path: string): Promise<unknown> }, "headPath");
  const page = await store.list("a/", { limit: 3 });
  expect(reads).toHaveBeenCalledTimes(3);
  expect(page.items.map((item) => item.key)).toEqual(["a/0", "a/1", "a/2"]);
  const next = await store.list("a/", { limit: 3, cursor: page.cursor });
  expect(reads).toHaveBeenCalledTimes(6);
  expect(next.items.map((item) => item.key)).toEqual(["a/3", "a/4", "a/5"]);
});

it("still reads, lists and replaces objects stored under the earlier hashed names", async () => {
  const dir = join(root, "legacy");
  const store = new FsObjectStore({ root: dir });
  await store.put("old/key", Buffer.from("old"), { metadata: { v: "1" } });
  const [name] = await readdir(dir);
  await rename(join(dir, name!), join(dir, createHash("sha256").update("old/key").digest("hex") + ".obj"));
  expect(Buffer.from(await (await store.get("old/key"))!.bytes()).toString()).toBe("old");
  expect((await store.list("old/")).items.map((item) => item.key)).toEqual(["old/key"]);
  await expect(store.put("old/key", Buffer.from("x"), { ifAbsent: true })).rejects.toMatchObject({ code: "condition_failed" });
  await store.put("old/key", Buffer.from("new"));
  expect(await readdir(dir)).toHaveLength(1);
  expect((await store.list("old/")).items.map((item) => item.key)).toEqual(["old/key"]);
  expect(Buffer.from(await (await store.get("old/key"))!.bytes()).toString()).toBe("new");
  const long = "l/" + "x".repeat(400);
  await store.put(long, Buffer.from("long"));
  expect((await store.list("l/")).items.map((item) => item.key)).toEqual([long]);
  expect(await store.delete("old/key")).toBe(true);
  expect(await store.delete(long)).toBe(true);
  expect(await readdir(dir)).toHaveLength(0);
});

it("sweeps stale orphaned temp files asynchronously on startup while keeping recent ones", async () => {
  const dir = join(root, "stale-tmp");
  await mkdir(dir, { recursive: true });
  const stale = join(dir, "stale.tmp");
  const fresh = join(dir, "fresh.tmp");
  await writeFile(stale, "orphan");
  await writeFile(fresh, "in-flight");
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(stale, twoHoursAgo, twoHoursAgo);
  new FsObjectStore({ root: dir });
  await vi.waitFor(async () => {
    expect(await readdir(dir)).toEqual(["fresh.tmp"]);
  });
});

it("aborts in-flight stream puts via signal and cleans up temp files", async () => {
  const dir = join(root, "abort-put");
  const store = new FsObjectStore({ root: dir });
  const original = await store.put("a", Buffer.from("original"));
  const controller = new AbortController();
  const stalled = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(Buffer.from("partial"));
    },
    pull() {
      return new Promise(() => {});
    },
  });
  const pending = store.put("a", stalled, { signal: controller.signal });
  setTimeout(() => controller.abort(new Error("Upload cancelled")), 10);
  await expect(pending).rejects.toThrow("Upload cancelled");
  expect(await store.head("a")).toEqual(original);
  expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

it("readOnly mode skips stale temp sweeps, leaves missing dirs uncreated, and rejects writes", async () => {
  const dir = join(root, "read-only");
  const writer = new FsObjectStore({ root: dir });
  await writer.put("doc/a", Buffer.from("hello"));
  const stale = join(dir, "stale.tmp");
  await writeFile(stale, "orphan");
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(stale, twoHoursAgo, twoHoursAgo);

  const reader = new FsObjectStore({ root: dir, readOnly: true });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(Buffer.from(await (await reader.get("doc/a"))!.bytes()).toString()).toBe("hello");
  expect((await reader.list("doc/")).items.map((item) => item.key)).toEqual(["doc/a"]);
  await reader.ping();
  await expect(reader.put("doc/b", Buffer.from("nope"))).rejects.toMatchObject({ code: "read_only" });
  await expect(reader.delete("doc/a")).rejects.toMatchObject({ code: "read_only" });
  expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual(["stale.tmp"]);

  const missing = join(root, "never-created-ro");
  const missingReader = new FsObjectStore({ root: missing, readOnly: true });
  await expect(missingReader.ping()).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readdir(missing)).rejects.toMatchObject({ code: "ENOENT" });
});
