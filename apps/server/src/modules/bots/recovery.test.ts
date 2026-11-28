/** Archive and restore cleanups that stop part-way, run late, or race each other. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoordinatorError, keys, newId, Routine, type Bot, type ComputerCoordinator, type DocumentStore } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { fakeCoordinator, startHarness, T0, type Harness } from "../chat/test-helpers.ts";
import { coordinatorModule } from "../coordinator/index.ts";
import { MockProvider } from "../coordinator/mock.ts";
import botsModule from "./index.ts";
import { finishArchiveCleanups } from "./retire.ts";

const closing: { close(): Promise<void> }[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of closing.splice(0).reverse()) await app.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup() {
  const h = await startHarness({}, { BOTYARD_SEED: "off" }, undefined, [botsModule]);
  closing.push(h);
  const stops: { id: string; options: unknown }[] = [];
  const coordinator = fakeCoordinator();
  coordinator.stop = async (id, options) => {
    stops.push({ id, options });
    return {} as Awaited<ReturnType<ComputerCoordinator["stop"]>>;
  };
  h.ctx.services.coordinator = coordinator;
  const alice = await h.addUser("alice");
  const bot = await h.addBot("Atlas", { createdBy: "alice" });
  return { h, alice, bot, stops };
}

async function addRoutine(h: Harness, id: string, botId: string, enabled: boolean) {
  await h.ctx.docs.put(keys.workspace, keys.routine(id), Routine.parse({
    id, name: id, botId, prompt: "Summarise the day.", createdBy: "alice", createdAt: T0, updatedAt: T0, enabled,
    trigger: { type: "schedule", cron: "0 9 * * *", timezone: "UTC" },
    ...(enabled ? { nextRunAt: T0 + 60_000 } : {}),
  }));
}
const routine = async (h: Harness, id: string) => (await h.ctx.docs.get<Routine>(keys.workspace, keys.routine(id)))!.data;
const stored = async (h: Harness, id: string) => (await h.ctx.docs.get<Bot>(keys.workspace, keys.bot(id)))?.data;

/** The next scan of keys under `prefix` fails, as a storage outage part-way through a cleanup would. */
function failNextScan(docs: DocumentStore, prefix: string) {
  const query = docs.query.bind(docs);
  let armed = true;
  vi.spyOn(docs, "query").mockImplementation((pk, options) => {
    if (armed && options?.prefix === prefix) {
      armed = false;
      return Promise.reject(new Error("The storage service is unavailable."));
    }
    return query(pk, options);
  });
}

/** Holds the first call that reaches it until `open()`; `reached` settles when one arrives. */
function gate() {
  let open!: () => void;
  let arrive!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  const reached = new Promise<void>(resolve => { arrive = resolve; });
  let used = false;
  return {
    open, reached,
    /** True for the one call that was held. */
    async hold() {
      if (used) return false;
      used = true;
      arrive();
      await opened;
      return true;
    },
  };
}

function post(app: BotyardApp, path: string, viewer: unknown, body?: unknown) {
  return app.app.request(`/api/${path}`, {
    method: "POST",
    headers: { [TEST_VIEWER_HEADER]: JSON.stringify(viewer), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("a restore whose cleanup failed part-way", () => {
  it("is finished when a server starts, and its Undo still succeeds", async () => {
    const { h, alice, bot } = await setup();
    await addRoutine(h, "rtn_on", bot.id, true);
    await addRoutine(h, "rtn_changed", bot.id, true);
    await addRoutine(h, "rtn_off", bot.id, false);
    const { at } = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived;
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: false, pausedByArchive: true });

    h.clock.time += 1000;
    failNextScan(h.ctx.docs, keys.routine(""));
    expect((await post(h, `bots/${bot.id}/restore`, alice, { archivedAt: at })).status).toBe(500);
    // The bot is live, but nothing turned its routines back on.
    expect(await stored(h, bot.id)).not.toHaveProperty("archived");
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: false, pausedByArchive: true });
    // Meanwhile someone turns one off by hand, which drops its mark (as the routines module does).
    const { pausedByArchive: _mark, ...changed } = await routine(h, "rtn_changed");
    await h.ctx.docs.put(keys.workspace, keys.routine("rtn_changed"), { ...changed, enabled: false });

    // A server starting on the same store (a restart) finishes the restore.
    closing.push(await startHarness({}, { BOTYARD_SEED: "off" }, h, [botsModule]));
    await vi.waitFor(async () => expect(await routine(h, "rtn_on")).toMatchObject({ enabled: true, nextRunAt: expect.any(Number) }));
    expect(await routine(h, "rtn_on")).not.toHaveProperty("pausedByArchive");
    expect(await routine(h, "rtn_changed")).toMatchObject({ enabled: false });
    expect(await routine(h, "rtn_off")).toMatchObject({ enabled: false });
    expect(await routine(h, "rtn_off")).not.toHaveProperty("pausedByArchive");

    // Retrying the Undo is a success, not "changed": the bot is restored.
    expect(await h.call("POST", `bots/${bot.id}/restore`, { archivedAt: at }, 200, alice)).not.toHaveProperty("archived");
  });

  it("is finished by retrying the Undo, without a restart", async () => {
    const { h, alice, bot } = await setup();
    await addRoutine(h, "rtn_on", bot.id, true);
    const { at } = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived;
    failNextScan(h.ctx.docs, keys.routine(""));
    expect((await post(h, `bots/${bot.id}/restore`, alice, { archivedAt: at })).status).toBe(500);
    expect(await h.call("POST", `bots/${bot.id}/restore`, { archivedAt: at }, 200, alice)).not.toHaveProperty("archived");
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: true, nextRunAt: expect.any(Number) });
  });

  it("still refuses an Undo of an earlier archive once the bot is archived again", async () => {
    const { h, alice, bot } = await setup();
    const first = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived.at;
    failNextScan(h.ctx.docs, keys.routine(""));
    expect((await post(h, `bots/${bot.id}/restore`, alice, { archivedAt: first })).status).toBe(500);
    h.clock.time += 1000;
    await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
    expect((await h.call("POST", `bots/${bot.id}/restore`, { archivedAt: first }, 409, alice)).error.code).toBe("changed");
  });
});

describe("an archive whose cleanup failed part-way", () => {
  it("has its routines paused by the recovery pass, and a restore turns back on only those", async () => {
    const { h, alice, bot } = await setup();
    await addRoutine(h, "rtn_on", bot.id, true);
    await addRoutine(h, "rtn_off", bot.id, false);
    failNextScan(h.ctx.docs, keys.routine(""));
    expect((await post(h, `bots/${bot.id}/archive`, alice)).status).toBe(500);
    expect((await stored(h, bot.id))?.archived).toBeDefined();
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: true });

    await finishArchiveCleanups(h.ctx);
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: false, pausedByArchive: true });
    expect(await routine(h, "rtn_on")).not.toHaveProperty("nextRunAt");
    expect(await routine(h, "rtn_off")).not.toHaveProperty("pausedByArchive");
    // Running it again, or on a second server, changes nothing.
    await finishArchiveCleanups(h.ctx);

    await h.call("POST", `bots/${bot.id}/restore`, undefined, 200, alice);
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: true, nextRunAt: expect.any(Number) });
    expect(await routine(h, "rtn_off")).toMatchObject({ enabled: false });
  });
});

describe("an archive cleanup that runs after a restore", () => {
  it("leaves the restored bot's new chat, routines and computer alone, and answers with the bot as it is now", async () => {
    const { h, alice, bot, stops } = await setup();
    await addRoutine(h, "rtn_on", bot.id, true);
    const chat = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, alice)).id;
    // The archive commits, then its cleanup stalls before looking for turns to stop.
    const held = gate();
    const query = h.ctx.docs.query.bind(h.ctx.docs);
    vi.spyOn(h.ctx.docs, "query").mockImplementation(async (pk, options) => {
      if (options?.prefix === keys.conversation("")) await held.hold();
      return query(pk, options);
    });
    const archiving = post(h, `bots/${bot.id}/archive`, alice);
    await held.reached;

    h.clock.time += 1000;
    await h.call("POST", `bots/${bot.id}/restore`, undefined, 200, alice);
    // A new turn starts in the restored bot's chat.
    await h.ctx.docs.put(keys.messages(chat), keys.turnLock, { owner: "elsewhere", at: h.clock.time, holder: "holder#turn_new", botId: bot.id });
    held.open();

    const res = await archiving;
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("archived");
    expect(await h.ctx.docs.get(keys.messages(chat), "stop#turn")).toBeNull();
    expect(stops).toEqual([]);
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: true });
    expect(await routine(h, "rtn_on")).not.toHaveProperty("pausedByArchive");
  });

  it("does not act for a later archive of the same bot", async () => {
    const { h, alice, bot, stops } = await setup();
    const held = gate();
    const query = h.ctx.docs.query.bind(h.ctx.docs);
    vi.spyOn(h.ctx.docs, "query").mockImplementation(async (pk, options) => {
      if (options?.prefix === keys.conversation("")) await held.hold();
      return query(pk, options);
    });
    const late = post(h, `bots/${bot.id}/archive`, alice);
    await held.reached;
    h.clock.time += 1000;
    await h.call("POST", `bots/${bot.id}/restore`, undefined, 200, alice);
    h.clock.time += 1000;
    const second = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived;
    expect(stops).toHaveLength(1);
    held.open();
    const res = await late;
    expect(res.status).toBe(200);
    // It answers with the archive that is current, and did not stop the computer a second time.
    expect((await res.json()).archived).toEqual(second);
    expect(stops).toHaveLength(1);
  });
});

describe("stopping turns when a bot is archived", () => {
  it("stops a turn the bot began before the archive, not one begun after it", async () => {
    const { h, alice, bot } = await setup();
    const before = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, alice)).id;
    const after = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, await h.addUser("bob"))).id;
    h.clock.time += 10_000;
    const { at } = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived;
    // Locks written now: one turn began before the archive, the other (a restored bot's) after it.
    await h.ctx.docs.put(keys.messages(before), keys.turnLock, { owner: "elsewhere", at: at + 5, holder: keys.turnHolder(newId("turn", at - 5000)), botId: bot.id });
    await h.ctx.docs.put(keys.messages(after), keys.turnLock, { owner: "elsewhere", at: at + 5, holder: keys.turnHolder(newId("turn", at + 5000)), botId: bot.id });
    // Archiving again finishes the cleanup, which looks at both.
    await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
    expect(await h.ctx.docs.get(keys.messages(before), "stop#turn")).not.toBeNull();
    expect(await h.ctx.docs.get(keys.messages(after), "stop#turn")).toBeNull();
  });
});

describe("archives within one millisecond", () => {
  it("get different times, so an Undo of the first cannot undo the second", async () => {
    const { h, alice, bot } = await setup();
    const first = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived.at;
    await h.call("POST", `bots/${bot.id}/restore`, {}, 200, alice);
    const second = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived.at;
    expect(second).toBeGreaterThan(first);
    expect((await h.call("POST", `bots/${bot.id}/restore`, { archivedAt: first }, 409, alice)).error.code).toBe("changed");
    expect((await stored(h, bot.id))?.archived?.at).toBe(second);
  });
});

describe("archive times stay unique", () => {
  it("even when an edit between a restore and the next archive comes from a server whose clock is behind", async () => {
    const { h, alice, bot } = await setup();
    const first = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived.at;
    await h.call("POST", `bots/${bot.id}/restore`, {}, 200, alice);
    h.clock.time -= 5000;
    await h.call("PATCH", `bots/${bot.id}`, { role: "Ops" }, 200, alice);
    const second = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived.at;
    expect(second).toBeGreaterThan(first);
    expect((await h.call("POST", `bots/${bot.id}/restore`, { archivedAt: first }, 409, alice)).error.code).toBe("changed");
  });
});

describe("an archive whose computer runs on another server", () => {
  it("succeeds and leaves the computer to that server's sweep", async () => {
    const { h, alice, bot } = await setup();
    h.ctx.services.coordinator!.stop = async () => {
      throw new CoordinatorError("not_running", "The computer is hosted elsewhere (host-a).");
    };
    expect((await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived).toBeDefined();
  });
});

describe("a restore cleanup that runs after the bot is archived again", () => {
  it("leaves the routines paused and answers with the bot archived", async () => {
    const { h, alice, bot } = await setup();
    await addRoutine(h, "rtn_on", bot.id, true);
    await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
    const held = gate();
    const query = h.ctx.docs.query.bind(h.ctx.docs);
    vi.spyOn(h.ctx.docs, "query").mockImplementation(async (pk, options) => {
      if (options?.prefix === keys.routine("")) await held.hold();
      return query(pk, options);
    });
    const restoring = post(h, `bots/${bot.id}/restore`, alice);
    await held.reached;
    h.clock.time += 1000;
    const again = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived;
    held.open();
    const res = await restoring;
    expect(res.status).toBe(200);
    expect((await res.json()).archived).toEqual(again);
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: false, pausedByArchive: true });
  });
});

describe("archiving with a real coordinator and a mock guest", () => {
  async function server() {
    const dataDir = await mkdtemp(join(tmpdir(), "botyard-bots-archive-"));
    dirs.push(dataDir);
    const app = await createTestApp({ modules: [botsModule, coordinatorModule(new MockProvider())], testViewers: true,
      config: { dataDir, env: { BOTYARD_SEED: "off" } } });
    closing.push(app);
    const admin = { userId: "admin", role: "admin", name: "Admin", email: "admin@example.test", via: "session" };
    const res = await post(app, "bots", admin, { name: "Pike", computer: { enabled: true } });
    expect(res.status, await res.clone().text()).toBe(201);
    const bot = (await res.json()) as Bot;
    return { app, admin, bot, coordinator: app.ctx.services.coordinator! };
  }

  it("does not revoke a lease a new chat took after a restore that overtook the cleanup", async () => {
    const { app, admin, bot, coordinator } = await server();
    const warm = await coordinator.acquire(bot.id, { holder: "warm-up" });
    await warm.release();
    // The cleanup passes its last check, then stalls just before stopping the computer.
    const held = gate();
    const stop = coordinator.stop.bind(coordinator);
    coordinator.stop = async (id, options) => {
      await held.hold();
      return stop(id, options);
    };
    const archiving = post(app, `bots/${bot.id}/archive`, admin);
    await held.reached;
    expect((await post(app, `bots/${bot.id}/restore`, admin)).status).toBe(200);
    const lease = await coordinator.acquire(bot.id, { holder: "new chat" });
    held.open();

    expect((await archiving).status).toBe(200);
    expect(await coordinator.get(lease.computerId)).toMatchObject({ state: "busy", leases: [expect.objectContaining({ id: lease.leaseId })] });
    await lease.heartbeat();
    await lease.release();
  });

  it("stops the computer at once, even while the archived turn still holds a lease, and saves its files", async () => {
    const { app, admin, bot, coordinator } = await server();
    const turn = await coordinator.acquire(bot.id, { holder: "turn before the archive" });
    expect((await post(app, `bots/${bot.id}/archive`, admin)).status).toBe(200);
    expect(await coordinator.get(turn.computerId)).toMatchObject({ state: "stopped", leases: [], lastSnapshot: expect.any(Object) });
  });

  it("does not stop the computer when the restore lands between the coordinator's check and its write", async () => {
    const { app, admin, bot, coordinator } = await server();
    const warm = await coordinator.acquire(bot.id, { holder: "warm-up" });
    await warm.release();
    // The coordinator reads the bot (still archived); the restore lands before the stop is written.
    const get = app.ctx.docs.get.bind(app.ctx.docs);
    let restoreAfterRead = false;
    vi.spyOn(app.ctx.docs, "get").mockImplementation(async (pk, sk) => {
      const doc = await get(pk, sk);
      if (restoreAfterRead && sk === keys.bot(bot.id) && (doc?.data as Bot | undefined)?.archived) {
        restoreAfterRead = false;
        const { archived: _archived, ...rest } = doc!.data as Bot;
        await app.ctx.docs.put(keys.workspace, keys.bot(bot.id), { ...rest, updatedAt: rest.updatedAt + 1 }, { condition: { version: doc!.version } });
      }
      return doc as never;
    });
    const stop = coordinator.stop.bind(coordinator);
    coordinator.stop = (id, options) => {
      restoreAfterRead = true;
      return stop(id, options);
    };
    const res = await post(app, `bots/${bot.id}/archive`, admin);
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("archived");
    expect((await coordinator.get(warm.computerId))?.state).not.toBe("stopped");
  });
});
