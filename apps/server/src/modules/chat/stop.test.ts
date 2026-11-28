/** `requestStop` names only the turn or answer it read, and only while that turn still holds the lock. */
import { afterEach, expect, it, vi } from "vitest";
import { keys, newId } from "@botyard/core";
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
  const h = await start();
  const lock = await lockAnswering(h, "bot_atlas");
  const asked: { botId?: string; answer: string }[] = [];
  expect(await requestStop(h.ctx, CONV, "alice", (turn) => (asked.push(turn), false))).toBe(false);
  expect(asked).toEqual([{ botId: "bot_atlas", answer: expect.stringMatching(ANSWER) }]);
  expect(await stopRecords(h)).toEqual([]);

  const answer = asked[0]!.answer;
  expect(await requestStop(h.ctx, CONV, "alice", (turn) => turn.answer === answer)).toBe(true);
  expect(await record(h, "stop#turn")).toBeUndefined();
  expect(await record(h, answerStopKey(answer))).toMatchObject({ holder: lock.holder, answer, by: "alice" });
  await aborted(lock.signal);
  await lock.release();
});

it("does not abort a later answer for a stop that named an earlier one", async () => {
  const h = await start();
  const lock = await lockAnswering(h, "bot_a");
  const reads = holdStopReads(h);
  expect(await requestStop(h.ctx, CONV, "alice", (turn) => turn.botId === "bot_a")).toBe(true);
  await reads.reached;
  await lock.answering("bot_b");
  await reads.settled();
  expect(lock.signal.aborted).toBe(false);

  const again = holdStopReads(h);
  h.ctx.events.publish({ type: "conversation.changed", conversationId: CONV });
  await again.reached;
  await again.settled();
  expect(lock.signal.aborted).toBe(false);
  await lock.release();
});

it("still ends the whole turn on a Stop read after the lock moved to another answer", async () => {
  const h = await start();
  const lock = await lockAnswering(h, "bot_a");
  const reads = holdStopReads(h);
  expect(await requestStop(h.ctx, CONV, "alice")).toBe(true);
  await reads.reached;
  await lock.answering("bot_b");
  expect(lock.signal.aborted).toBe(false);
  reads.open();
  await aborted(lock.signal);
  await reads.settled();
  expect(await record(h, "stop#turn")).toEqual({ holder: lock.holder, by: "alice", at: expect.any(Number) });
  await lock.release();
});

it("keeps a pending Stop when an answer stop is written after it", async () => {
  const h = await start();
  const lock = await lockAnswering(h, "bot_a");
  const reads = holdStopReads(h);
  expect(await requestStop(h.ctx, CONV, "alice")).toBe(true);
  await reads.reached;
  let answer = "";
  expect(await requestStop(h.ctx, CONV, "bob", (turn) => ((answer = turn.answer), true))).toBe(true);
  await lock.answering("bot_b");
  const done = aborted(lock.signal);
  await reads.settled();
  await done;
  expect(await record(h, "stop#turn")).toMatchObject({ holder: lock.holder, by: "alice" });
  expect(await record(h, answerStopKey(answer))).toMatchObject({ holder: lock.holder, answer, by: "bob" });
  await lock.release();
});

it("keeps a newer answer's stop when a stop for an earlier answer is written late", async () => {
  const h = await start();
  const lock = await lockAnswering(h, "bot_a");
  let first = "";
  let pause!: () => void;
  let resume!: () => void;
  const paused = new Promise<void>((done) => { pause = done; });
  const resumed = new Promise<void>((done) => { resume = done; });
  const late = requestStop(h.ctx, CONV, "alice", async (turn) => {
    first = turn.answer;
    pause();
    await resumed;
    return true;
  });
  await paused;
  await lock.answering("bot_b");

  const reads = holdStopReads(h);
  let second = "";
  expect(await requestStop(h.ctx, CONV, "bob", (turn) => ((second = turn.answer), true))).toBe(true);
  expect(second).not.toBe(first);
  resume();
  expect(await late).toBe(true);
  const done = aborted(lock.signal);
  await reads.settled();
  await done;
  expect(await record(h, answerStopKey(first))).toMatchObject({ answer: first, by: "alice" });
  expect(await record(h, answerStopKey(second))).toMatchObject({ answer: second, by: "bob" });
  await lock.release();
});

it("still finds a stop when the other stop record cannot be read", async () => {
  const h = await start();
  const lock = await lockAnswering(h, "bot_a");
  const get = h.ctx.docs.get.bind(h.ctx.docs);
  vi.spyOn(h.ctx.docs, "get").mockImplementation(async <T>(partition: string, sk: string) =>
    sk.startsWith("stop#answer#") ? Promise.reject(new Error("The store is unavailable.")) : get<T>(partition, sk));
  expect(await requestStop(h.ctx, CONV, "alice")).toBe(true);
  await aborted(lock.signal);
  await lock.release();
});

it("declines a conditional stop on a lock with no well-formed answer id, and still takes a Stop", async () => {
  const h = await start();
  for (const [conversationId, answer] of [["conv_legacy", undefined], ["conv_bad_answer", "answer#bad"]] as const) {
    const partition = keys.messages(conversationId);
    const holder = keys.turnHolder(newId("turn", h.ctx.now()));
    await h.ctx.docs.put(partition, keys.turnLock, { owner: "older", at: h.ctx.now(), holder, botId: "bot_a", ...(answer ? { answer } : {}) });
    await h.ctx.docs.put(partition, holder, {});
    const only = vi.fn(() => true);
    expect(await requestStop(h.ctx, conversationId, "alice", only)).toBe(false);
    expect(only).not.toHaveBeenCalled();
    expect(await stopRecords(h, conversationId)).toEqual([]);
    expect(await requestStop(h.ctx, conversationId, "alice")).toBe(true);
    expect((await h.ctx.docs.get(partition, "stop#turn"))?.data).toEqual({ holder, by: "alice", at: expect.any(Number) });
  }
});

it("writes nothing when the turn it read let go of the lock before the request was written", async () => {
  const h = await start();
  const first = (await tryLock(h.ctx, CONV, 60_000, "test"))!;
  let next: Awaited<ReturnType<typeof tryLock>> = null;
  expect(await requestStop(h.ctx, CONV, "alice", async () => {
    await first.release();
    next = await tryLock(h.ctx, CONV, 60_000, "test");
    return true;
  })).toBe(false);
  expect(await stopRecords(h)).toEqual([]);
  const reads = holdStopReads(h);
  h.ctx.events.publish({ type: "conversation.changed", conversationId: CONV });
  await reads.reached;
  await reads.settled();
  expect(next!.signal.aborted).toBe(false);
  await next!.release();
});

it("does not stop a lock whose holder is not a turn holder id", async () => {
  const h = await start();
  const answer = newId("answer", h.ctx.now());
  for (const holder of ["holder#", "stop#turn"]) {
    const conversationId = `conv_bad_${holder.length}`;
    const partition = keys.messages(conversationId);
    await h.ctx.docs.put(partition, keys.turnLock, { owner: "test", at: h.ctx.now(), holder, answer, botId: "bot_a" });
    await h.ctx.docs.put(partition, holder, { sentinel: true });
    const only = vi.fn(() => true);
    expect(await requestStop(h.ctx, conversationId, "alice")).toBe(false);
    expect(await requestStop(h.ctx, conversationId, "alice", only)).toBe(false);
    expect(only).not.toHaveBeenCalled();
    expect((await stopRecords(h, conversationId)).map((doc) => doc.data)).toEqual(holder === "stop#turn" ? [{ sentinel: true }] : []);
  }
});

it("keeps the newer answer on the lock when a renewal carrying the older one lands late", async () => {
  const h = await start();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const lock = await lockAnswering(h, "bot_a");
  const before = (await h.ctx.docs.get<{ answer: string }>(pk, keys.turnLock))!.data.answer;
  const transact = h.ctx.docs.transact.bind(h.ctx.docs);
  let reach!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((done) => { reach = done; });
  const gate = new Promise<void>((done) => { open = done; });
  let held: Promise<void> | undefined;
  vi.spyOn(h.ctx.docs, "transact").mockImplementation(async (partition, ops) => {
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
  const after = (await h.ctx.docs.get<{ botId: string; answer: string }>(pk, keys.turnLock))!.data;
  expect(after.botId).toBe("bot_b");
  expect(after.answer).toMatch(ANSWER);
  expect(after.answer).not.toBe(before);
  expect(lock.signal.aborted).toBe(false);
  await lock.release();
});
