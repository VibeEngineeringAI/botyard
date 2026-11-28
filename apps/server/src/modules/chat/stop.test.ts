/** `requestStop` names only the turn or answer it read, and only while that turn still holds the lock. */
import { afterEach, expect, it, vi } from "vitest";
import { ConditionFailedError, keys, newId } from "@botyard/core";
import { answerStopKey, requestStop, tryLock } from "./store.ts";
import { startHarness, type Harness } from "./test-helpers.ts";

const CONV = "conv_stop";
const pk = keys.messages(CONV);
const ANSWER = /^answer_/;

let h: Harness | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});

async function start() {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  return h;
}

async function lockAnswering(harness: Harness, botId: string) {
  const lock = (await tryLock(harness.ctx, CONV, 60_000, "test"))!;
  await lock.answering(botId);
  return lock;
}

const aborted = (signal: AbortSignal) =>
  new Promise<void>((done) => (signal.aborted ? done() : signal.addEventListener("abort", () => done(), { once: true })));
const stopRecords = async (harness: Harness, conversationId = CONV) =>
  (await harness.ctx.docs.query(keys.messages(conversationId), { prefix: "stop#" })).items;
const record = async (harness: Harness, sk: string) => (await harness.ctx.docs.get(pk, sk))?.data;

/** Holds the lock holder's reads of stop records until opened; `settled` waits for them and for what they led to. */
function holdStopReads(harness: Harness) {
  const get = harness.ctx.docs.get.bind(harness.ctx.docs);
  let reach!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((done) => { reach = done; });
  const gate = new Promise<void>((done) => { open = done; });
  const held: Promise<unknown>[] = [];
  const spy = vi.spyOn(harness.ctx.docs, "get").mockImplementation(async <T>(partition: string, sk: string) => {
    if (partition !== pk || !sk.startsWith("stop#")) return get<T>(partition, sk);
    reach();
    const read = gate.then(() => get<T>(partition, sk));
    held.push(read);
    return read;
  });
  return {
    reached,
    open,
    async settled() {
      open();
      do {
        await Promise.allSettled(held.splice(0));
        await new Promise((done) => setImmediate(done));
      } while (held.length);
      spy.mockRestore();
    },
  };
}

it("asks the condition about the current answer and writes an approved stop under that answer's key", async () => {
  const harness = await start();
  const lock = await lockAnswering(harness, "bot_atlas");
  const asked: { botId?: string; answer: string }[] = [];
  expect(await requestStop(harness.ctx, CONV, "alice", (turn) => (asked.push(turn), false))).toBe(false);
  expect(asked).toEqual([{ botId: "bot_atlas", answer: expect.stringMatching(ANSWER) }]);
  expect(await stopRecords(harness)).toEqual([]);

  const answer = asked[0]!.answer;
  expect(await requestStop(harness.ctx, CONV, "alice", (turn) => turn.answer === answer)).toBe(true);
  expect(await record(harness, "stop#turn")).toBeUndefined();
  expect(await record(harness, answerStopKey(answer))).toMatchObject({ holder: lock.holder, answer, by: "alice" });
  await aborted(lock.signal);
  await lock.release();
});

it("does not abort a later answer for a stop that named an earlier one", async () => {
  const harness = await start();
  const lock = await lockAnswering(harness, "bot_a");
  const reads = holdStopReads(harness);
  expect(await requestStop(harness.ctx, CONV, "alice", (turn) => turn.botId === "bot_a")).toBe(true);
  await reads.reached;
  await lock.answering("bot_b");
  await reads.settled();
  expect(lock.signal.aborted).toBe(false);

  const again = holdStopReads(harness);
  harness.ctx.events.publish({ type: "conversation.changed", conversationId: CONV });
  await again.reached;
  await again.settled();
  expect(lock.signal.aborted).toBe(false);
  await lock.release();
});

it("still ends the whole turn on a Stop read after the lock moved to another answer", async () => {
  const harness = await start();
  const lock = await lockAnswering(harness, "bot_a");
  const reads = holdStopReads(harness);
  expect(await requestStop(harness.ctx, CONV, "alice")).toBe(true);
  await reads.reached;
  await lock.answering("bot_b");
  expect(lock.signal.aborted).toBe(false);
  reads.open();
  await aborted(lock.signal);
  await reads.settled();
  expect(await record(harness, "stop#turn")).toEqual({ holder: lock.holder, by: "alice", at: expect.any(Number) });
  await lock.release();
});

it("keeps a pending Stop when an answer stop is written after it", async () => {
  const harness = await start();
  const lock = await lockAnswering(harness, "bot_a");
  const reads = holdStopReads(harness);
  expect(await requestStop(harness.ctx, CONV, "alice")).toBe(true);
  await reads.reached;
  let answer = "";
  expect(await requestStop(harness.ctx, CONV, "bob", (turn) => ((answer = turn.answer), true))).toBe(true);
  await lock.answering("bot_b");
  const done = aborted(lock.signal);
  await reads.settled();
  await done;
  expect(await record(harness, "stop#turn")).toMatchObject({ holder: lock.holder, by: "alice" });
  expect(await record(harness, answerStopKey(answer))).toMatchObject({ holder: lock.holder, answer, by: "bob" });
  await lock.release();
});

it("keeps a newer answer's stop when a stop for an earlier answer is written late", async () => {
  const harness = await start();
  const lock = await lockAnswering(harness, "bot_a");
  let first = "";
  let pause!: () => void;
  let resume!: () => void;
  const paused = new Promise<void>((done) => { pause = done; });
  const resumed = new Promise<void>((done) => { resume = done; });
  const late = requestStop(harness.ctx, CONV, "alice", async (turn) => {
    first = turn.answer;
    pause();
    await resumed;
    return true;
  });
  await paused;
  await lock.answering("bot_b");

  const reads = holdStopReads(harness);
  let second = "";
  expect(await requestStop(harness.ctx, CONV, "bob", (turn) => ((second = turn.answer), true))).toBe(true);
  expect(second).not.toBe(first);
  resume();
  expect(await late).toBe(true);
  const done = aborted(lock.signal);
  await reads.settled();
  await done;
  expect(await record(harness, answerStopKey(first))).toMatchObject({ answer: first, by: "alice" });
  expect(await record(harness, answerStopKey(second))).toMatchObject({ answer: second, by: "bob" });
  await lock.release();
});

it.each([
  ["a Stop when the answer stop record cannot be read", "stop#answer#", false],
  ["an answer stop when the Stop record cannot be read", "stop#turn", true],
])("still finds %s", async (_name, unreadable, conditional) => {
  const harness = await start();
  const lock = await lockAnswering(harness, "bot_a");
  const get = harness.ctx.docs.get.bind(harness.ctx.docs);
  vi.spyOn(harness.ctx.docs, "get").mockImplementation(async <T>(partition: string, sk: string) =>
    sk.startsWith(unreadable) ? Promise.reject(new Error("The store is unavailable.")) : get<T>(partition, sk));
  expect(await requestStop(harness.ctx, CONV, "alice", conditional ? () => true : undefined)).toBe(true);
  await aborted(lock.signal);
  await lock.release();
});

it.each([
  ["the store fails", new Error("The store is unavailable.")],
  ["the lock was lost", new ConditionFailedError("The lock is gone.")],
])("ends the turn and refuses the answer when its lock write fails because %s", async (_name, failure) => {
  const harness = await start();
  const lock = await lockAnswering(harness, "bot_a");
  const transact = harness.ctx.docs.transact.bind(harness.ctx.docs);
  vi.spyOn(harness.ctx.docs, "transact").mockImplementation(async (partition, ops) =>
    ops.some((op) => op.type === "put" && op.sk === keys.turnLock) ? Promise.reject(failure) : transact(partition, ops));
  await expect(lock.answering("bot_b")).rejects.toBe(failure);
  expect(lock.signal.aborted).toBe(true);
  await lock.release();
});

it("declines a conditional stop on a lock with no well-formed answer id, and still takes a Stop", async () => {
  const harness = await start();
  for (const [conversationId, answer] of [["conv_legacy", undefined], ["conv_bad_answer", "answer#bad"]] as const) {
    const partition = keys.messages(conversationId);
    const holder = keys.turnHolder(newId("turn", harness.ctx.now()));
    await harness.ctx.docs.put(partition, keys.turnLock, { owner: "older", at: harness.ctx.now(), holder, botId: "bot_a", ...(answer ? { answer } : {}) });
    await harness.ctx.docs.put(partition, holder, {});
    const only = vi.fn(() => true);
    expect(await requestStop(harness.ctx, conversationId, "alice", only)).toBe(false);
    expect(only).not.toHaveBeenCalled();
    expect(await stopRecords(harness, conversationId)).toEqual([]);
    expect(await requestStop(harness.ctx, conversationId, "alice")).toBe(true);
    expect((await harness.ctx.docs.get(partition, "stop#turn"))?.data).toEqual({ holder, by: "alice", at: expect.any(Number) });
  }
});

it("writes nothing when the turn it read let go of the lock before the request was written", async () => {
  const harness = await start();
  const first = (await tryLock(harness.ctx, CONV, 60_000, "test"))!;
  let next: Awaited<ReturnType<typeof tryLock>> = null;
  expect(await requestStop(harness.ctx, CONV, "alice", async () => {
    await first.release();
    next = await tryLock(harness.ctx, CONV, 60_000, "test");
    return true;
  })).toBe(false);
  expect(await stopRecords(harness)).toEqual([]);
  const reads = holdStopReads(harness);
  harness.ctx.events.publish({ type: "conversation.changed", conversationId: CONV });
  await reads.reached;
  await reads.settled();
  expect(next!.signal.aborted).toBe(false);
  await next!.release();
});

it("does not stop a lock whose holder is not a turn holder id", async () => {
  const harness = await start();
  const answer = newId("answer", harness.ctx.now());
  for (const [index, holder] of ["holder#", "stop#turn"].entries()) {
    const conversationId = `conv_bad_holder_${index}`;
    const partition = keys.messages(conversationId);
    await harness.ctx.docs.put(partition, keys.turnLock, { owner: "test", at: harness.ctx.now(), holder, answer, botId: "bot_a" });
    await harness.ctx.docs.put(partition, holder, { sentinel: true });
    const only = vi.fn(() => true);
    expect(await requestStop(harness.ctx, conversationId, "alice")).toBe(false);
    expect(await requestStop(harness.ctx, conversationId, "alice", only)).toBe(false);
    expect(only).not.toHaveBeenCalled();
    expect((await stopRecords(harness, conversationId)).map((doc) => doc.data)).toEqual(holder === "stop#turn" ? [{ sentinel: true }] : []);
  }
});

it("keeps the newer answer on the lock when a renewal carrying the older one lands late", async () => {
  const harness = await start();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const lock = await lockAnswering(harness, "bot_a");
  const before = (await harness.ctx.docs.get<{ answer: string }>(pk, keys.turnLock))!.data.answer;
  const transact = harness.ctx.docs.transact.bind(harness.ctx.docs);
  let reach!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((done) => { reach = done; });
  const gate = new Promise<void>((done) => { open = done; });
  let held: Promise<void> | undefined;
  vi.spyOn(harness.ctx.docs, "transact").mockImplementation(async (partition, ops) => {
    if (held || partition !== pk || !ops.some((op) => op.type === "put" && op.sk === keys.turnLock)) return transact(partition, ops);
    reach();
    held = gate.then(() => transact(partition, ops));
    return held;
  });
  vi.advanceTimersByTime(20_000);
  await reached;
  const switching = lock.answering("bot_b");
  await new Promise((done) => setImmediate(done));
  open();
  await Promise.all([switching, held]);
  const after = (await harness.ctx.docs.get<{ botId: string; answer: string }>(pk, keys.turnLock))!.data;
  expect(after.botId).toBe("bot_b");
  expect(after.answer).toMatch(ANSWER);
  expect(after.answer).not.toBe(before);
  expect(lock.signal.aborted).toBe(false);
  await lock.release();
});
