import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, it } from "vitest";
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
