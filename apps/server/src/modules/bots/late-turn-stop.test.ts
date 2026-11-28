/** A late archive cleanup must not stop a turn the bot began after a restore overtook the cleanup. */
import { afterEach, expect, it, vi } from "vitest";
import { keys, newId, type ComputerCoordinator } from "@botyard/core";
import { fakeCoordinator, startHarness, type Harness } from "../chat/test-helpers.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import botsModule from "./index.ts";

let h: Harness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});

it("leaves the restored bot's new turn running when the restore lands after the cleanup checked the archive", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" }, undefined, [botsModule]);
  const harness = h;
  const coordinator = fakeCoordinator();
  coordinator.stop = async () => ({}) as Awaited<ReturnType<ComputerCoordinator["stop"]>>;
  harness.ctx.services.coordinator = coordinator;
  const alice = await harness.addUser("alice");
  const bot = await harness.addBot("Atlas", { createdBy: "alice" });
  const chat = (await harness.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201, alice)).id;
  const pk = keys.messages(chat);
  const holdLock = async (holder: string) => {
    await harness.ctx.docs.put(pk, keys.turnLock, { owner: "elsewhere", at: harness.clock.time, holder, answer: newId("answer", harness.clock.time), botId: bot.id });
    await harness.ctx.docs.put(pk, holder, {});
  };
  // The turn the bot is answering when it is archived.
  const before = keys.turnHolder(newId("turn", harness.clock.time));
  await holdLock(before);
  const after = keys.turnHolder(newId("turn", harness.clock.time));

  // Once the cleanup has seen the bot still archived, and before it stops the turn: the old turn
  // ends, someone restores the bot, and a new turn begins in the same chat.
  const get = harness.ctx.docs.get.bind(harness.ctx.docs);
  const query = harness.ctx.docs.query.bind(harness.ctx.docs);
  let scanned = false;
  let interleaved = false;
  vi.spyOn(harness.ctx.docs, "query").mockImplementation(async (partition, options) => {
    if (options?.prefix === keys.conversation("")) scanned = true;
    return query(partition, options);
  });
  vi.spyOn(harness.ctx.docs, "get").mockImplementation(async <T>(partition: string, sk: string) => {
    const doc = await get<T>(partition, sk);
    if (scanned && !interleaved && sk === keys.bot(bot.id)) {
      interleaved = true;
      await harness.ctx.docs.transact(pk, [{ type: "delete", sk: before }, { type: "delete", sk: keys.turnLock }]);
      await harness.call("POST", `bots/${bot.id}/restore`, undefined, 200, alice);
      await holdLock(after);
    }
    return doc;
  });

  const res = await harness.app.request(`/api/bots/${bot.id}/archive`, { method: "POST", headers: { [TEST_VIEWER_HEADER]: JSON.stringify(alice) } });
  expect(res.status).toBe(200);
  expect(interleaved).toBe(true);
  expect((await query(pk, { prefix: "stop#" })).items).toEqual([]);
  expect(await get(pk, after)).not.toBeNull();
});
