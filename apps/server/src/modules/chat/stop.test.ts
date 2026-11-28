/** `requestStop` names only the turn or answer it read, and only while that turn still holds the lock. */
import { afterEach, expect, it, vi } from "vitest";
import { keys, newId } from "@botyard/core";
import { requestStop, tryLock } from "./store.ts";
import { startHarness, type Harness } from "./test-helpers.ts";

const ANSWER_ID = /^answer_[0-9a-hjkmnp-tv-z]{26}$/;

let h: Harness | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});

function answerStopKey(answer: string): string {
  return `stop#answer#${answer}`;
}

function isStopKey(sk: string): boolean {
  return sk === "stop#turn" || sk.startsWith("stop#answer#");
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      resolve();
    }, { once: true });
  });
}

function gateStopReads(harness: Harness, conversationId: string) {
  const pk = keys.messages(conversationId);
  const originalGet = harness.ctx.docs.get.bind(harness.ctx.docs);
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let releaseGate!: () => void;
  const hold = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const pending: Promise<unknown>[] = [];
  const spy = vi.spyOn(harness.ctx.docs, "get").mockImplementation(async <T>(docPk: string, sk: string) => {
    if (docPk === pk && isStopKey(sk)) {
      markStarted();
      const read = (async () => {
        await hold;
        return originalGet<T>(docPk, sk);
      })();
      pending.push(read);
      return read;
    }
    return originalGet<T>(docPk, sk);
  });

  function release() {
    releaseGate();
  }

  function restore() {
    releaseGate();
    spy.mockRestore();
  }

  async function waitUntilSettled() {
    releaseGate();
    for (;;) {
      const batch = pending.splice(0);
      if (batch.length > 0) {
        await Promise.allSettled(batch);
      }
      // Flush continuations so follow-up reads or aborts run before returning.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      if (pending.length === 0) {
        break;
      }
    }
    spy.mockRestore();
  }

  return { started, release, restore, waitUntilSettled };
}

it("asks the condition about the current answer and writes an approved stop under that answer key", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const pk = keys.messages("conv_stop");
  const lock = (await tryLock(h.ctx, "conv_stop", 60_000, "test"))!;
  await lock.answering("bot_atlas");

  const asked: { botId?: string; answer?: string }[] = [];
  expect(await requestStop(h.ctx, "conv_stop", "alice", (turn) => {
    asked.push(turn);
    return false;
  })).toBe(false);
  expect(asked).toEqual([{ botId: "bot_atlas", answer: expect.stringMatching(ANSWER_ID) }]);
  const answer = asked[0]!.answer!;
  expect(await h.ctx.docs.get(pk, "stop#turn")).toBeNull();
  expect(await h.ctx.docs.get(pk, answerStopKey(answer))).toBeNull();

  const aborted = waitForAbort(lock.signal);
  expect(await requestStop(h.ctx, "conv_stop", "alice", async (turn) => {
    return turn.botId === "bot_atlas" && turn.answer === answer;
  })).toBe(true);
  expect(await h.ctx.docs.get(pk, "stop#turn")).toBeNull();
  expect((await h.ctx.docs.get(pk, answerStopKey(answer)))?.data).toMatchObject({
    holder: lock.holder,
    answer,
    by: "alice",
    at: expect.any(Number),
  });
  await aborted;
  expect(lock.signal.aborted).toBe(true);
  await lock.release();
});

it("does not abort a later answer when an answer stop targets an earlier answer", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const lock = (await tryLock(h.ctx, "conv_stop", 60_000, "test"))!;
  await lock.answering("bot_a");

  const gate = gateStopReads(h, "conv_stop");
  expect(await requestStop(h.ctx, "conv_stop", "alice", (turn) => {
    return turn.botId === "bot_a";
  })).toBe(true);
  await gate.started;
  expect(lock.signal.aborted).toBe(false);

  await lock.answering("bot_b");
  await gate.waitUntilSettled();
  expect(lock.signal.aborted).toBe(false);

  const recheck = gateStopReads(h, "conv_stop");
  h.ctx.events.publish({ type: "conversation.changed", conversationId: "conv_stop" });
  await recheck.started;
  await recheck.waitUntilSettled();
  expect(lock.signal.aborted).toBe(false);

  await lock.release();
});

it("aborts after the lock moves to another answer when the whole turn is stopped", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const pk = keys.messages("conv_stop");
  const lock = (await tryLock(h.ctx, "conv_stop", 60_000, "test"))!;
  await lock.answering("bot_a");

  const gate = gateStopReads(h, "conv_stop");
  expect(await requestStop(h.ctx, "conv_stop", "alice")).toBe(true);
  await gate.started;
  expect(lock.signal.aborted).toBe(false);

  await lock.answering("bot_b");
  expect(lock.signal.aborted).toBe(false);

  const aborted = waitForAbort(lock.signal);
  gate.release();
  await aborted;
  gate.restore();

  const record = (await h.ctx.docs.get(pk, "stop#turn"))?.data;
  expect(record).toMatchObject({ holder: lock.holder, by: "alice", at: expect.any(Number) });
  expect(record).not.toHaveProperty("answer");
  await lock.release();
});

it("keeps a pending whole-turn stop intact when an answer stop is written after it", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const pk = keys.messages("conv_stop");
  const lock = (await tryLock(h.ctx, "conv_stop", 60_000, "test"))!;
  await lock.answering("bot_a");

  const gate = gateStopReads(h, "conv_stop");
  expect(await requestStop(h.ctx, "conv_stop", "alice")).toBe(true);
  await gate.started;
  expect(lock.signal.aborted).toBe(false);

  let answerA: string | undefined;
  expect(await requestStop(h.ctx, "conv_stop", "bob", (turn) => {
    answerA = turn.answer;
    return turn.botId === "bot_a";
  })).toBe(true);
  expect(answerA).toMatch(ANSWER_ID);

  await lock.answering("bot_b");
  expect(lock.signal.aborted).toBe(false);

  const aborted = waitForAbort(lock.signal);
  await gate.waitUntilSettled();

  const turnRecord = (await h.ctx.docs.get(pk, "stop#turn"))?.data;
  expect(turnRecord).toMatchObject({ holder: lock.holder, by: "alice" });
  expect(turnRecord).not.toHaveProperty("answer");
  expect((await h.ctx.docs.get(pk, answerStopKey(answerA!)))?.data).toMatchObject({
    holder: lock.holder,
    answer: answerA,
    by: "bob",
  });

  await aborted;
  expect(lock.signal.aborted).toBe(true);
  await lock.release();
});

it("stores stops for different answers under separate keys so a late stop does not overwrite a newer one", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const pk = keys.messages("conv_stop");
  const lock = (await tryLock(h.ctx, "conv_stop", 60_000, "test"))!;
  await lock.answering("bot_a");

  let markA1Paused!: () => void;
  const a1Paused = new Promise<void>((resolve) => {
    markA1Paused = resolve;
  });
  let releaseA1!: () => void;
  const holdA1 = new Promise<void>((resolve) => {
    releaseA1 = resolve;
  });
  let answerA1: string | undefined;
  const stopA1 = requestStop(h.ctx, "conv_stop", "alice", async (turn) => {
    answerA1 = turn.answer;
    markA1Paused();
    await holdA1;
    return turn.botId === "bot_a";
  });
  await a1Paused;
  expect(answerA1).toMatch(ANSWER_ID);

  await lock.answering("bot_b");

  const gate = gateStopReads(h, "conv_stop");
  let answerA2: string | undefined;
  expect(await requestStop(h.ctx, "conv_stop", "bob", (turn) => {
    answerA2 = turn.answer;
    return turn.botId === "bot_b";
  })).toBe(true);
  await gate.started;
  expect(answerA2).toMatch(ANSWER_ID);
  expect(answerA2).not.toBe(answerA1);

  releaseA1();
  expect(await stopA1).toBe(true);

  const aborted = waitForAbort(lock.signal);
  await gate.waitUntilSettled();

  expect((await h.ctx.docs.get(pk, answerStopKey(answerA1!)))?.data).toMatchObject({
    holder: lock.holder,
    answer: answerA1,
    by: "alice",
  });
  expect((await h.ctx.docs.get(pk, answerStopKey(answerA2!)))?.data).toMatchObject({
    holder: lock.holder,
    answer: answerA2,
    by: "bob",
  });

  await aborted;
  expect(lock.signal.aborted).toBe(true);
  await lock.release();
});

it("refuses conditional stops on a legacy lock without an answer while still allowing a whole-turn stop", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const pk = keys.messages("conv_stop");
  const holder = keys.turnHolder(newId("turn", h.ctx.now()));
  await h.ctx.docs.put(pk, keys.turnLock, { owner: "legacy", at: h.ctx.now(), holder, botId: "bot_a" });
  await h.ctx.docs.put(pk, holder, {});

  const only = vi.fn(() => {
    return true;
  });
  expect(await requestStop(h.ctx, "conv_stop", "alice", only)).toBe(false);
  expect(only).not.toHaveBeenCalled();
  expect((await h.ctx.docs.query(pk, { prefix: "stop#" })).items).toEqual([]);

  expect(await requestStop(h.ctx, "conv_stop", "alice")).toBe(true);
  const record = (await h.ctx.docs.get(pk, "stop#turn"))?.data;
  expect(record).toMatchObject({ holder, by: "alice", at: expect.any(Number) });
  expect(record).not.toHaveProperty("answer");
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
  expect((await harness.ctx.docs.query(keys.messages("conv_stop"), { prefix: "stop#" })).items).toEqual([]);

  const gate = gateStopReads(harness, "conv_stop");
  harness.ctx.events.publish({ type: "conversation.changed", conversationId: "conv_stop" });
  await gate.started;
  await gate.waitUntilSettled();
  expect(next!.signal.aborted).toBe(false);
  await next!.release();
});

it("does not stop a lock whose holder is malformed", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  const answer = newId("answer", h.ctx.now());

  const pkEmpty = keys.messages("conv_bad_empty");
  await h.ctx.docs.put(pkEmpty, keys.turnLock, { owner: "test", at: h.ctx.now(), holder: "holder#", answer, botId: "bot_a" });
  await h.ctx.docs.put(pkEmpty, "holder#", { sentinel: true });
  const onlyEmpty = vi.fn(() => {
    return true;
  });
  expect(await requestStop(h.ctx, "conv_bad_empty", "alice")).toBe(false);
  expect(await requestStop(h.ctx, "conv_bad_empty", "alice", onlyEmpty)).toBe(false);
  expect(onlyEmpty).not.toHaveBeenCalled();
  expect((await h.ctx.docs.query(pkEmpty, { prefix: "stop#" })).items).toEqual([]);

  const pkStop = keys.messages("conv_bad_stop");
  await h.ctx.docs.put(pkStop, keys.turnLock, { owner: "test", at: h.ctx.now(), holder: "stop#turn", answer, botId: "bot_a" });
  await h.ctx.docs.put(pkStop, "stop#turn", { sentinel: true });
  const onlyStop = vi.fn(() => {
    return true;
  });
  expect(await requestStop(h.ctx, "conv_bad_stop", "alice")).toBe(false);
  expect(await requestStop(h.ctx, "conv_bad_stop", "alice", onlyStop)).toBe(false);
  expect(onlyStop).not.toHaveBeenCalled();
  expect((await h.ctx.docs.get(pkStop, "stop#turn"))?.data).toEqual({ sentinel: true });
  expect((await h.ctx.docs.query(pkStop, { prefix: "stop#answer#" })).items).toEqual([]);
});

it("keeps the latest answering bot and answer when answering races with a lock renewal", async () => {
  h = await startHarness({}, { BOTYARD_SEED: "off" });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const pk = keys.messages("conv_stop");
  const lock = (await tryLock(h.ctx, "conv_stop", 60_000, "test"))!;
  await lock.answering("bot_a");

  const before = (await h.ctx.docs.get<{ botId?: string; answer?: string }>(pk, keys.turnLock))?.data;
  expect(before?.botId).toBe("bot_a");
  expect(before?.answer).toMatch(ANSWER_ID);

  const originalTransact = h.ctx.docs.transact.bind(h.ctx.docs);
  let markRenewalStarted!: () => void;
  const renewalStarted = new Promise<void>((resolve) => {
    markRenewalStarted = resolve;
  });
  let releaseRenewal!: () => void;
  const holdRenewal = new Promise<void>((resolve) => {
    releaseRenewal = resolve;
  });
  let renewalFinished: Promise<void> | undefined;
  let gated = false;
  let botBAnswer: string | undefined;

  vi.spyOn(h.ctx.docs, "transact").mockImplementation(async (txPk, ops) => {
    const lockPut = txPk === pk
      ? ops.find((op) => {
        return op.type === "put" && op.sk === keys.turnLock;
      })
      : undefined;
    if (lockPut && !gated) {
      gated = true;
      markRenewalStarted();
      renewalFinished = (async () => {
        await holdRenewal;
        await originalTransact(txPk, ops);
      })();
      return renewalFinished;
    }
    if (lockPut && lockPut.type === "put") {
      const data = lockPut.data as { botId?: string; answer?: string };
      if (data.botId === "bot_b") {
        botBAnswer = data.answer;
      }
    }
    return originalTransact(txPk, ops);
  });

  vi.advanceTimersByTime(30_000);
  await renewalStarted;

  const switching = lock.answering("bot_b");
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  releaseRenewal();
  await Promise.all([switching, renewalFinished]);

  const after = (await h.ctx.docs.get<{ botId?: string; answer?: string }>(pk, keys.turnLock))?.data;
  expect(botBAnswer).toMatch(ANSWER_ID);
  expect(botBAnswer).not.toBe(before?.answer);
  expect(after?.botId).toBe("bot_b");
  expect(after?.answer).toBe(botBAnswer);
  expect(lock.signal.aborted).toBe(false);

  await lock.release();
});
