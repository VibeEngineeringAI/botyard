// A disk change whose only copy is the local disk, the save of it failing at shutdown, and a
// restart on a fresh data folder (Kubernetes emptyDir): the earlier saved copy comes back, the
// loss is recorded, and nothing claims the change was recovered. Real SQLite and files.
import { mkdtemp, open, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerSpec, MemoryObjectStore, keys, type ComputerEvent, type ObjectStore } from "@botyard/core";
import { FsObjectStore, SqliteDocumentStore } from "@botyard/storage-local";
import { createApp, type BotyardApp } from "../../app.ts";
import { SERVICE_VIEWER } from "../../lib/auth.ts";
import { shutdownBudgetMs } from "./coordinator.ts";
import { coordinatorModule } from "./index.ts";
import { MockProvider } from "./mock.ts";

const dirs: string[] = [];
const apps: BotyardApp[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function dir() {
  const path = await mkdtemp(join(tmpdir(), "botyard-snapshot-loss-"));
  dirs.push(path);
  return path;
}

type Upload = "ok" | "fail" | "hang";
type State = { sqlite: string; objects: string; upload: Upload; download?: "ok" | "fail"; started?: () => void };
/** A mock whose guests can be made to ignore poweroff. */
class StubbornProvider extends MockProvider {
  hangStop = false;
  override async boot(...args: Parameters<MockProvider["boot"]>) {
    const guest = await super.boot(...args);
    const stop = guest.stop.bind(guest);
    guest.stop = () => this.hangStop ? new Promise(() => {}) : stop();
    return guest;
  }
}
/** One server process: fresh store handles on the shared files, and its own data folder. */
async function server(state: State, dataDir: string, provider = new StubbornProvider(), hostId = "one", env: Record<string, string> = {}, objectsOverride?: ObjectStore) {
  const docs = new SqliteDocumentStore({ path: state.sqlite });
  const objects: ObjectStore = objectsOverride ?? new FsObjectStore({ root: state.objects });
  const get = objects.get.bind(objects);
  objects.get = async key => {
    const found = await get(key);
    if (!found || state.download !== "fail") return found;
    // Hand over the first part, then fail, as a store whose connection drops midway does.
    const reader = found.body.getReader();
    const first = await reader.read();
    return { ...found, body: new ReadableStream<Uint8Array>({
      start(controller) { if (!first.done) controller.enqueue(first.value); },
      async pull(controller) {
        await reader.cancel();
        controller.error(new Error("The object store connection dropped."));
      },
    }) };
  };
  const put = objects.put.bind(objects);
  objects.put = async (key, body, options) => {
    if (state.upload === "ok") return put(key, body, options);
    state.started?.();
    // Take part of the upload, as a store that fails midway does.
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    if (state.upload === "hang") await new Promise(() => {});
    await reader.cancel();
    throw new Error("The object store is unavailable.");
  };
  const app = await createApp({ modules: [coordinatorModule(provider)], docs, objects, silent: true, testViewers: true, testDefaultViewer: SERVICE_VIEWER,
    config: { dataDir, hostId, documents: "sqlite", objects: "fs", secretKey: "test-secret-key-test-secret-key-0000", env: { BOTYARD_COMPUTERS: "mock", ...env } } });
  apps.push(app);
  return { app, docs, objects, provider, service: app.ctx.services.coordinator! };
}
const holder = { holder: "test" };
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString();
const stored = async (docs: SqliteDocumentStore, id: string) => (await docs.get<Record<string, unknown>>(keys.workspace, keys.computer(id)))!.data;

async function savedOldThenWroteNew(state: Parameters<typeof server>[0], dataDir: string) {
  const first = await server(state, dataDir);
  await first.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
  const lease = await first.service.acquire("a", holder);
  await lease.writeFile("/data", "old");
  await lease.release();
  const saved = await first.service.stop(lease.computerId);
  expect(saved.state).toBe("stopped");
  const again = await first.service.acquire("a", holder);
  await again.writeFile("/data", "new");
  await again.release();
  return { first, id: lease.computerId, oldKey: saved.lastSnapshot!.key };
}
async function snapshotKeys(objects: ObjectStore, id: string) {
  return (await objects.list(`computers/${id}/`)).items.map(item => item.key);
}
/** Makes the next database transaction that stages an event of `type` fail once, after (or instead of) committing. */
function dropOnce(docs: SqliteDocumentStore, type: string, commit: boolean) {
  const transact = docs.transact.bind(docs);
  let armed = true;
  docs.transact = async (pk, ops) => {
    const hit = armed && ops.some(op => op.type === "put" && (op.data as { type?: unknown } | undefined)?.type === type);
    if (hit) armed = false;
    if (!hit || commit) await transact(pk, ops);
    if (hit) throw new Error("The connection to the database dropped.");
  };
}
/** Makes the next transaction that stages an event of `type` lose its version race: the record changes just before it. */
function conflictOnce(docs: SqliteDocumentStore, type: string, id: string) {
  const transact = docs.transact.bind(docs);
  let armed = true;
  docs.transact = async (pk, ops) => {
    if (armed && ops.some(op => op.type === "put" && (op.data as { type?: unknown } | undefined)?.type === type)) {
      armed = false;
      const current = (await docs.get(keys.workspace, keys.computer(id)))!;
      await docs.put(keys.workspace, keys.computer(id), current.data);
    }
    await transact(pk, ops);
  };
}

it("keeps the last good snapshot when the shutdown save fails, withholds an older start on a fresh data folder, and starts from it only once an admin gives the disk up", async () => {
  const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
  const { first, id, oldKey } = await savedOldThenWroteNew(state, await dir());

  state.upload = "fail";
  await first.app.close();

  // Reopen the files as the next process would, on a new, empty data folder.
  state.upload = "ok";
  const second = await server(state, await dir());
  const record = await stored(second.docs, id);
  expect(record).toMatchObject({ state: "failed", lastSnapshot: { key: oldKey }, unsavedSince: expect.any(Number),
    error: expect.stringContaining("saving its disk failed") });
  expect(await snapshotKeys(second.objects, id)).toEqual([oldKey]);
  const failure = (await second.service.events({ computerId: id }))[0]!;
  expect(failure).toMatchObject({ type: "failed", detail: "Saving the disk failed." });
  // The API shape does not carry the internal marker.
  expect(await second.service.get(id)).not.toHaveProperty("unsavedSince");

  // The only copy of "new" was on the lost folder: nothing starts from the older copy unasked.
  const generation = (record.diskWriter as { generation: string }).generation;
  await expect(second.service.acquire("a", holder)).rejects.toMatchObject({ code: "not_running",
    message: `Its latest disk was written on this server, which no longer has it, and it was not saved, so the computer was not started from an older copy. To give up its unsaved changes and start from the last saved copy, an admin sets BOTYARD_COMPUTER_ABANDON_DISK=${id}:${generation} on this server and restarts it.` });
  expect(await stored(second.docs, id)).toMatchObject({ state: "failed", lastSnapshot: { key: oldKey }, diskWriter: { generation } });
  await second.app.close();

  const third = await server(state, await dir(), undefined, "one", { BOTYARD_COMPUTER_ABANDON_DISK: `${id}:${generation}` });
  const lease = await third.service.acquire("a", holder);
  expect(text(await lease.readFile("/data"))).toBe("old");
  const events: ComputerEvent[] = await third.service.events({ computerId: id });
  expect(events.find(e => e.type === "restored")?.detail).toBe("An admin gave up the latest disk, so the computer started from the last saved copy. Changes made after that copy are not on it.");
  expect(events.map(e => e.detail ?? "").join(" ")).not.toMatch(/recovered/i);
  expect(await stored(third.docs, id)).not.toHaveProperty("unsavedSince");
});

it("boots the newer local disk when the data folder survived the failed save", async () => {
  const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
  const dataDir = await dir();
  const { first, id } = await savedOldThenWroteNew(state, dataDir);
  state.upload = "fail";
  await first.app.close();
  state.upload = "ok";
  const second = await server(state, dataDir);
  const lease = await second.service.acquire("a", holder);
  expect(text(await lease.readFile("/data"))).toBe("new");
  const events = await second.service.events({ computerId: id });
  expect(events.some(e => e.type === "restored")).toBe(false);
  // The changes are still unsaved until the next save succeeds.
  expect(await stored(second.docs, id)).toHaveProperty("unsavedSince");
  await lease.release();
  await second.service.stop(id);
  expect(await stored(second.docs, id)).not.toHaveProperty("unsavedSince");
});

it("records the unsaved disk when shutdown runs out of time mid-upload", async () => {
  let started!: () => void;
  const uploading = new Promise<void>(resolve => { started = resolve; });
  const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload, started };
  const { first, id, oldKey } = await savedOldThenWroteNew(state, await dir());
  state.upload = "hang";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const closing = first.service.shutdown().then(() => undefined, (error: Error) => error);
  await uploading;
  await vi.advanceTimersByTimeAsync(shutdownBudgetMs);
  expect((await closing)?.message).toBe("Computer shutdown timed out.");
  vi.useRealTimers();
  const record = await stored(first.docs, id);
  expect(record).toMatchObject({ state: "failed", lastSnapshot: { key: oldKey }, unsavedSince: expect.any(Number),
    error: expect.stringContaining("before this computer's disk was saved") });
  expect((await first.service.events({ computerId: id }))[0]).toMatchObject({ type: "failed", detail: "Shutdown ran out of time before the disk was saved." });
});

it("withholds a used computer that was never saved on a fresh data folder until its disk is given up", async () => {
  const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
  const first = await server(state, await dir());
  await first.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
  const lease = await first.service.acquire("a", holder);
  await lease.writeFile("/data", "only copy");
  await lease.release();
  await first.service.stop(lease.computerId, { snapshot: false });
  await first.app.close();
  const second = await server(state, await dir());
  await expect(second.service.acquire("a", holder)).rejects.toMatchObject({ message: expect.stringContaining("start from an empty disk") });
  const { generation } = (await stored(second.docs, lease.computerId)).diskWriter as { generation: string };
  await second.app.close();
  const third = await server(state, await dir(), undefined, "one", { BOTYARD_COMPUTER_ABANDON_DISK: `${lease.computerId}:${generation}` });
  const again = await third.service.acquire("a", holder);
  await expect(again.readFile("/data")).rejects.toThrow();
  const booted = (await third.service.events({ computerId: lease.computerId })).find(e => e.type === "booted");
  expect(booted?.detail).toBe("An admin gave up the latest disk, so the computer started from an empty disk. Changes made after that copy are not on it.");
});

it("restores a current powered-off snapshot on a fresh data folder without a loss note", async () => {
  const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
  const first = await server(state, await dir());
  await first.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
  const lease = await first.service.acquire("a", holder);
  await lease.writeFile("/data", "saved");
  await lease.release();
  await first.app.close();
  const second = await server(state, await dir());
  const again = await second.service.acquire("a", holder);
  expect(text(await again.readFile("/data"))).toBe("saved");
  const events = await second.service.events({ computerId: lease.computerId });
  expect(events.find(e => e.type === "restored")?.detail).toBeUndefined();
  expect(events.find(e => e.type === "booted")?.detail).toBeUndefined();
});

it("records the unsaved disk when the guest does not power off", async () => {
  const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
  const { first, id, oldKey } = await savedOldThenWroteNew(state, await dir());
  first.provider.hangStop = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stopping = first.service.stop(id).then(() => undefined, (error: Error) => error);
  await vi.advanceTimersByTimeAsync(20_000);
  expect((await stopping)?.message).toBe("Guest poweroff timed out.");
  vi.useRealTimers();
  expect(await stored(first.docs, id)).toMatchObject({ state: "failed", lastSnapshot: { key: oldKey }, unsavedSince: expect.any(Number),
    error: expect.stringContaining("Its latest changes are only in the local disk") });
  expect((await first.service.events({ computerId: id }))[0]).toMatchObject({ type: "failed", detail: "It did not power off and its disk was not saved." });
});

describe("archiving a computer that is already off", () => {
  async function stoppedWithoutSave(state: Parameters<typeof server>[0]) {
    const first = await server(state, await dir());
    await first.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    const lease = await first.service.acquire("a", holder);
    await lease.writeFile("/kept", "old");
    await lease.release();
    const saved = await first.service.stop(lease.computerId);
    const again = await first.service.acquire("a", holder);
    await again.writeFile("/kept", "new");
    await again.release();
    return { first, id: lease.computerId, oldKey: saved.lastSnapshot!.key };
  }
  async function readOnNewHost(state: Parameters<typeof server>[0]) {
    const next = await server(state, await dir());
    const lease = await next.service.acquire("a", holder);
    return text(await lease.readFile("/kept"));
  }

  it("keeps an intentional stop without a snapshot, and saves the newer disk when archiving asks", async () => {
    const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
    const { first, id, oldKey } = await stoppedWithoutSave(state);
    const stopped = await first.service.stop(id, { force: true, snapshot: false });
    expect(stopped).toMatchObject({ state: "stopped", lastSnapshot: { key: oldKey } });
    // A later stop that does not ask for a snapshot changes nothing.
    expect((await first.service.stop(id)).lastSnapshot?.key).toBe(oldKey);
    const archived = await first.service.stop(id, { force: true, snapshot: true, reason: "bot-archived" });
    expect(archived.state).toBe("stopped");
    expect(archived.lastSnapshot?.key).not.toBe(oldKey);
    expect(await snapshotKeys(first.objects, id)).toEqual([archived.lastSnapshot!.key]);
    // Saved powered off: asking again uploads nothing more.
    expect((await first.service.stop(id, { force: true, snapshot: true })).lastSnapshot?.key).toBe(archived.lastSnapshot!.key);
    await first.app.close();
    expect(await readOnNewHost(state)).toBe("new");
  });

  it("fails the archive plainly when the save fails, keeps the old snapshot, and succeeds on retry", async () => {
    const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
    const { first, id, oldKey } = await stoppedWithoutSave(state);
    state.upload = "fail";
    await expect(first.service.stop(id, { force: true })).rejects.toThrow("saving its disk failed");
    expect((await first.service.get(id))?.state).toBe("failed");
    await expect(first.service.stop(id, { force: true, snapshot: true, reason: "bot-archived" })).rejects.toMatchObject({ code: "not_running",
      message: expect.stringMatching(/^The bot is archived, but its computer's disk was not saved\. The computer is off but saving its disk failed\..* Archive the bot again to retry\.$/) });
    expect(await stored(first.docs, id)).toMatchObject({ state: "failed", lastSnapshot: { key: oldKey }, unsavedSince: expect.any(Number) });
    expect(await snapshotKeys(first.objects, id)).toEqual([oldKey]);
    state.upload = "ok";
    const archived = await first.service.stop(id, { force: true, snapshot: true, reason: "bot-archived" });
    expect(archived).toMatchObject({ state: "stopped" });
    expect(archived.error).toBeUndefined();
    expect(await stored(first.docs, id)).not.toHaveProperty("unsavedSince");
    await first.app.close();
    expect(await readOnNewHost(state)).toBe("new");
  });

  it("leaves the snapshot route's contract for a stopped computer as it was", async () => {
    const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
    const { first, id } = await stoppedWithoutSave(state);
    await first.service.stop(id, { force: true, snapshot: false });
    await expect(first.service.snapshot(id)).rejects.toMatchObject({ code: "not_running" });
  });

  it("still saves after this server restarts on the same data folder", async () => {
    const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
    const dataDir = await dir();
    const first = await server(state, dataDir);
    await first.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    const lease = await first.service.acquire("a", holder);
    await lease.writeFile("/kept", "new");
    await lease.release();
    await first.service.stop(lease.computerId, { force: true, snapshot: false });
    await first.app.close();
    const again = await server(state, dataDir);
    const archived = await again.service.stop(lease.computerId, { force: true, snapshot: true, reason: "bot-archived" });
    expect(archived.lastSnapshot).toBeDefined();
    await again.app.close();
    expect(await readOnNewHost(state)).toBe("new");
  });

  it("refuses conservatively for a computer last booted before writers were recorded", async () => {
    const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
    const { first, id, oldKey } = await stoppedWithoutSave(state);
    await first.service.stop(id, { force: true, snapshot: false });
    const doc = (await first.docs.get<Record<string, unknown>>(keys.workspace, keys.computer(id)))!;
    const { diskWriter: _writer, ...legacy } = doc.data;
    await first.docs.put(keys.workspace, keys.computer(id), legacy, { condition: { version: doc.version } });
    await expect(first.service.stop(id, { force: true, snapshot: true, reason: "bot-archived" })).rejects.toMatchObject({
      message: expect.stringContaining("cannot confirm that its copy of the disk is the latest") });
    expect(await snapshotKeys(first.objects, id)).toEqual([oldKey]);
  });

  it("refuses to claim a save when this server has no copy of the latest disk", async () => {
    const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
    const { first, id, oldKey } = await stoppedWithoutSave(state);
    await first.service.stop(id, { force: true, snapshot: false });
    await first.app.close();
    const fresh = await server(state, await dir());
    await expect(fresh.service.stop(id, { force: true, snapshot: true, reason: "bot-archived" })).rejects.toMatchObject({ code: "not_running",
      message: "The bot is archived, but its computer's disk was not saved. This server no longer has the disk the computer last wrote, so nothing was saved. The earlier saved copy is kept. Changes made after the last save are not in it." });
    expect((await fresh.service.get(id))?.lastSnapshot?.key).toBe(oldKey);
  });
});

it("refuses to publish a stale local disk when another host wrote the latest one", async () => {
  const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
  const a = await server(state, await dir(), undefined, "host-a");
  await a.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
  let lease = await a.service.acquire("a", holder);
  await lease.writeFile("/kept", "NEW");
  await lease.release();
  const savedNew = await a.service.stop(lease.computerId);
  const id = lease.computerId;

  const bDir = await dir();
  let b = await server(state, bDir, undefined, "host-b");
  lease = await b.service.acquire("a", holder);
  expect(text(await lease.readFile("/kept"))).toBe("NEW");
  await lease.writeFile("/kept", "LATEST");
  await lease.release();
  await b.service.stop(id, { force: true, snapshot: false });

  // A still has its disk from the NEW save, and its stamp still names that snapshot.
  await expect(a.service.stop(id, { force: true, snapshot: true, reason: "bot-archived" })).rejects.toMatchObject({
    message: expect.stringContaining("host-b"),
  });
  expect((await a.service.get(id))?.lastSnapshot?.key).toBe(savedNew.lastSnapshot!.key);
  expect(await snapshotKeys(a.objects, id)).toEqual([savedNew.lastSnapshot!.key]);
  // Nor does A start its older copy: the latest disk is known to be on B.
  await expect(a.service.acquire("a", holder)).rejects.toMatchObject({ code: "not_running", message: expect.stringContaining("Start it on host-b to keep its unsaved changes.") });

  // B's surviving volume still holds the latest disk and boots from it.
  await b.app.close();
  b = await server(state, bDir, undefined, "host-b");
  lease = await b.service.acquire("a", holder);
  expect(text(await lease.readFile("/kept"))).toBe("LATEST");
  await lease.release();
  // And B, the latest writer, can archive it.
  await b.service.stop(id, { force: true, snapshot: true, reason: "bot-archived" });
  await b.app.close();
  await a.app.close();
  const c = await server(state, await dir(), undefined, "host-c");
  lease = await c.service.acquire("a", holder);
  expect(text(await lease.readFile("/kept"))).toBe("LATEST");
});

function http(host: Awaited<ReturnType<typeof server>>) {
  const call = async (path: string, body?: unknown) => {
    const response = await host.app.app.request("/api/" + path, { method: "POST", ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
    return { status: response.status, data: await response.json() as Record<string, any> };
  };
  return { call, run: async (command: string) => (await call("computers/cmp_a/exec", { command })).data };
}
/** Over HTTP on host A: /f=old saved, then /f=unsynced whose save fails while the store is down. */
async function unsyncedOnA(state: State, aDir: string) {
  const a = await server(state, aDir, undefined, "host-a");
  await a.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
  const onA = http(a);
  expect((await onA.call("bots/a/computer/start")).status).toBe(200);
  await onA.run("echo old > /f");
  expect((await onA.call("computers/cmp_a/stop", { force: true })).data.state).toBe("stopped");
  const oldKey = (await a.service.get("cmp_a"))!.lastSnapshot!.key;
  await onA.call("bots/a/computer/start");
  await onA.run("echo unsynced > /f");
  state.upload = "fail";
  expect(await onA.call("computers/cmp_a/stop", { force: true })).toMatchObject({ status: 409, data: { error: { code: "not_running",
    message: "The computer powered off but saving its disk failed. Its latest changes are only in the local disk on the data volume; any copy saved earlier in object storage is kept." } } });
  // Asking again while the store is still down fails the same way, and changes nothing.
  expect(await onA.call("computers/cmp_a/stop", { force: true, snapshot: true })).toMatchObject({ status: 409,
    data: { error: { message: expect.stringContaining("The computer is off but saving its disk failed.") } } });
  expect(await a.service.get("cmp_a")).toMatchObject({ state: "failed", lastSnapshot: { key: oldKey } });
  state.upload = "ok";
  const { generation } = (await stored(a.docs, "cmp_a")).diskWriter as { generation: string };
  return { a, onA, oldKey, generation };
}

it("withholds another host's start while the latest disk is unsaved, and publishes it from its host (HTTP)", async () => {
  const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
  const { a, onA, oldKey } = await unsyncedOnA(state, await dir());
  const b = await server(state, await dir(), undefined, "host-b");
  const onB = http(b);
  expect(await onB.call("bots/a/computer/start")).toMatchObject({ status: 409, data: { error: { code: "not_running",
    message: expect.stringMatching(/^Its latest disk is on server host-a, and it was not saved, so the computer was not started from an older copy\. Start it on host-a to keep its unsaved changes\. To give up its unsaved changes and start from the last saved copy, an admin sets BOTYARD_COMPUTER_ABANDON_DISK=cmp_a:gen_\w+ on this server and restarts it\.$/) } } });
  // The explicit save, retried on A once the store is back, publishes the unsynced disk and settles the failure.
  const saved = await onA.call("computers/cmp_a/stop", { force: true, snapshot: true });
  expect(saved).toMatchObject({ status: 200, data: { state: "stopped" } });
  expect(saved.data.error).toBeUndefined();
  expect(saved.data.lastSnapshot.key).not.toBe(oldKey);
  expect(await snapshotKeys(a.objects, "cmp_a")).toEqual([saved.data.lastSnapshot.key]);
  // Now B starts from it.
  expect((await onB.call("bots/a/computer/start")).status).toBe(200);
  expect((await onB.run("cat /f")).stdout).toBe("unsynced\n");
  await onB.call("computers/cmp_a/stop", { force: true });
});

it("keeps a host's unsaved disk aside when an admin gave it up and another host saved a newer one (HTTP)", async () => {
  const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
  const aDir = await dir();
  const { onA, oldKey, generation } = await unsyncedOnA(state, aDir);
  const b = await server(state, await dir(), undefined, "host-b", { BOTYARD_COMPUTER_ABANDON_DISK: `cmp_a:${generation}` });
  const onB = http(b);
  expect((await onB.call("bots/a/computer/start")).status).toBe(200);
  expect((await onB.run("cat /f")).stdout).toBe("old\n");
  const restoredOnB = (await b.service.events({ computerId: "cmp_a" })).find(e => e.type === "restored")!;
  expect(restoredOnB.detail).toBe("An admin gave up the latest disk, so the computer started from the last saved copy. Changes made after that copy are not on it.");
  await onB.run("echo from-b > /g");
  expect((await onB.call("computers/cmp_a/stop", { force: true })).data.state).toBe("stopped");
  expect((await b.service.get("cmp_a"))!.lastSnapshot!.key).not.toBe(oldKey);

  // A starts again: B's newer save is restored, and A's only copy of /f=unsynced is renamed aside, not replaced.
  expect((await onA.call("bots/a/computer/start")).status).toBe(200);
  expect((await onA.run("cat /g")).stdout).toBe("from-b\n");
  expect((await onA.run("cat /f")).stdout).toBe("old\n");
  const restoredOnA = (await b.service.events({ computerId: "cmp_a" })).find(e => e.type === "restored")!;
  expect(restoredOnA.detail).toBe(`This server's own disk held changes that were never saved. It was kept as unsaved-${generation}.json beside the new disk for an admin to recover.`);
  const folder = join(aDir, "computers", "cmp_a");
  const files = new Map<string, string>(JSON.parse(await readFile(join(folder, `unsaved-${generation}.json`), "utf8")));
  expect(Buffer.from(files.get("/f")!, "base64").toString()).toBe("unsynced\n");
  await onA.call("computers/cmp_a/stop", { force: true });
});

it("does not keep a copy when the local disk was wholly saved", async () => {
  const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
  const aDir = await dir();
  const a = await server(state, aDir, undefined, "host-a");
  const b = await server(state, await dir(), undefined, "host-b");
  await a.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
  let lease = await a.service.acquire("a", holder);
  await lease.writeFile("/f", "a");
  await lease.release();
  await a.service.stop(lease.computerId);
  lease = await b.service.acquire("a", holder);
  await lease.writeFile("/f", "b");
  await lease.release();
  await b.service.stop(lease.computerId);
  lease = await a.service.acquire("a", holder);
  expect(text(await lease.readFile("/f"))).toBe("b");
  expect((await readdir(join(aDir, "computers", "cmp_a"))).filter(name => name.startsWith("unsaved-"))).toEqual([]);
  expect((await a.service.events({ computerId: "cmp_a" })).find(e => e.type === "restored")?.detail).toBeUndefined();
});

describe("computers recorded before disk writers were", () => {
  async function legacyDirty(state: Parameters<typeof server>[0], dataDir: string) {
    const { first, id, oldKey } = await savedOldThenWroteNew(state, dataDir);
    await first.service.stop(id, { force: true, snapshot: false });
    // As an older server left it: no writer, and no generation beside the disk.
    const doc = (await first.docs.get<Record<string, unknown>>(keys.workspace, keys.computer(id)))!;
    const { diskWriter: _writer, ...legacy } = doc.data;
    await first.docs.put(keys.workspace, keys.computer(id), legacy, { condition: { version: doc.version } });
    await rm(join(dataDir, "computers", id, "mock-disk.json.generation"));
    await first.app.close();
    return { id, oldKey };
  }

  it("keeps using the local disk on the server that has it", async () => {
    const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
    const dataDir = await dir();
    await legacyDirty(state, dataDir);
    const again = await server(state, dataDir);
    const lease = await again.service.acquire("a", holder);
    expect(text(await lease.readFile("/data"))).toBe("new");
  });

  it("refuses to start from an older copy without its local disk until an admin gives the legacy disk up", async () => {
    const state = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" as Upload };
    const { id } = await legacyDirty(state, await dir());
    const fresh = await server(state, await dir());
    await expect(fresh.service.acquire("a", holder)).rejects.toMatchObject({ code: "not_running",
      message: `Which server holds its latest disk was not recorded, and it was not saved, so the computer was not started from an older copy. To give up its unsaved changes and start from the last saved copy, an admin sets BOTYARD_COMPUTER_ABANDON_DISK=${id}:legacy on this server and restarts it.` });
    await fresh.app.close();
    const accepted = await server(state, await dir(), undefined, "one", { BOTYARD_COMPUTER_ABANDON_DISK: `${id}:legacy` });
    const lease = await accepted.service.acquire("a", holder);
    expect(text(await lease.readFile("/data"))).toBe("old");
  });
});

describe("a restore that fails or is cut short", () => {
  /** Host A saves NEW and keeps that disk; host B restores it, writes LATEST and saves it powered off. */
  async function latestSavedOnB(state: State) {
    const aDir = await dir();
    const a = await server(state, aDir, undefined, "host-a");
    await a.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    let lease = await a.service.acquire("a", holder);
    await lease.writeFile("/kept", "NEW");
    await lease.release();
    await a.service.stop(lease.computerId);
    const b = await server(state, await dir(), undefined, "host-b");
    lease = await b.service.acquire("a", holder);
    await lease.writeFile("/kept", "LATEST");
    await lease.release();
    const latest = (await b.service.stop(lease.computerId)).lastSnapshot!.key;
    return { a, aDir, id: lease.computerId, latest };
  }
  it("claims nothing when the download fails, and the retry restores the latest snapshot instead of starting the older local disk", async () => {
    const state: State = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" };
    const { a, aDir, id, latest } = await latestSavedOnB(state);
    const before = await stored(a.docs, id);
    state.download = "fail";
    await expect(a.service.acquire("a", holder)).rejects.toMatchObject({ code: "boot_failed", message: expect.stringContaining("connection dropped") });
    // The record still names B's disk and B's snapshot, and A's volume holds no claim that could vouch for its older disk.
    expect(await stored(a.docs, id)).toMatchObject({ state: "failed", diskWriter: before.diskWriter, lastSnapshot: { key: latest }, snapshotCurrent: true });
    expect((await readdir(join(aDir, "computers", id))).filter(name => name.includes("pending"))).toEqual([]);
    expect(await snapshotKeys(a.objects, id)).toEqual([latest]);
    // An explicit save from A has nothing of A's to publish: its disk is not the latest.
    await a.service.stop(id, { force: true, snapshot: true });
    expect(await snapshotKeys(a.objects, id)).toEqual([latest]);

    state.download = "ok";
    const lease = await a.service.acquire("a", holder);
    expect(text(await lease.readFile("/kept"))).toBe("LATEST");
    await lease.writeFile("/more", "edit on A");
    await lease.release();
    await a.service.stop(id, { snapshot: true });
    // An ordinary stop published B's file with A's edit: the older disk never replaced the snapshot.
    const c = await server(state, await dir(), undefined, "host-c");
    const onC = await c.service.acquire("a", holder);
    expect(text(await onC.readFile("/kept"))).toBe("LATEST");
    expect(text(await onC.readFile("/more"))).toBe("edit on A");
  });

  it("does not take the older local disk for the restored one when the boot that claimed it stopped before replacing it", async () => {
    const state: State = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" };
    const { a, id } = await latestSavedOnB(state);
    // The claim reaches the record, but this process never hears back, as when it is killed right after.
    dropOnce(a.docs, "booting", true);
    await expect(a.service.acquire("a", holder)).rejects.toThrow("The connection to the database dropped.");
    expect(await stored(a.docs, id)).toMatchObject({ state: "booting", diskWriter: { hostId: "host-a" } });
    const lease = await a.service.acquire("a", holder);
    expect(text(await lease.readFile("/kept"))).toBe("LATEST");
    await lease.release();
    await a.service.stop(id);
    const c = await server(state, await dir(), undefined, "host-c");
    expect(text(await (await c.service.acquire("a", holder)).readFile("/kept"))).toBe("LATEST");
  });

  it("keeps a disk the claimed restore did put in place, without fetching it again", async () => {
    const state: State = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" };
    const { a, id } = await latestSavedOnB(state);
    // Fails after the restored disk is in place and before the generation beside it is written.
    dropOnce(a.docs, "restored", false);
    await expect(a.service.acquire("a", holder)).rejects.toMatchObject({ code: "boot_failed" });
    expect(await stored(a.docs, id)).toMatchObject({ state: "failed", diskWriter: { hostId: "host-a" } });
    const gets = vi.spyOn(a.objects, "get");
    const lease = await a.service.acquire("a", holder);
    expect(text(await lease.readFile("/kept"))).toBe("LATEST");
    expect(gets).not.toHaveBeenCalled();
  });

  it("leaves another host's unsaved latest disk its own when a restore an admin allowed fails", async () => {
    const state: State = { sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" };
    const { onA, oldKey, generation } = await unsyncedOnA(state, await dir());
    const b = await server(state, await dir(), undefined, "host-b", { BOTYARD_COMPUTER_ABANDON_DISK: `cmp_a:${generation}` });
    state.download = "fail";
    await expect(b.service.start("a")).rejects.toMatchObject({ code: "boot_failed" });
    expect(await stored(b.docs, "cmp_a")).toMatchObject({ diskWriter: { generation, hostId: "host-a" }, lastSnapshot: { key: oldKey } });
    state.download = "ok";
    // A still holds the latest disk and can publish it; B then starts from it.
    const saved = await onA.call("computers/cmp_a/stop", { force: true, snapshot: true });
    expect(saved).toMatchObject({ status: 200, data: { state: "stopped" } });
    const onB = http(b);
    expect((await onB.call("bots/a/computer/start")).status).toBe(200);
    expect((await onB.run("cat /f")).stdout).toBe("unsynced\n");
  });
});

describe("markers that must outlast interrupted boots", () => {
  /** On host A: "SAVED" saved, then "UNSAVED" written and the computer stopped without a save. */
  async function unsavedLocal(state: State, dataDir: string) {
    const a = await server(state, dataDir, undefined, "host-a");
    await a.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    let lease = await a.service.acquire("a", holder);
    await lease.writeFile("/kept", "SAVED");
    await lease.release();
    await a.service.stop(lease.computerId);
    lease = await a.service.acquire("a", holder);
    await lease.writeFile("/kept", "UNSAVED");
    await lease.release();
    await a.service.stop(lease.computerId, { snapshot: false });
    return { a, id: lease.computerId };
  }
  const fresh = async (): Promise<State> => ({ sqlite: join(await dir(), "db.sqlite"), objects: await dir(), upload: "ok" });

  it("keeps its own unsaved disk when the retry of an interrupted claim fails before its own claim commits", async () => {
    const { a } = await unsavedLocal(await fresh(), await dir());
    // Boot 1's claim reaches the record, but the process never hears back.
    dropOnce(a.docs, "booting", true);
    await expect(a.service.acquire("a", holder)).rejects.toThrow("The connection to the database dropped.");
    // Boot 2 resumes it and fails before its own claim is recorded.
    dropOnce(a.docs, "booting", false);
    await expect(a.service.acquire("a", holder)).rejects.toThrow("The connection to the database dropped.");
    const lease = await a.service.acquire("a", holder);
    expect(text(await lease.readFile("/kept"))).toBe("UNSAVED");
  });

  it("keeps its own unsaved disk when the retry of an interrupted claim loses the record to another write", async () => {
    const { a, id } = await unsavedLocal(await fresh(), await dir());
    dropOnce(a.docs, "booting", true);
    await expect(a.service.acquire("a", holder)).rejects.toThrow("The connection to the database dropped.");
    conflictOnce(a.docs, "booting", id);
    await expect(a.service.acquire("a", holder)).rejects.toMatchObject({ code: "not_running" });
    const lease = await a.service.acquire("a", holder);
    expect(text(await lease.readFile("/kept"))).toBe("UNSAVED");
  });

  it("keeps redoing an admin-allowed restore after the retry fails before its own claim commits", async () => {
    const state = await fresh();
    const { generation } = await unsyncedOnA(state, await dir());
    const b = await server(state, await dir(), undefined, "host-b", { BOTYARD_COMPUTER_ABANDON_DISK: `cmp_a:${generation}` });
    // B's claim is recorded and the process never hears back, so the restored disk was never put in place.
    dropOnce(b.docs, "booting", true);
    await expect(b.service.start("a")).rejects.toThrow("The connection to the database dropped.");
    dropOnce(b.docs, "booting", false);
    await expect(b.service.start("a")).rejects.toThrow("The connection to the database dropped.");
    expect((await b.service.start("a")).state).toBe("idle");
    expect((await http(b).run("cat /f")).stdout).toBe("old\n");
  });

  it("starts an admin-allowed empty disk after a boot that failed before creating it", async () => {
    const state = await fresh();
    const first = await server(state, await dir());
    await first.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    const lease = await first.service.acquire("a", holder);
    await lease.writeFile("/data", "only copy");
    await lease.release();
    await first.service.stop(lease.computerId, { snapshot: false });
    const { generation } = (await stored(first.docs, lease.computerId)).diskWriter as { generation: string };
    await first.app.close();
    const provider = new StubbornProvider();
    provider.failBoots = 1;
    const next = await server(state, await dir(), provider, "one", { BOTYARD_COMPUTER_ABANDON_DISK: `${lease.computerId}:${generation}` });
    await expect(next.service.acquire("a", holder)).rejects.toMatchObject({ code: "boot_failed" });
    const again = await next.service.acquire("a", holder);
    await expect(again.readFile("/data")).rejects.toThrow();
  });

  it("does not keep aside a disk that a start nobody used left matching the snapshot", async () => {
    const state = await fresh();
    const aDir = await dir();
    const a = await server(state, aDir, undefined, "host-a");
    await a.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
    let lease = await a.service.acquire("a", holder);
    await lease.writeFile("/f", "v1");
    await lease.release();
    await a.service.stop(lease.computerId);
    // Started and stopped with nobody using it: the snapshot still holds the disk, so nothing is uploaded.
    await a.service.start("a");
    await a.service.stop(lease.computerId);
    const b = await server(state, await dir(), undefined, "host-b");
    lease = await b.service.acquire("a", holder);
    await lease.writeFile("/f", "v2");
    await lease.release();
    await b.service.stop(lease.computerId);
    lease = await a.service.acquire("a", holder);
    expect(text(await lease.readFile("/f"))).toBe("v2");
    expect((await readdir(join(aDir, "computers", "cmp_a"))).filter(name => name.startsWith("unsaved-"))).toEqual([]);
    expect((await a.service.events({ computerId: "cmp_a" })).find(e => e.type === "restored")?.detail).toBeUndefined();
  });

  it("keeps at most three disks aside per computer, removing the oldest and logging it", async () => {
    const state = await fresh();
    const aDir = await dir();
    const { a, onA, generation } = await unsyncedOnA(state, aDir);
    const folder = join(aDir, "computers", "cmp_a");
    // Three disks kept aside earlier, oldest first.
    for (const [i, name] of ["unsaved-gen_old1.json", "unsaved-gen_old2.json", "unsaved-gen_old3.json"].entries()) {
      await writeFile(join(folder, name), "[]");
      await utimes(join(folder, name), 1_000 + i, 1_000 + i);
    }
    const b = await server(state, await dir(), undefined, "host-b", { BOTYARD_COMPUTER_ABANDON_DISK: `cmp_a:${generation}` });
    const onB = http(b);
    expect((await onB.call("bots/a/computer/start")).status).toBe(200);
    await onB.run("echo from-b > /g");
    expect((await onB.call("computers/cmp_a/stop", { force: true })).data.state).toBe("stopped");
    const log = vi.spyOn(a.app.ctx, "log");
    // A starts from B's save and keeps its own unsaved disk aside: the oldest earlier one goes.
    expect((await onA.call("bots/a/computer/start")).status).toBe(200);
    const kept = (await readdir(folder)).filter(name => name.startsWith("unsaved-") && !name.endsWith(".etag")).sort();
    expect(kept).toEqual([`unsaved-${generation}.json`, "unsaved-gen_old2.json", "unsaved-gen_old3.json"].sort());
    expect(log).toHaveBeenCalledWith("coordinator", expect.stringContaining("removed the oldest disk kept aside"), expect.objectContaining({ computerId: "cmp_a", removed: "unsaved-gen_old1.json" }));
  });

  it("syncs its markers to the volume only for real disks", async () => {
    const probe = await open(join(await dir(), "probe"), "w");
    const sync = vi.spyOn(Object.getPrototypeOf(probe) as { sync(): Promise<void> }, "sync");
    await probe.close();
    try {
      const state = await fresh();
      // Use an in-memory object store so FsObjectStore's own durability fsyncs do not mask marker syncs.
      const mock = await server(state, await dir(), undefined, "one", {}, new MemoryObjectStore());
      await mock.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
      const lease = await mock.service.acquire("a", holder);
      await lease.release();
      await mock.service.stop(lease.computerId);
      expect(sync).not.toHaveBeenCalled();
      // A provider standing in for one with real disks.
      const real = Object.assign(new StubbornProvider(), { name: "unkernel" as const });
      const other = await server(await fresh(), await dir(), real, "two", { BOTYARD_COMPUTER_MIN_FREE_MIB: "0" }, new MemoryObjectStore());
      await other.docs.put(keys.workspace, keys.bot("a"), { id: "a", name: "a", computer: ComputerSpec.parse({}) });
      await (await other.service.acquire("a", holder)).release();
      expect(sync).toHaveBeenCalled();
    } finally { sync.mockRestore(); }
  });
});
