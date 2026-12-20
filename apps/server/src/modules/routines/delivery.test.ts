// Routine runs on the real job queue with storage faults injected into the
// document store. The bot runner is a deterministic offline fake.
import { afterEach, expect, it, vi } from "vitest";
import {
  MemoryDocumentStore, MemoryObjectStore, keys,
  type BotRunRequest, type Job, type PutOptions, type Routine, type RoutineRun,
} from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import queueModule from "../queue/index.ts";
import routines from "./index.ts";

/** Fails matching writes with a non-condition storage error while `fail` says so. */
class FaultyDocs extends MemoryDocumentStore {
  fail: (pk: string, sk: string, data: unknown) => boolean = () => false;
  override async put<T>(pk: string, sk: string, data: T, options?: PutOptions) {
    if (this.fail(pk, sk, data)) throw new Error("Storage unavailable (injected).");
    return super.put(pk, sk, data, options);
  }
}

const isRun = (sk: string) => sk.startsWith("run#");
const status = (data: unknown) => (data as { status?: string }).status;

let now = 1_000_000;
const apps: BotyardApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  now = 1_000_000;
});

async function fixture(docs = new FaultyDocs({ now: () => now }), objects = new MemoryObjectStore({ now: () => now })) {
  const app = await createTestApp({ modules: [queueModule, routines], now: () => now, docs, objects });
  apps.push(app);
  let n = 0;
  const runner = vi.fn(async (request: BotRunRequest) => {
    n++;
    return { conversationId: `conv-${n}`, messageId: `msg-${n}`, text: `Answer ${n} to ${request.prompt}` };
  });
  app.ctx.services.runner = { run: runner };
  await docs.put(keys.workspace, keys.bot("bot"), { id: "bot" });
  const res = await app.app.request("/api/routines", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Daily", prompt: "Review", botId: "bot", trigger: { type: "manual" } }),
  });
  expect(res.status).toBe(201);
  const routine = await res.json() as Routine;
  const queue = app.ctx.services.queue!;
  async function trigger() {
    const res = await app.app.request(`/api/routines/${routine.id}/run`, { method: "POST" });
    expect(res.status).toBe(202);
    return await res.json() as RoutineRun;
  }
  const run = async (id: string) => (await docs.get<RoutineRun>(keys.routineRuns(routine.id), keys.routineRun(id)))!.data;
  const job = async (id: string) => (await queue.get("routines", id)) as Job;
  /** Runs everything due now, then moves the clock past any backoff or lease. */
  async function step(ms = 10 * 60_000) {
    const ran = await queue.drain("routines");
    now += ms;
    return ran;
  }
  const history = async () => {
    const res = await app.app.request(`/api/routines/${routine.id}/runs`);
    return (await res.json() as { items: RoutineRun[] }).items;
  };
  return { app, docs, objects, runner, routine, trigger, run, job, step, history };
}

it("does not call the bot again when the success write fails once", async () => {
  const f = await fixture();
  let failures = 1;
  f.docs.fail = (_pk, sk, data) => isRun(sk) && status(data) === "succeeded" && failures-- > 0;
  const { id } = await f.trigger();
  for (let i = 0; i < 4; i++) await f.step();
  expect(f.runner).toHaveBeenCalledTimes(1);
  expect(await f.run(id)).toMatchObject({ status: "succeeded", conversationId: "conv-1", resultPreview: "Answer 1 to Review" });
  expect(await f.job(id)).toMatchObject({ status: "done" });
  // The recovered answer's checkpoint is removed once the run is recorded.
  expect((await f.objects.list(`routines/${f.routine.id}/`)).items).toEqual([]);
});

it("records the answer when every attempt's success write fails until storage recovers", async () => {
  const f = await fixture();
  let down = true;
  f.docs.fail = (_pk, sk, data) => down && isRun(sk) && status(data) !== "queued" && status(data) !== "running";
  const { id } = await f.trigger();
  for (let i = 0; i < 6; i++) await f.step();
  // Both queue attempts are used, but the finished answer is still pending, not lost.
  expect(f.runner).toHaveBeenCalledTimes(1);
  expect(await f.run(id)).toMatchObject({ status: "running" });
  expect(await f.job(id)).toMatchObject({ status: "running", attempts: 2 });
  down = false;
  await f.step();
  expect(f.runner).toHaveBeenCalledTimes(1);
  expect(await f.run(id)).toMatchObject({ status: "succeeded", conversationId: "conv-1" });
  expect(await f.job(id)).toMatchObject({ status: "failed" });
  expect((await f.app.ctx.docs.get<Routine>(keys.workspace, keys.routine(f.routine.id)))!.data.lastRunStatus).toBe("succeeded");
});

it("keeps normal retries when the bot itself fails", async () => {
  const f = await fixture();
  f.runner.mockRejectedValueOnce(new Error("Bot busy"));
  const { id } = await f.trigger();
  for (let i = 0; i < 3; i++) await f.step();
  expect(f.runner).toHaveBeenCalledTimes(2);
  // The fake numbers only the answers it gives: the first attempt threw.
  expect(await f.run(id)).toMatchObject({ status: "succeeded", conversationId: "conv-1" });
});

it("fails the run, not leaves it running, when the bot fails every attempt and the failure write fails for a while", async () => {
  const f = await fixture();
  f.runner.mockRejectedValue(new Error("Bot unavailable"));
  let failures = 3;
  f.docs.fail = (_pk, sk, data) => isRun(sk) && status(data) === "failed" && failures-- > 0;
  const { id } = await f.trigger();
  for (let i = 0; i < 8; i++) await f.step();
  expect(f.runner).toHaveBeenCalledTimes(2);
  expect(await f.run(id)).toMatchObject({ status: "failed", error: "Bot unavailable" });
  expect(await f.job(id)).toMatchObject({ status: "failed", lastError: "Bot unavailable" });
});

it("reconciles a run left running after its job ended (data from before the fix)", async () => {
  const f = await fixture();
  const { id } = await f.trigger();
  const doc = (await f.docs.get<RoutineRun>(keys.routineRuns(f.routine.id), keys.routineRun(id)))!;
  await f.docs.put(doc.pk, doc.sk, { ...doc.data, status: "running", startedAt: now }, { condition: { version: doc.version } });
  const jobDoc = (await f.docs.get<Job>(keys.queue("routines"), keys.job(id)))!;
  await f.docs.transact(jobDoc.pk, [
    { type: "put", sk: jobDoc.sk, data: { ...jobDoc.data, status: "failed", attempts: 2, lastError: "Storage unavailable" } },
    { type: "delete", sk: keys.jobDue(jobDoc.data.availableAt, id) },
  ]);
  now += 4 * 3_600_000;
  const [item] = await f.history();
  expect(item).toMatchObject({ id, status: "failed" });
  expect(f.runner).not.toHaveBeenCalled();
  expect(await f.run(id)).toMatchObject({ status: "failed" });
});

it("leaves a run alone while its job is still pending", async () => {
  const f = await fixture();
  const { id } = await f.trigger();
  expect((await f.history())[0]).toMatchObject({ id, status: "queued" });
  await f.step();
  expect(await f.run(id)).toMatchObject({ status: "succeeded" });
});

it("finishes a routine summary that failed after the history repair recorded the run", async () => {
  const f = await fixture();
  const { id } = await f.trigger();
  const doc = (await f.docs.get<RoutineRun>(keys.routineRuns(f.routine.id), keys.routineRun(id)))!;
  await f.docs.put(doc.pk, doc.sk, { ...doc.data, status: "running", startedAt: now }, { condition: { version: doc.version } });
  const jobDoc = (await f.docs.get<Job>(keys.queue("routines"), keys.job(id)))!;
  await f.docs.transact(jobDoc.pk, [
    { type: "put", sk: jobDoc.sk, data: { ...jobDoc.data, status: "failed", attempts: 2 } },
    { type: "delete", sk: keys.jobDue(jobDoc.data.availableAt, id) },
  ]);
  let failures = 1;
  f.docs.fail = (_pk, sk) => sk === keys.routine(f.routine.id) && failures-- > 0;
  // The run is recorded as failed even though its summary write failed.
  expect((await f.history())[0]).toMatchObject({ id, status: "failed" });
  const summary = async () => (await f.docs.get<Routine>(keys.workspace, keys.routine(f.routine.id)))!.data.lastRunStatus;
  expect(await summary()).toBeUndefined();
  await f.history();
  expect(await summary()).toBe("failed");
  expect(await f.run(id)).toMatchObject({ summaryPending: false });
});
