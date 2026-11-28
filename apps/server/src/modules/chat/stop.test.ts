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

/** Has the lock holder look for a stop request, and waits until it has acted on it (or was stopped already). */
async function checkStop(harness: Harness, conversationId: string, signal: AbortSignal) {
  const get = harness.ctx.docs.get.bind(harness.ctx.docs);
  let resolve!: () => void;
  const read = new Promise<void>((done) => { resolve = done; });
  const spy = vi.spyOn(harness.ctx.docs, "get").mockImplementation(async <T>(pk: string, sk: string) => {
    const doc = await get<T>(pk, sk);
    if (pk === keys.messages(conversationId) && sk === "stop#turn") resolve();
    return doc;
  });
  harness.ctx.events.publish({ type: "conversation.changed", conversationId });
  const stopped = new Promise<void>((done) => {
    if (signal.aborted) done();
    else signal.addEventListener("abort", () => done(), { once: true });
  });
  await Promise.race([read, stopped]);
  spy.mockRestore();
  // The holder acts on what it read in the next turn of the event loop.
  await new Promise((done) => setImmediate(done));
}

it("asks the condition about the turn holding the lock and stops only a turn it accepts", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const lock = (await tryLock(h.ctx, "conv_stop", 60_000, "test"))!;
  await lock.answering("bot_atlas");
  const asked: { botId?: string; answer?: string }[] = [];
  expect(await requestStop(h.ctx, "conv_stop", "alice", (turn) => {
    asked.push(turn);
    return false;
  })).toBe(false);
  expect(asked).toEqual([{ botId: "bot_atlas", answer: expect.stringMatching(/^answer_/) }]);
  expect(await h.ctx.docs.get(keys.messages("conv_stop"), "stop#turn")).toBeNull();
  expect(await requestStop(h.ctx, "conv_stop", "alice", async (turn) => turn.botId === "bot_atlas")).toBe(true);
  expect((await h.ctx.docs.get(keys.messages("conv_stop"), "stop#turn"))?.data).toMatchObject({
    holder: lock.holder,
    answer: asked[0]!.answer,
    by: "alice",
  });
  await vi.waitFor(() => expect(lock.signal.aborted).toBe(true));
  await lock.release();
});

it("does not stop a later answer under the same lock", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const lock = (await tryLock(h.ctx, "conv_stop", 60_000, "test"))!;
  await lock.answering("bot_a");
  expect(await requestStop(h.ctx, "conv_stop", "alice", async (turn) => {
    await lock.answering("bot_b");
    return turn.botId === "bot_a";
  })).toBe(true);
  await checkStop(h, "conv_stop", lock.signal);
  expect(lock.signal.aborted).toBe(false);
  await lock.release();
});

it("stops every answer of the turn when asked without a condition", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const lock = (await tryLock(h.ctx, "conv_stop", 60_000, "test"))!;
  await lock.answering("bot_a");
  expect(await requestStop(h.ctx, "conv_stop", "alice")).toBe(true);
  expect((await h.ctx.docs.get(keys.messages("conv_stop"), "stop#turn"))?.data).not.toHaveProperty("answer");
  await lock.answering("bot_b");
  await vi.waitFor(() => expect(lock.signal.aborted).toBe(true));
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
  await checkStop(harness, "conv_stop", next!.signal);
  expect(next!.signal.aborted).toBe(false);
  await next!.release();
});

it("does not stop a lock whose holder is not a turn holder key", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const pk = keys.messages("conv_stop");
  await h.ctx.docs.put(pk, keys.turnLock, { owner: "test", at: h.ctx.now(), holder: "stop#turn" });
  await h.ctx.docs.put(pk, "stop#turn", {});
  expect(await requestStop(h.ctx, "conv_stop", "alice")).toBe(false);
  expect((await h.ctx.docs.get(pk, "stop#turn"))?.data).toEqual({});
});
