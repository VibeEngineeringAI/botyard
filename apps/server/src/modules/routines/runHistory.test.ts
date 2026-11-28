import { afterEach, expect, it, vi } from "vitest";
import { MemoryDocumentStore, keys, type BotRunRequest, type Job, type JobQueue, type ProcessOptions, type RoutineRun, type WorkspaceEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import routines from "./index.ts";

/** A queue whose jobs the test moves by hand, like the durable one: a failed attempt goes back to "queued" until its retry is due. */
function fakeQueue() {
  const jobs = new Map<string, Job>();
  let handler: (job: Job) => Promise<void>;
  let options: ProcessOptions | undefined;
  const queue: JobQueue = {
    async enqueue(queue, payload, opts) {
      const id = opts!.id!;
      const created = !jobs.has(id);
      if (created) jobs.set(id, { id, queue, payload, status: "queued", attempts: 0, maxAttempts: opts!.maxAttempts!, availableAt: now, createdAt: now });
      return { id, created };
    },
    async get<T>(_: string, id: string) { return jobs.get(id) as Job<T> ?? null; },
    process(_, fn, opts) {
      handler = fn as typeof handler;
      options = opts;
      return { async stop() {} };
    },
    async drain() {
      let count = 0;
      for (const job of jobs.values()) {
        if (job.status !== "queued") continue;
        count++;
        job.attempts++;
        job.status = "running";
        try {
          await handler(job);
          job.status = "done";
        } catch (error) {
          job.lastError = String(error instanceof Error ? error.message : error);
          job.status = job.attempts >= job.maxAttempts ? "failed" : "queued";
          job.availableAt = now + 2000;
          if (job.status === "failed") await options?.onFailed?.(job, error);
        }
      }
      return count;
    },
  };
  return { jobs, queue };
}

let now = 1_000;
const apps: BotyardApp[] = [];
async function fixture() {
  const docs = new MemoryDocumentStore({ now: () => now });
  const fake = fakeQueue();
  const app = await createTestApp({ modules: [routines], now: () => now, docs });
  apps.push(app);
  const runner = vi.fn(async (_: BotRunRequest) => ({ conversationId: "chat", messageId: "message", text: "Done" }));
  app.ctx.services.runner = { run: runner };
  app.ctx.services.queue = fake.queue;
  await docs.put(keys.workspace, keys.bot("bot"), { id: "bot" });
  const events: WorkspaceEvent[] = [];
  app.ctx.events.subscribe((e) => events.push(e));
  const req = (method: string, path: string, body?: unknown) =>
    app.app.request(`/api/routines${path}`, { method, ...(body !== undefined && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  const routine = await (await req("POST", "", { name: "Daily", prompt: "Go", botId: "bot", trigger: { type: "manual" } })).json();
  const history = async (): Promise<RoutineRun[]> => (await (await req("GET", `/${routine.id}/runs`)).json()).items;
  const stored = async (runId: string) => (await docs.get<RoutineRun>(keys.routineRuns(routine.id), keys.routineRun(runId)))!;
  return { ...fake, runner, events, req, routine, history, stored, docs, service: app.ctx.services.routines! };
}
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  now = 1_000;
});

it("records a failed attempt as queued for its retry, not running, and clears the error when the retry succeeds", async () => {
  const f = await fixture();
  const run: RoutineRun = await (await f.req("POST", `/${f.routine.id}/run`)).json();
  f.runner.mockRejectedValueOnce(new Error("Model provider timed out"));
  now = 2_000;
  await f.queue.drain("routines");
  // Durable state: the queue holds the job for its retry; the run says the same.
  expect(f.jobs.get(run.id)).toMatchObject({ status: "queued", attempts: 1, lastError: "Model provider timed out" });
  expect((await f.stored(run.id)).data).toMatchObject({ status: "queued", startedAt: 2_000, error: "Model provider timed out" });
  expect((await f.stored(run.id)).data).not.toHaveProperty("finishedAt");
  expect((await f.history())[0]).toMatchObject({ status: "queued", startedAt: 2_000, error: "Model provider timed out" });
  expect(f.events.filter((e) => e.type === "routine.run").map((e) => e.status)).toEqual(["queued", "running", "queued"]);

  now = 9_000;
  await f.queue.drain("routines");
  const done = await f.service.waitFor(f.routine.id, run.id);
  expect(done).toMatchObject({ status: "succeeded", startedAt: 9_000, finishedAt: 9_000, resultPreview: "Done" });
  expect(done).not.toHaveProperty("error");
});

it("fails the run with the last error once the retries are used up", async () => {
  const f = await fixture();
  const run: RoutineRun = await (await f.req("POST", `/${f.routine.id}/run`)).json();
  f.runner.mockRejectedValueOnce(new Error("First")).mockRejectedValueOnce(new Error("Second"));
  await f.queue.drain("routines");
  await f.queue.drain("routines");
  expect(await f.service.waitFor(f.routine.id, run.id)).toMatchObject({ status: "failed", error: "Second" });
  expect(f.jobs.get(run.id)?.status).toBe("failed");
});

it("shows a run left 'running' by an older server as queued when its job is waiting for a retry", async () => {
  const f = await fixture();
  const run: RoutineRun = await (await f.req("POST", `/${f.routine.id}/run`)).json();
  // What the old code left behind: the run still "running", the job back in the queue with its error.
  const doc = await f.stored(run.id);
  await f.docs.put(doc.pk, doc.sk, { ...doc.data, status: "running", startedAt: 1_500 });
  f.jobs.set(run.id, { ...f.jobs.get(run.id)!, status: "queued", attempts: 1, lastError: "Bot unavailable", availableAt: 5_000 });
  expect((await f.history())[0]).toMatchObject({ status: "queued", startedAt: 1_500, error: "Bot unavailable" });
  // Nothing is written by reading.
  expect((await f.stored(run.id)).data.status).toBe("running");
});

it("shows a running run whose worker stopped renewing its lease as queued, and a live one as running", async () => {
  const f = await fixture();
  const run: RoutineRun = await (await f.req("POST", `/${f.routine.id}/run`)).json();
  const doc = await f.stored(run.id);
  await f.docs.put(doc.pk, doc.sk, { ...doc.data, status: "running", startedAt: 1_000 });
  f.jobs.set(run.id, { ...f.jobs.get(run.id)!, status: "running", attempts: 1, availableAt: 300_000 });
  now = 200_000;
  expect((await f.history())[0]).toMatchObject({ status: "running" });
  now = 300_000;
  const stale = (await f.history())[0]!;
  expect(stale).toMatchObject({ status: "queued", startedAt: 1_000 });
  expect(stale).not.toHaveProperty("error");
});

it("shows a run whose last attempt lost its worker, or whose job failed, as failed rather than waiting to retry", async () => {
  const f = await fixture();
  const run: RoutineRun = await (await f.req("POST", `/${f.routine.id}/run`)).json();
  const doc = await f.stored(run.id);
  await f.docs.put(doc.pk, doc.sk, { ...doc.data, status: "running", startedAt: 1_000 });
  f.jobs.set(run.id, { ...f.jobs.get(run.id)!, status: "running", attempts: 2, availableAt: 300_000 });
  now = 300_000;
  expect((await f.history())[0]).toMatchObject({ status: "failed", error: "The worker stopped before the run finished." });
  f.jobs.set(run.id, { ...f.jobs.get(run.id)!, status: "failed", lastError: "Bot unavailable" });
  expect((await f.history())[0]).toMatchObject({ status: "failed", error: "Bot unavailable" });
});

it("starts a reclaimed attempt's clock when it starts, not when the dead worker started", async () => {
  const f = await fixture();
  const run: RoutineRun = await (await f.req("POST", `/${f.routine.id}/run`)).json();
  const doc = await f.stored(run.id);
  await f.docs.put(doc.pk, doc.sk, { ...doc.data, status: "running", startedAt: 1_000 });
  now = 400_000;
  await f.queue.drain("routines");
  expect(await f.service.waitFor(f.routine.id, run.id)).toMatchObject({ status: "succeeded", startedAt: 400_000 });
});
