/** How often routines may run, how many one person may have, and what the scheduler costs while idle. */
import { afterEach, expect, it, vi } from "vitest";
import { MemoryDocumentStore, keys, type Job, type JobQueue, type Routine, type RoutineRun } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import routines from "./index.ts";

/** A queue that only records jobs; runs are not executed. */
function recordingQueue() {
  const jobs = new Map<string, Job>();
  const queue = {
    async enqueue(name: string, payload: unknown, opts?: { id?: string; maxAttempts?: number }) {
      const id = opts!.id!;
      const created = !jobs.has(id);
      if (created) jobs.set(id, { id, queue: name, payload, status: "queued", attempts: 0, maxAttempts: opts!.maxAttempts ?? 1, availableAt: 0, createdAt: 0 });
      return { id, created };
    },
    async get(_: string, id: string) { return jobs.get(id) ?? null; },
    process() { return { async stop() {} }; },
    async drain() { return 0; },
  } as unknown as JobQueue;
  return { jobs, queue };
}

let now = 0;
const apps: BotyardApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  now = 0;
  vi.useRealTimers();
});

async function fixture(env: Record<string, string> = {}, docs = new MemoryDocumentStore({ now: () => now })) {
  const app = await createTestApp({ modules: [routines], now: () => now, docs, config: { env } });
  apps.push(app);
  const { jobs, queue } = recordingQueue();
  app.ctx.services.queue = queue;
  await docs.put(keys.workspace, keys.bot("bot"), { id: "bot" });
  function req(method: string, path: string, input?: unknown, userId = "alice") {
    return app.app.request(`/api/routines${path}`, {
      method,
      headers: { "content-type": "application/json", [TEST_VIEWER_HEADER]: JSON.stringify({ userId, role: "member" }) },
      ...(input !== undefined && { body: JSON.stringify(input) }),
    });
  }
  const scheduled = (cron: string) => ({ name: "R", prompt: "p", botId: "bot", trigger: { type: "schedule", cron, timezone: "UTC" } });
  async function poll(time: number) {
    now = time;
    await vi.advanceTimersByTimeAsync(5000);
  }
  return { app, ctx: app.ctx, docs, jobs, req, scheduled, poll };
}

it("refuses schedules that would run more than once a minute, for members and admins alike", async () => {
  const { req, scheduled, app } = await fixture();
  for (const cron of ["* * * * * *", "*/5 * * * * *", "0,30 * * * * *"]) {
    const res = await req("POST", "", scheduled(cron));
    expect(res.status, cron).toBe(400);
    expect(await res.json()).toEqual({ error: { code: "invalid_cron", message: "A routine can run at most once a minute. Use five fields, or a single number in the seconds field." } });
  }
  const admin = await app.app.request("/api/routines", {
    method: "POST",
    headers: { "content-type": "application/json", [TEST_VIEWER_HEADER]: JSON.stringify({ userId: "boss", role: "admin" }) },
    body: JSON.stringify(scheduled("* * * * * *")),
  });
  expect(admin.status).toBe(400);
  expect((await req("POST", "", scheduled("30 * * * * *"))).status).toBe(201);
  expect((await req("POST", "", scheduled("* * * * *"))).status).toBe(201);
  const preview = await (await req("POST", "/describe-cron", { cron: "* * * * * *" })).json();
  expect(preview).toMatchObject({ valid: false, next: [] });
});

it("runs a stored every-second routine (saved before the limit) at most once a minute", async () => {
  vi.useFakeTimers();
  const { docs, jobs, poll } = await fixture();
  const routine: Routine = {
    id: "rtn_fast", name: "Fast", prompt: "p", botId: "bot", trigger: { type: "schedule", cron: "* * * * * *", timezone: "UTC" },
    enabled: true, nextRunAt: 1000, createdBy: "alice", createdAt: 0, updatedAt: 0,
  };
  await docs.put(keys.workspace, keys.routine(routine.id), routine);
  for (let time = 5000; time <= 125_000; time += 5000) await poll(time);
  // Polls every 5 s for two minutes: three runs (at the start and after each minute), not 25.
  expect(jobs.size).toBe(3);
  const runs = (await docs.query<RoutineRun>(keys.routineRuns(routine.id), { prefix: "run#" })).items.map((d) => d.data.dedupeKey);
  expect(runs).toEqual(["sched:rtn_fast:5000", "sched:rtn_fast:65000", "sched:rtn_fast:125000"]);
});

it("caps routines per person, also when one person creates many at once", async () => {
  const { req, scheduled } = await fixture({ BOTYARD_MAX_ROUTINES_PER_PERSON: "3" });
  const answers = await Promise.all(Array.from({ length: 6 }, () => req("POST", "", scheduled("0 9 * * *"))));
  expect(answers.map((res) => res.status).sort()).toEqual([201, 201, 201, 409, 409, 409]);
  const refused = await req("POST", "", scheduled("0 9 * * *"));
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: { code: "too_many_routines", message: "You already have 3 routines, the most one person can have. Delete one you no longer need first." } });
  // Someone else is not affected, and deleting one frees a place.
  expect((await req("POST", "", scheduled("0 9 * * *"), "bob")).status).toBe(201);
  const [first] = (await (await req("GET", "")).json()).items as Routine[];
  expect((await req("DELETE", `/${first!.id}`)).status).toBe(200);
  expect((await req("POST", "", scheduled("0 9 * * *"))).status).toBe(201);
});

it("reads nothing while no routine is due, and re-reads the list every five minutes", async () => {
  vi.useFakeTimers();
  const { docs, req, scheduled, poll, jobs } = await fixture();
  for (let i = 0; i < 3; i++) expect((await req("POST", "", scheduled("0 9 1 1 *"))).status).toBe(201);
  await poll(5000);
  let gets = 0;
  let lists = 0;
  const get = docs.get.bind(docs);
  const query = docs.query.bind(docs);
  docs.get = ((pk: string, sk: string) => {
    if (sk.startsWith("routine#")) gets++;
    return get(pk, sk);
  }) as typeof docs.get;
  docs.query = ((pk: string, options?: { prefix?: string }) => {
    if (options?.prefix === keys.routine("")) lists++;
    return query(pk, options);
  }) as typeof docs.query;
  // One idle hour: 720 polls. Before, each read every routine (720 list queries an hour, each billed per routine).
  for (let time = 10_000; time <= 3_605_000; time += 5000) await poll(time);
  expect(gets).toBe(0);
  expect(lists).toBe(12);
  expect(jobs.size).toBe(0);
});

it("picks up a routine changed by another process from its event, or at the next full read if the event was lost", async () => {
  vi.useFakeTimers();
  const { docs, ctx, jobs, poll } = await fixture();
  await poll(5000);
  const routine = (id: string): Routine => ({
    id, name: id, prompt: "p", botId: "bot", trigger: { type: "schedule", cron: "* * * * *", timezone: "UTC" },
    enabled: true, nextRunAt: 60_000, createdBy: "alice", createdAt: 0, updatedAt: 0,
  });
  // Written by "another process": one announced, one whose event never arrived.
  await docs.put(keys.workspace, keys.routine("rtn_announced"), routine("rtn_announced"));
  ctx.events.publish({ type: "routine.changed", routineId: "rtn_announced" });
  await docs.put(keys.workspace, keys.routine("rtn_silent"), routine("rtn_silent"));
  await poll(60_000);
  expect([...jobs.values()].map((job) => (job.payload as { routineId: string }).routineId)).toEqual(["rtn_announced"]);
  await poll(305_000);
  expect(new Set([...jobs.values()].map((job) => (job.payload as { routineId: string }).routineId))).toEqual(new Set(["rtn_announced", "rtn_silent"]));
});
