/** `requestStop` with a condition: it is asked about the very turn the stop would name. */
import { afterEach, expect, it } from "vitest";
import { keys } from "@botyard/core";
import { requestStop, tryLock, type RunningTurn } from "./store.ts";
import { startHarness, T0, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

it("stops only a turn the condition accepts, telling it the answering bot and when the turn began", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const conversationId = "conv_stop";
  const lock = (await tryLock(h.ctx, conversationId, 60_000, "test"))!;
  await lock.answering("bot_atlas");
  const seen: RunningTurn[] = [];

  expect(await requestStop(h.ctx, conversationId, "alice", turn => { seen.push(turn); return false; })).toBe(false);
  expect(seen).toEqual([{ botId: "bot_atlas", startedAt: T0 }]);
  expect(await h.ctx.docs.get(keys.messages(conversationId), "stop#turn")).toBeNull();
  expect(lock.signal.aborted).toBe(false);

  expect(await requestStop(h.ctx, conversationId, "alice", turn => turn.botId === "bot_atlas")).toBe(true);
  expect((await h.ctx.docs.get(keys.messages(conversationId), "stop#turn"))?.data).toMatchObject({ holder: lock.holder, by: "alice" });
  await lock.release();
  // No turn: nothing to ask about.
  expect(await requestStop(h.ctx, conversationId, "alice", () => true)).toBe(false);
});

it("does not know when a turn began from a lock it cannot read the start of", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  await h.ctx.docs.put(keys.messages("conv_old"), keys.turnLock, { owner: "elsewhere", at: T0, holder: "turn#1", botId: "bot_atlas" });
  const seen: RunningTurn[] = [];
  expect(await requestStop(h.ctx, "conv_old", "alice", turn => { seen.push(turn); return true; })).toBe(true);
  expect(seen).toEqual([{ botId: "bot_atlas" }]);
});
