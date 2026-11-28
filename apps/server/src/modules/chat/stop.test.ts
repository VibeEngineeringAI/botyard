/** `requestStop` names only the turn it read, and only while that turn still holds the lock. */
import { afterEach, expect, it, vi } from "vitest";
import { keys } from "@botyard/core";
import { requestStop, tryLock } from "./store.ts";
import { startHarness, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});

it("asks the condition about the turn holding the lock and stops only a turn it accepts", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const lock = (await tryLock(h.ctx, "conv_stop", 60_000, "test"))!;
  await lock.answering("bot_atlas");
  const asked: unknown[] = [];
  expect(await requestStop(h.ctx, "conv_stop", "alice", turn => (asked.push(turn), false))).toBe(false);
  expect(asked).toEqual([{ botId: "bot_atlas" }]);
  expect(await h.ctx.docs.get(keys.messages("conv_stop"), "stop#turn")).toBeNull();
  expect(await requestStop(h.ctx, "conv_stop", "alice", async turn => turn.botId === "bot_atlas")).toBe(true);
  expect((await h.ctx.docs.get(keys.messages("conv_stop"), "stop#turn"))?.data).toMatchObject({ holder: lock.holder, by: "alice" });
  await lock.release();
});

it("writes nothing when the turn it read let go of the lock before the request was written", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const harness = h;
  const first = (await tryLock(harness.ctx, "conv_stop", 60_000, "test"))!;
  let next: Awaited<ReturnType<typeof tryLock>> = null;
  expect(await requestStop(harness.ctx, "conv_stop", "alice", async () => {
    await first.release();
    next = await tryLock(harness.ctx, "conv_stop", 60_000, "test");
    return true;
  })).toBe(false);
  expect(await harness.ctx.docs.get(keys.messages("conv_stop"), "stop#turn")).toBeNull();
  expect(next!.signal.aborted).toBe(false);
  await next!.release();
});
