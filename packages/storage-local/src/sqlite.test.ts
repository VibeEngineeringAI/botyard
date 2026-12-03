import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, it, vi } from "vitest";
import { describeDocumentStore } from "@botyard/core/testing";
import { SqliteDocumentStore } from "./sqlite.ts";

const root = await mkdtemp(join(tmpdir(), "botyard-storage-local-sqlite-"));
afterAll(() => rm(root, { recursive: true, force: true }));
describeDocumentStore("sqlite", async ({ now }) => new SqliteDocumentStore({ path: join(root, "contract.db"), now }));

it("preserves data across close and reopen", async () => {
  const path = join(root, "reopen.db");
  const first = new SqliteDocumentStore({ path });
  const doc = await first.put("p", "a", { value: "saved" });
  await first.close();
  const second = new SqliteDocumentStore({ path });
  try {
    expect(await second.get("p", "a")).toEqual(doc);
  } finally {
    await second.close();
  }
});

it("reuses prepared reads and query shapes with fresh bindings", async () => {
  const store = new SqliteDocumentStore({ path: ":memory:" });
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    await store.put("p", "a", { value: 1 });
    await store.put("p", "b", { value: 2 });
    prepare.mockClear();
    for (const [key, value] of [["a", 1], ["b", 2]] as const) {
      expect((await store.get("p", key))?.data).toEqual({ value });
      expect((await store.query("p", { prefix: key })).items.map(doc => doc.data)).toEqual([{ value }]);
    }
    expect(prepare).toHaveBeenCalledTimes(2);
  } finally {
    prepare.mockRestore();
    await store.close();
  }
});

it("evicts the least recently used statement when the cache fills", async () => {
  const store = new SqliteDocumentStore({ path: ":memory:" });
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    // Exercise capacity directly because the public query builder has fewer than 64 shapes.
    store["prepare"]("SELECT 0");
    store["prepare"]("SELECT 1");
    for (let n = 2; n < 64; n++) store["prepare"](`SELECT ${n}`);
    store["prepare"]("SELECT 0");
    store["prepare"]("SELECT 64");
    prepare.mockClear();
    store["prepare"]("SELECT 0");
    store["prepare"]("SELECT 1");
    expect(prepare.mock.calls).toEqual([["SELECT 1"]]);
  } finally {
    prepare.mockRestore();
    await store.close();
  }
});

it.each(["absent", { version: 1 }] as const)("serializes competing processes with condition %j", async condition => {
  const path = join(root, typeof condition + ".db");
  if (typeof condition === "object") {
    const seed = new SqliteDocumentStore({ path });
    try {
      await seed.put("p", "a", {});
    } finally {
      await seed.close();
    }
  }
  const script = `
    import { SqliteDocumentStore } from "./sqlite.ts";
    console.log("ready");
    for await (const _ of process.stdin) break;
    const store = new SqliteDocumentStore({ path: process.argv[1] });
    try {
      await store.put("p", "a", { pid: process.pid }, { condition: JSON.parse(process.argv[2]) });
    } catch (error) {
      if (error.code !== "condition_failed") throw error;
      process.exitCode = 2;
    } finally {
      await store.close();
    }
  `;
  const children = Array.from({ length: 2 }, () => spawn(process.execPath,
    ["--input-type=module", "-e", script, path, JSON.stringify(condition)],
    { cwd: import.meta.dirname, stdio: ["pipe", "pipe", "inherit"] }));
  try {
    const results = children.map(child => once(child, "exit"));
    await Promise.all(children.map((child, i) => Promise.race([
      once(child.stdout, "data"), results[i]!.then(() => { throw new Error("Writer exited before the race."); }),
    ])));
    children.forEach(child => child.stdin.end("go"));
    expect((await Promise.all(results)).map(([code]) => code).sort()).toEqual([0, 2]);
    const store = new SqliteDocumentStore({ path });
    try {
      expect((await store.get("p", "a"))?.version).toBe(condition === "absent" ? 1 : 2);
    } finally {
      await store.close();
    }
  } finally {
    children.forEach(child => child.kill());
  }
});

it("sweeps expired rows from other partitions during a later write", async () => {
  const path = join(root, "expiry.db");
  let time = 100;
  const store = new SqliteDocumentStore({ path, now: () => time });
  const reader = new DatabaseSync(path);
  const count = () => reader.prepare("SELECT COUNT(*) AS n FROM documents WHERE pk = 'old'").get()?.n;
  try {
    await store.put("old", "x", {}, { expiresAt: 200 });
    expect(count()).toBe(1);
    time += 60_000;
    await store.put("new", "y", {});
    expect(count()).toBe(0);
  } finally {
    reader.close();
    await store.close();
  }
});

it("reports a blocked writer promptly and recovers when the lock is released", async () => {
  const path = join(root, "ping-lock.db");
  const store = new SqliteDocumentStore({ path });
  const locker = new DatabaseSync(path);
  try {
    await store.put("p", "a", { ok: true });
    locker.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    await expect(store.ping()).rejects.toThrow(/locked/i);
    expect(performance.now() - started).toBeLessThan(1000);
    locker.exec("ROLLBACK");
    await store.ping();
    await store.ping();
    expect((await store.get("p", "a"))?.data).toEqual({ ok: true });
  } finally {
    try { locker.exec("ROLLBACK"); } catch { /* ignore */ }
    locker.close();
    await store.close();
  }
});

it("does not run expiry sweep on failed CAS rollbacks and bounds each sweep batch to 500 rows", async () => {
  const path = join(root, "bounded-sweep.db");
  let time = 100;
  const store = new SqliteDocumentStore({ path, now: () => time });
  const reader = new DatabaseSync(path);
  const countExpired = () => Number(reader.prepare("SELECT COUNT(*) AS n FROM documents WHERE pk = 'exp'").get()?.n);
  try {
    await store.put("live", "k", { v: 1 });
    for (let i = 0; i < 650; i++) {
      await store.put("exp", `k${String(i).padStart(4, "0")}`, { i }, { expiresAt: 200 });
    }
    expect(countExpired()).toBe(650);
    time += 60_000;
    // A failed CAS must roll back without executing the expiry sweep.
    await expect(store.put("live", "k", { v: 2 }, { condition: "absent" })).rejects.toMatchObject({ code: "condition_failed" });
    expect(countExpired()).toBe(650);
    // A committed write sweeps at most 500 expired rows outside the write transaction.
    await store.put("live", "k2", { v: 1 });
    expect(countExpired()).toBe(150);
    time += 60_000;
    await store.put("live", "k3", { v: 1 });
    expect(countExpired()).toBe(0);
  } finally {
    reader.close();
    await store.close();
  }
});

it("readOnly mode opens without mutating schema/WAL, skips expiry sweeps, and rejects writes", async () => {
  const path = join(root, "read-only.db");
  const writer = new SqliteDocumentStore({ path, now: () => 100 });
  try {
    await writer.put("p", "live", { ok: true });
    await writer.put("p", "expired", { old: true }, { expiresAt: 200 });
  } finally {
    await writer.close();
  }

  const reader = new SqliteDocumentStore({ path, now: () => 100_000, readOnly: true });
  try {
    expect((await reader.get("p", "live"))?.data).toEqual({ ok: true });
    expect(await reader.get("p", "expired")).toBeNull();
    expect((await reader.query("p")).items.map(doc => doc.sk)).toEqual(["live"]);
    await reader.ping();
    await expect(reader.put("p", "new", { x: 1 })).rejects.toMatchObject({ code: "read_only" });
    await expect(reader.delete("p", "live")).rejects.toMatchObject({ code: "read_only" });
    await expect(reader.transact("p", [{ type: "put", sk: "new", data: { x: 1 } }])).rejects.toMatchObject({ code: "read_only" });
  } finally {
    await reader.close();
  }

  const raw = new DatabaseSync(path, { readOnly: true });
  try {
    expect(Number(raw.prepare("SELECT COUNT(*) AS n FROM documents WHERE sk = 'expired'").get()?.n)).toBe(1);
  } finally {
    raw.close();
  }
});
