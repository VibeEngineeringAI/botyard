import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describeObjectStore } from "@botyard/core/testing";
import { afterAll, expect, it } from "vitest";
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
