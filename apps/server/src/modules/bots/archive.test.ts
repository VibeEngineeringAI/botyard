/** Archiving a bot: recoverable for 30 days, then deleted for good. Deleting is immediate. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOT_ARCHIVE_RETENTION_MS, keys, newId, Routine, type Bot, type ComputerCoordinator } from "@botyard/core";
import { fakeCoordinator, readChunks, scripted, startHarness, streamedText, T0, type Harness } from "../chat/test-helpers.ts";
import { answerStopKey } from "../chat/store.ts";
import { messageableBots } from "../chat/tools.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import models from "../models/index.ts";
import botsModule from "./index.ts";
import { purgeArchivedBots } from "./retire.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function setup() {
  const harness = await startHarness({}, { BOTYARD_SEED: "off" }, undefined, [botsModule]);
  h = harness;
  const stops: { id: string; options: unknown }[] = [];
  const coordinator = fakeCoordinator();
  coordinator.stop = async (id, options) => {
    stops.push({ id, options });
    return {} as Awaited<ReturnType<ComputerCoordinator["stop"]>>;
  };
  harness.ctx.services.coordinator = coordinator;
  const alice = await harness.addUser("alice");
  const bob = await harness.addUser("bob");
  const bot = await harness.addBot("Atlas", { createdBy: "alice" });
  return { h: harness, alice, bob, bot, stops };
}

async function addRoutine(h: Harness, id: string, botId: string, enabled: boolean) {
  const routine = Routine.parse({
    id, name: id, botId, prompt: "Summarise the day.", createdBy: "alice", createdAt: T0, updatedAt: T0, enabled,
    trigger: { type: "schedule", cron: "0 9 * * *", timezone: "UTC" },
    ...(enabled ? { nextRunAt: T0 + 60_000 } : {}),
  });
  await h.ctx.docs.put(keys.workspace, keys.routine(id), routine);
}

const routine = async (h: Harness, id: string) => (await h.ctx.docs.get<Routine>(keys.workspace, keys.routine(id)))!.data;
const stored = async (h: Harness, id: string) => (await h.ctx.docs.get<Bot>(keys.workspace, keys.bot(id)))?.data;

describe("archiving a bot", () => {
  it("pauses its routines, saves its computer and refuses chats until it is restored", async () => {
    const { h, alice, bob, bot, stops } = await setup();
    await addRoutine(h, "rtn_on", bot.id, true);
    await addRoutine(h, "rtn_off", bot.id, false);
    const chat = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, alice)).id;

    // Only its creator or an admin may archive it.
    await h.call("POST", `bots/${bot.id}/archive`, undefined, 403, bob);
    const archived = await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
    expect(archived.archived).toEqual({ at: T0, by: "alice", byName: "alice", purgeAt: T0 + BOT_ARCHIVE_RETENTION_MS });
    expect(stops).toEqual([{ id: `cmp_${bot.id}`, options: { force: false, snapshot: true, reason: "bot-archived" } }]);
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: false, pausedByArchive: true });
    expect(await routine(h, "rtn_on")).not.toHaveProperty("nextRunAt");
    expect(await routine(h, "rtn_off")).not.toHaveProperty("pausedByArchive");

    // Archiving again changes nothing (and finishes side effects an earlier attempt left undone).
    h.clock.time += 1000;
    expect((await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived.at).toBe(T0);

    // Still listed, so its name resolves everywhere; but it can't be changed or talked to.
    expect((await h.call("GET", "bots", undefined, 200, bob)).items.map((b: Bot) => [b.name, Boolean(b.archived)])).toEqual([["Atlas", true]]);
    expect((await h.call("PATCH", `bots/${bot.id}`, { role: "Ops" }, 409, alice)).error.code).toBe("archived");
    const refused = await h.send(chat, "hello", {}, alice);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: "bot_archived", message: "Atlas is archived and can't answer. Restore it to chat with it again." } });
    // The old direct chat can still be opened; a first one with it, or a new group, cannot.
    expect((await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 200, alice)).id).toBe(chat);
    expect((await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 409, bob)).error.code).toBe("bot_archived");
    const other = await h.addBot("Juno", { createdBy: "alice" });
    expect((await h.call("POST", "conversations", { kind: "group", botIds: [bot.id, other.id] }, 409, alice)).error.code).toBe("bot_archived");
    // Its name stays taken while it is archived.
    expect((await h.call("POST", "bots", { name: "atlas" }, 409, alice)).error.message).toBe("An archived bot is called Atlas. Restore it or pick another name.");
    // Routines and webhooks run through the bot runner, which refuses it too.
    await expect(h.ctx.services.runner!.run({ botId: bot.id, prompt: "Go.", trigger: { type: "manual" } })).rejects.toThrow("Atlas is archived and can't answer.");
    // Other bots can't message it.
    expect(messageableBots(other, [other, (await stored(h, bot.id))!]).map((b) => b.name)).toEqual([]);

    // Restoring turns back on only the routines the archive paused, and the bot answers again.
    await h.call("POST", `bots/${bot.id}/restore`, undefined, 403, bob);
    const restored = await h.call("POST", `bots/${bot.id}/restore`, undefined, 200, alice);
    expect(restored).not.toHaveProperty("archived");
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: true, nextRunAt: expect.any(Number) });
    expect(await routine(h, "rtn_on")).not.toHaveProperty("pausedByArchive");
    expect(await routine(h, "rtn_off")).toMatchObject({ enabled: false });
    expect((await h.send(chat, "hello again", {}, alice)).status).toBe(200);
    await h.idle();
    // Restoring a bot that is not archived is a no-op.
    expect(await h.call("POST", `bots/${bot.id}/restore`, undefined, 200, alice)).not.toHaveProperty("archived");
  });

  it("checks archive, restore and deletion on a peer before cache invalidations arrive", async () => {
    const { h, alice, bot } = await setup();
    const conversation = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, alice);
    const model = scripted([{ text: "Ready." }]);
    const peer = await startHarness({ resolveModel: () => model }, { BOTYARD_SEED: "off" }, h, [models]);
    try {
      await peer.ctx.services.models!.resolve(bot.id, "chat", "simple");
      // Simulate a lost fan-out write. Both clocks stay fixed throughout.
      const publish = vi.spyOn(h.ctx.events, "publish").mockImplementation(() => {});
      try {
        await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
        expect((await peer.send(conversation.id, "hello", {}, alice)).status).toBe(409);
        expect(model.doStreamCalls).toHaveLength(0);
        await h.call("POST", `bots/${bot.id}/restore`, undefined, 200, alice);
        expect(streamedText(await readChunks(await peer.send(conversation.id, "hello", {}, alice)))).toBe("Ready.");
        await peer.idle();
        await h.call("DELETE", `bots/${bot.id}`, undefined, 200, alice);
        expect((await peer.send(conversation.id, "hello", {}, alice)).status).toBe(404);
        expect(model.doStreamCalls).toHaveLength(1);
      } finally {
        publish.mockRestore();
      }
    } finally {
      await peer.close();
    }
  });

  it("leaves an archived bot out of a group chat's answers", async () => {
    const { h, alice, bot } = await setup();
    const other = await h.addBot("Juno", { createdBy: "alice" });
    const group = (await h.call("POST", "conversations", { kind: "group", botIds: [bot.id, other.id] }, 201, alice)).id;
    await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
    // Renaming the group keeps the archived bot in it, but it can't be added anew elsewhere.
    await h.call("PATCH", `conversations/${group}`, { title: "Launch", botIds: [bot.id, other.id] }, 200, alice);
    const chunks = await readChunks(await h.send(group, "@Atlas and @Juno, status?", {}, alice));
    await h.idle();
    const authors = (await h.messages(group, alice)).filter((m) => m.role === "assistant").map((m) => m.author);
    expect(chunks.length).toBeGreaterThan(0);
    expect(authors.length).toBeGreaterThan(0);
    expect(authors.every((author) => author.type === "bot" && author.botId === other.id)).toBe(true);
    await h.call("POST", `bots/${other.id}/archive`, undefined, 200, alice);
    const none = await h.send(group, "anyone?", {}, alice);
    expect(none.status).toBe(409);
    expect((await none.json()).error.message).toBe("Every bot in this group chat is archived, so none of them can answer.");
  });

  it("deletes the bot for good once its 30 days are up, unless it was restored first", async () => {
    const { h, alice, bot } = await setup();
    const kept = await h.addBot("Juno", { createdBy: "alice" });
    await addRoutine(h, "rtn_on", bot.id, true);
    await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
    await h.call("POST", `bots/${kept.id}/archive`, undefined, 200, alice);

    expect(await purgeArchivedBots(h.ctx)).toEqual([]);
    h.clock.time = T0 + BOT_ARCHIVE_RETENTION_MS - 1;
    await h.call("POST", `bots/${kept.id}/restore`, undefined, 200, alice);
    h.clock.time = T0 + BOT_ARCHIVE_RETENTION_MS;
    // Past its date it can no longer be restored, even before the purge runs.
    await h.call("POST", `bots/${bot.id}/restore`, undefined, 404, alice);

    expect(await purgeArchivedBots(h.ctx)).toEqual([bot.id]);
    expect(await stored(h, bot.id)).toBeUndefined();
    expect(await stored(h, kept.id)).toMatchObject({ name: "Juno" });
    expect(await routine(h, "rtn_on")).toMatchObject({ enabled: false });
    expect(h.events).toContainEqual({ type: "bot.changed", botId: bot.id });
    // A second server running the same sweep finds nothing left to do.
    expect(await purgeArchivedBots(h.ctx)).toEqual([]);
    // Its name is free again.
    await h.call("POST", "bots", { name: "Atlas" }, 201, alice);
  });

  it("deletes an archived bot at once on request", async () => {
    const { h, alice, bob, bot, stops } = await setup();
    await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
    await h.call("DELETE", `bots/${bot.id}`, undefined, 403, bob);
    await h.call("DELETE", `bots/${bot.id}`, undefined, 200, alice);
    expect(await stored(h, bot.id)).toBeUndefined();
    expect(stops.at(-1)).toEqual({ id: `cmp_${bot.id}`, options: { force: true, snapshot: false, reason: "bot-deleted" } });
    await h.call("POST", `bots/${bot.id}/restore`, undefined, 404, alice);
  });
});

describe("deleting a bot that is in group chats", () => {
  it("makes the group chat read-only, for the bots left in it too", async () => {
    const { h, alice, bot } = await setup();
    const juno = await h.addBot("Juno", { createdBy: "alice" });
    const wren = await h.addBot("Wren", { createdBy: "alice" });
    const group = (await h.call("POST", "conversations", { kind: "group", botIds: [bot.id, juno.id, wren.id] }, 201, alice)).id;
    await readChunks(await h.send(group, "@Juno, status?", {}, alice));
    await h.idle();
    const before = (await h.messages(group, alice)).length;
    await h.call("DELETE", `bots/${bot.id}`, undefined, 200, alice);

    const refused = await h.send(group, "@Juno, still there?", {}, alice);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: "read_only", message: "A bot in this group chat was deleted, so the chat is read-only now." } });
    // Taking the deleted bot out does not open it again; renaming it is fine.
    expect((await h.call("PATCH", `conversations/${group}`, { botIds: [juno.id, wren.id] }, 409, alice)).error.code).toBe("read_only");
    await h.call("PATCH", `conversations/${group}`, { title: "Launch" }, 200, alice);
    // Its history can still be read.
    expect((await h.messages(group, alice)).length).toBe(before);
  });

  it("is read-only from the moment the delete starts, even if it stops part-way", async () => {
    const { h, alice, bot } = await setup();
    const juno = await h.addBot("Juno", { createdBy: "alice" });
    const group = (await h.call("POST", "conversations", { kind: "group", botIds: [bot.id, juno.id] }, 201, alice)).id;
    h.ctx.services.coordinator!.remove = async () => {
      throw new Error("The disk could not be removed.");
    };
    const res = await h.app.request(`/api/bots/${bot.id}`, { method: "DELETE", headers: { [TEST_VIEWER_HEADER]: JSON.stringify(alice) } });
    expect(res.status).toBe(500);
    expect((await h.send(group, "@Juno?", {}, alice)).status).toBe(409);
  });

  it("stops a turn running in the group, whichever bot is answering", async () => {
    const { h, alice, bot } = await setup();
    const juno = await h.addBot("Juno", { createdBy: "alice" });
    const group = (await h.call("POST", "conversations", { kind: "group", botIds: [bot.id, juno.id] }, 201, alice)).id;
    const direct = (await h.call("POST", "conversations", { kind: "direct", botIds: [juno.id] }, 201, alice)).id;
    const holder = keys.turnHolder(newId("turn", T0));
    for (const chat of [group, direct]) {
      await h.ctx.docs.put(keys.messages(chat), keys.turnLock, { owner: "elsewhere", at: T0, holder, botId: juno.id });
      await h.ctx.docs.put(keys.messages(chat), holder, {});
    }
    await h.call("DELETE", `bots/${bot.id}`, undefined, 200, alice);
    expect((await h.ctx.docs.get(keys.messages(group), "stop#turn"))?.data).toMatchObject({ holder, by: "alice" });
    // Juno's own chat is not affected.
    expect(await h.ctx.docs.get(keys.messages(direct), "stop#turn")).toBeNull();
  });

  it("leaves a group chat open while its bots are only archived", async () => {
    const { h, alice, bot } = await setup();
    const juno = await h.addBot("Juno", { createdBy: "alice" });
    const group = (await h.call("POST", "conversations", { kind: "group", botIds: [bot.id, juno.id] }, 201, alice)).id;
    await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
    expect((await h.send(group, "@Juno?", {}, alice)).status).toBe(200);
    await h.idle();
  });
});

describe("archiving and deleting, part-way", () => {
  it("stops a turn the bot is answering when it is archived", async () => {
    const { h, alice, bot } = await setup();
    const chat = (await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, alice)).id;
    // A turn held by another server process.
    const holder = keys.turnHolder(newId("turn", T0));
    const answer = newId("answer", T0);
    await h.ctx.docs.put(keys.messages(chat), keys.turnLock, { owner: "elsewhere", at: T0, holder, answer, botId: bot.id });
    await h.ctx.docs.put(keys.messages(chat), holder, {});
    await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
    expect((await h.ctx.docs.get(keys.messages(chat), answerStopKey(answer)))?.data).toMatchObject({ holder, answer, by: "alice" });
  });

  it("can't be restored once a delete has started, and the purge finishes a delete that failed part-way", async () => {
    const { h, alice, bot } = await setup();
    const coordinator = h.ctx.services.coordinator!;
    let failRemove = true;
    coordinator.remove = async () => {
      if (failRemove) throw new Error("The disk could not be removed.");
    };
    const res = await h.app.request(`/api/bots/${bot.id}`, { method: "DELETE", headers: { [TEST_VIEWER_HEADER]: JSON.stringify(alice) } });
    expect(res.status).toBe(500);
    expect((await stored(h, bot.id))?.archived).toMatchObject({ purgeAt: T0 });
    await h.call("POST", `bots/${bot.id}/restore`, undefined, 404, alice);
    failRemove = false;
    expect(await purgeArchivedBots(h.ctx)).toEqual([bot.id]);
    expect(await stored(h, bot.id)).toBeUndefined();
  });
});

describe("undo", () => {
  it("restores only the archive it names", async () => {
    const { h, alice, bot } = await setup();
    const first = (await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice)).archived.at;
    await h.call("POST", `bots/${bot.id}/restore`, {}, 200, alice);
    h.clock.time += 1000;
    await h.call("POST", `bots/${bot.id}/archive`, undefined, 200, alice);
    const stale = await h.call("POST", `bots/${bot.id}/restore`, { archivedAt: first }, 409, alice);
    expect(stale.error).toEqual({ code: "changed", message: "Atlas changed after you archived it, so nothing was undone." });
    expect((await stored(h, bot.id))?.archived?.at).toBe(first + 1000);
    await h.call("POST", `bots/${bot.id}/restore`, { archivedAt: first + 1000 }, 200, alice);
  });
});
