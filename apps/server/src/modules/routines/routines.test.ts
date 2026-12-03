import { afterEach, expect, it, vi } from "vitest";
import { ConditionFailedError, MemoryDocumentStore, keys, type BotRunRequest, type Job, type JobQueue, type ProcessOptions, type Routine, type RoutineRun, type WorkspaceEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { HttpError } from "../../context.ts";
import { TurnInProgressError } from "../chat/store.ts";
import routines from "./index.ts";
import { ADMIT_MAX_ATTEMPTS } from "./runs.ts";
import { shelveBot, unshelveBot } from "../bots/retire.ts";

function fakeQueue(jobs = new Map<string, Job>()) {
  let handler: (job: Job, context?: { signal: AbortSignal }) => Promise<void>;
  let options: ProcessOptions | undefined;
  const queue: JobQueue = {
    async enqueue(queue, payload, opts) {
      const id = opts!.id!;
      const created = !jobs.has(id);
      if (created) jobs.set(id, { id, queue, payload, status: "queued", attempts: 0, maxAttempts: opts!.maxAttempts!, availableAt: 0, createdAt: 0 });
      return { id, created };
    },
    async get<T>(_: string, id: string) { return jobs.get(id) as Job<T> ?? null; },
    process(_, fn, opts) {
      handler = fn as typeof handler;
      options = opts;
      return { async stop() {} };
    },
    async drain(name) {
      let count = 0;
      for (const job of jobs.values()) {
        if (job.queue !== name || job.status !== "queued") continue;
        count++;
        job.attempts++;
        try {
          await handler(job);
          job.status = "done";
        } catch (error) {
          if (job.attempts >= job.maxAttempts) {
            job.status = "failed";
            await options?.onFailed?.(job, error);
          }
        }
      }
      return count;
    },
  };
  return { jobs, queue,
    fail: (id: string) => options?.onFailed?.(jobs.get(id)!, new Error("Lease exhausted")),
    replay: (id: string, signal?: AbortSignal) => handler(jobs.get(id)!, signal ? { signal } : undefined) };
}

let now = 0;
const apps: BotyardApp[] = [];
async function fixture(docs = new MemoryDocumentStore({ now: () => now }), fake = fakeQueue()) {
  const app = await createTestApp({ modules: [routines], now: () => now, docs });
  apps.push(app);
  const runner = vi.fn(async (_: BotRunRequest) => ({ conversationId: "chat", messageId: "message", text: "X".repeat(800) }));
  app.ctx.services.runner = { run: runner };
  app.ctx.services.queue = fake.queue;
  await docs.put(keys.workspace, keys.bot("bot"), { id: "bot" });
  const events: WorkspaceEvent[] = [];
  app.ctx.events.subscribe(e => events.push(e));
  function req(method: string, path = "", input?: unknown) {
    return app.app.request(`/api/routines${path}`, { method, ...(input !== undefined && { body: JSON.stringify(input), headers: { "content-type": "application/json" } }) });
  }
  async function create(extra: Record<string, unknown> = {}): Promise<Routine> {
    const res = await req("POST", "", { name: "Daily", prompt: "Review {{payload.name}}", botId: "bot", trigger: { type: "manual" }, ...extra });
    expect(res.status).toBe(201);
    return res.json();
  }
  return { ...fake, runner, events, req, create, docs, ctx: app.ctx, service: app.ctx.services.routines!, close: app.close };
}
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  now = 0;
  vi.useRealTimers();
});

it("validates cron and timezone, and previews and saves Berlin times across DST", async () => {
  now = Date.parse("2026-03-27T09:00:00Z");
  const { req, create } = await fixture();
  const trigger = { type: "schedule", cron: "0 9 * * *", timezone: "Europe/Berlin" };
  const routine = await create({ trigger });
  const preview = await (await req("POST", "/describe-cron", trigger)).json();
  expect(preview).toEqual({ valid: true, description: "Every day at 09:00 (Europe/Berlin)", next:
    ["03-28T08", "03-29T07", "03-30T07", "03-31T07", "04-01T07"].map(t => Date.parse(`2026-${t}:00:00Z`)) });
  expect(routine.nextRunAt).toBe(preview.next[0]);
  for (const [cron, description] of [["0 9 * * 1-5", "Every weekday at 09:00"], ["*/5 * * * *", "Every 5 minutes"], ["0 * * * *", "Every hour"]]) {
    expect(await (await req("POST", "/describe-cron", { cron })).json()).toMatchObject({ valid: true, description: description + " (UTC)" });
  }
  for (const [change, code] of [[{ cron: "99 0 * * *" }, "invalid_cron"], [{ timezone: "Europe/Never" }, "invalid_timezone"]] as const) {
    const invalid = { ...trigger, ...change };
    const response = await req("PATCH", "/" + routine.id, { trigger: invalid });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code, message: expect.any(String) } });
    expect(await (await req("POST", "/describe-cron", invalid)).json()).toMatchObject({ valid: false, next: [] });
  }
});

it("lists, reads, updates and deletes routines and preserves omitted PATCH fields", async () => {
  const { req, create, events } = await fixture();
  const trigger = { type: "webhook", endpointId: "custom endpoint" };
  const routine = await create({ trigger });
  const path = "/" + routine.id;
  expect(await (await req("GET", path)).json()).toEqual(routine);
  expect(await (await req("GET")).json()).toEqual({ items: [routine] });
  expect(await (await req("PATCH", path, { trigger: { type: "schedule", cron: "* * * * *" } })).json()).toMatchObject({ nextRunAt: 60000 });
  expect(await (await req("PATCH", path, { enabled: false })).json()).not.toHaveProperty("nextRunAt");
  expect(await (await req("PATCH", path, { name: "Renamed" })).json()).toMatchObject({ enabled: false, name: "Renamed" });
  expect(await (await req("DELETE", path)).json()).toEqual({ ok: true });
  expect(events.filter(e => e.type === "routine.changed")).toHaveLength(5);
  for (const [method, suffix] of [["GET", ""], ["PATCH", ""], ["DELETE", ""], ["POST", "/run"], ["GET", "/runs"]]) {
    const response = await req(method!, path + suffix, method === "PATCH" ? {} : undefined);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found", message: expect.any(String) } });
  }
});

it("reports invalid bodies, missing bots and invalid paging arguments", async () => {
  const { req, create } = await fixture();
  const { id } = await create();
  for (const [request, code] of [
    [req("POST"), "invalid_json"], [req("POST", "", {}), "invalid_request"],
    [req("PATCH", "/" + id, { botId: "no-bot" }), "invalid_bot"],
    [req("GET", "/" + id + "/runs?limit=0"), "invalid_limit"],
    [req("GET", "/" + id + "/runs?cursor=!"), "invalid_cursor"],
  ] as const) {
    const response = await request;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code, message: expect.any(String) } });
  }
});

it("deduplicates concurrent requests, expands the first payload, publishes transitions and pages newest first", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const request = { trigger: "webhook" as const, dedupeKey: "dlv:one", payload: { name: "Ada" } };
  const results = await Promise.all(Array.from({ length: 5 }, () => f.service.trigger(id, request)));
  expect(results.filter(r => r.created)).toHaveLength(1);
  const run = results[0]!.run;
  expect(results.every(r => r.run.id === run.id)).toBe(true);
  expect(f.jobs.size).toBe(1);
  await expect(f.service.waitFor(id, run.id, 0)).rejects.toThrow("Timed out");
  const waiting = f.service.waitFor(id, run.id);
  now = 1;
  await f.queue.drain("routines");
  expect(await waiting).toMatchObject({ status: "succeeded", startedAt: 1, finishedAt: 1, conversationId: "chat", resultPreview: "X".repeat(500) });
  await f.replay(run.id);
  expect(f.runner).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    botId: "bot", prompt: "Review Ada", title: "Daily — 1970-01-01", trigger: { type: "routine", ref: run.id }, ownerId: "service",
  }));
  expect(f.events.filter(e => e.type === "routine.run").map(e => e.status)).toEqual(["queued", "running", "succeeded"]);
  expect(await (await f.req("GET", "/" + id)).json()).toMatchObject({ lastRunStatus: "succeeded", lastRunAt: 1 });
  const manual = await (await f.req("POST", "/" + id + "/run")).json();
  const history = "/" + id + "/runs?limit=1";
  const page = await (await f.req("GET", history)).json();
  expect(page.items).toEqual([manual]);
  expect((await (await f.req("GET", history + "&cursor=" + page.cursor)).json()).items).toEqual([await waiting]);
  for (const sk of [keys.routineRun(run.id), keys.routineDedupe(request.dedupeKey)]) {
    expect((await f.docs.get(keys.routineRuns(id), sk))?.expiresAt).toBe(90 * 86_400_000);
  }
});

it("admits simultaneous distinct webhook deliveries for the same routine", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const requests = ["first", "second", "third"].map(dedupeKey => ({ trigger: "webhook" as const, dedupeKey }));
  const results = await Promise.all(requests.map(request => f.service.trigger(id, request)));
  expect(results.every(result => result.created)).toBe(true);
  expect(f.jobs.size).toBe(requests.length);
  await f.queue.drain("routines");
  expect(f.runner).toHaveBeenCalledTimes(requests.length);
});

it("keeps an approved webhook routine eligible for resume after contention", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const { run } = await f.service.trigger(id, { trigger: "webhook", dedupeKey: "resume-contention" });
  const resume = { generation: 1, conversationId: "conv", messageId: "msg" };
  const pk = keys.routineRuns(id);
  const sk = keys.routineRun(run.id);
  const stored = (await f.docs.get<Record<string, unknown>>(pk, sk))!;
  await f.docs.put(pk, sk, { ...stored.data, status: "awaiting_approval", approval: resume });
  const conflict = vi.spyOn(f.docs, "put").mockRejectedValue(new ConditionFailedError());
  expect(await f.service.resumeRun!(id, run.id, resume)).toBe("retry");
  conflict.mockRestore();
  expect(await f.service.resumeRun!(id, run.id, resume)).toBe("dispatched");
  expect(f.jobs.has(run.id + ".resume.1")).toBe(true);
});

it("an exhausted older job cannot fail a parked run or its queued replacement", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const { run } = await f.service.trigger(id, { trigger: "webhook", dedupeKey: "stale-job" });
  const pk = keys.routineRuns(id);
  const sk = keys.routineRun(run.id);
  const stored = (await f.docs.get<Record<string, unknown>>(pk, sk))!;
  for (const next of [
    { status: "awaiting_approval", currentJobId: run.id },
    { status: "queued", currentJobId: run.id + ".resume.1" },
  ]) {
    await f.docs.put(pk, sk, { ...stored.data, ...next });
    await f.fail(run.id);
    expect((await f.docs.get(pk, sk))?.data).toMatchObject(next);
  }
});

it("reclaims a saved webhook resume answer without running the bot again", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const { run } = await f.service.trigger(id, { trigger: "webhook", dedupeKey: "saved-resume" });
  const pk = keys.routineRuns(id);
  const sk = keys.routineRun(run.id);
  const stored = (await f.docs.get<Record<string, unknown>>(pk, sk))!;
  const job = f.jobs.get(run.id)!;
  const jobId = run.id + ".resume.1";
  const resume = { generation: 1, conversationId: "conv", messageId: "msg" };
  f.jobs.set(jobId, { ...job, id: jobId, payload: { ...(job.payload as object), resume } });
  await f.docs.put(pk, sk, { ...stored.data, status: "running", resumeStartedGen: 1, lastGeneration: 1, currentJobId: jobId });
  const key = `routines/${id}/${run.id}/answer.json`;
  await f.ctx.objects.put(key, Buffer.from(JSON.stringify({ conversationId: "conv", resultPreview: "Sent", finishedAt: now })));
  await f.replay(jobId);
  expect(f.runner).not.toHaveBeenCalled();
  expect(await f.service.getRun!(id, run.id)).toMatchObject({ status: "succeeded", resultPreview: "Sent" });
  expect(await f.ctx.objects.head(key)).toBeNull();
});

it("never repeats a webhook routine after its bot may have acted", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const { run } = await f.service.trigger(id, { trigger: "webhook", dedupeKey: "side-effect" });
  let effects = 0;
  f.runner.mockImplementation(async () => { effects++; throw new Error("Lost the answer after the action"); });
  await f.queue.drain("routines");
  await f.replay(run.id);
  expect(effects).toBe(1);
  expect(await f.service.waitFor(id, run.id)).toMatchObject({ status: "failed" });
});

it("keeps large webhook payloads in object storage and executes them on retry", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const payload = { name: "A".repeat(6000) };
  const { run } = await f.service.trigger(id, { trigger: "webhook", dedupeKey: "abc", payload });
  const object = await f.ctx.objects.get(`routines/${id}/${run.id}/payload.json`);
  expect(JSON.parse(new TextDecoder().decode(await object!.bytes()))).toEqual(payload);
  expect(JSON.stringify(f.jobs.get(run.id)!.payload)).not.toContain("AAAA");
  f.runner.mockRejectedValueOnce(new TurnInProgressError());
  await f.queue.drain("routines");
  expect(f.jobs.get(run.id)?.status).toBe("queued");
  await f.queue.drain("routines");
  expect(f.runner).toHaveBeenCalledTimes(2);
  expect(f.runner.mock.calls[1]![0].prompt).toBe("Review " + payload.name);
  expect((await f.service.waitFor(id, run.id)).status).toBe("succeeded");
});

it("allows disabled routines only through manual HTTP runs and records exhausted retries", async () => {
  const f = await fixture();
  const { id } = await f.create({ enabled: false });
  const request = { trigger: "manual" as const, dedupeKey: "manual" };
  await expect(f.service.trigger(id, request)).rejects.toMatchObject({ code: "routine_disabled" });
  await expect(f.service.trigger("missing", request)).rejects.toMatchObject({ code: "not_found" });
  const response = await f.req("POST", "/" + id + "/run");
  expect(response.status).toBe(202);
  const run: RoutineRun = await response.json();
  f.runner.mockRejectedValue(new Error("Bot unavailable"));
  await f.queue.drain("routines");
  await f.queue.drain("routines");
  expect(await f.service.waitFor(id, run.id)).toMatchObject({ status: "failed", error: "Bot unavailable" });
  await f.replay(run.id);
  expect(f.runner).toHaveBeenCalledTimes(2);
  expect(f.runner.mock.calls[0]![0].prompt).toBe("Review ");
  expect(await (await f.req("GET", "/" + id)).json()).toMatchObject({ lastRunStatus: "failed" });
});

it("fails a queued run after deletion", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const { run } = await f.service.trigger(id, { trigger: "manual", dedupeKey: "one" });
  await f.req("DELETE", "/" + id);
  await f.queue.drain("routines");
  expect(await f.service.waitFor(id, run.id)).toMatchObject({ status: "failed", error: expect.stringContaining("deleted") });
  expect(f.runner).not.toHaveBeenCalled();
});

it("schedules concurrently on two servers and runs only the latest missed occurrence after restart", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const { id } = await f.create({ trigger: { type: "schedule", cron: "* * * * *" } });
  const second = await fixture(f.docs, fakeQueue(f.jobs));
  async function poll(time: number) {
    now = time;
    // Release both interval callbacks before either can resume its storage reads.
    vi.advanceTimersByTime(5000);
    await vi.advanceTimersByTimeAsync(0);
  }
  await poll(59_999);
  expect(f.jobs.size).toBe(0);
  await poll(60_000);
  await poll(60_001);
  expect(f.jobs.size).toBe(1);
  const history = async () => (await f.docs.query<RoutineRun>(keys.routineRuns(id), { prefix: "run#", reverse: true })).items.map(d => d.data.dedupeKey);
  expect(await history()).toEqual([`sched:${id}:60000`]);
  await f.close();
  await second.close();
  const resumed = await fixture(f.docs);
  await poll(610_000);
  await poll(659_999);
  expect(await history()).toEqual([`sched:${id}:600000`, `sched:${id}:60000`]);
  expect(await (await resumed.req("GET", "/" + id)).json()).toMatchObject({ nextRunAt: 660_000 });
  await poll(660_000);
  expect(await history()).toHaveLength(3);
});

it("recovers an interrupted enqueue with the original payload", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const request = { trigger: "webhook" as const, dedupeKey: "delivery", payload: { name: "original" } };
  vi.spyOn(f.queue, "enqueue").mockRejectedValueOnce(new Error("Queue unavailable"));
  await expect(f.service.trigger(id, request)).rejects.toThrow("Queue unavailable");
  const retry = await f.service.trigger(id, { ...request, payload: { name: "replacement" } });
  await f.queue.drain("routines");
  expect(f.runner.mock.calls[0]![0].prompt).toBe("Review original");
  expect((await f.service.waitFor(id, retry.run.id)).status).toBe("succeeded");
});

it("lets the worker complete admission if the caller loses the enqueue response", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const enqueue = f.queue.enqueue.bind(f.queue);
  vi.spyOn(f.queue, "enqueue").mockImplementationOnce(async (...args) => {
    await enqueue(...args);
    throw new Error("Connection interrupted");
  });
  const request = { trigger: "manual" as const, dedupeKey: "first" };
  await expect(f.service.trigger(id, request)).rejects.toThrow("Connection interrupted");
  await f.queue.drain("routines");
  const retry = await f.service.trigger(id, request);
  expect(retry).toMatchObject({ created: false, run: { status: "succeeded" } });
  expect(f.runner).toHaveBeenCalledTimes(1);
});

it("won't turn on a routine of an archived bot, and a person's choice outranks the archive's pause", async () => {
  const { req, create, docs } = await fixture();
  const routine = await create();
  await docs.put(keys.workspace, keys.bot("bot"), { id: "bot", name: "Atlas", archived: { at: 0, by: "u", byName: "U", purgeAt: 1 } });
  await docs.put(keys.workspace, keys.routine(routine.id), { ...routine, enabled: false, pausedByArchive: true });
  const refused = await req("PATCH", "/" + routine.id, { enabled: true });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: { code: "bot_archived", message: "Atlas is archived. Restore it before turning this routine on." } });
  // Renaming keeps the pause, even when the editor resends the unchanged `enabled: false`.
  expect(await (await req("PATCH", "/" + routine.id, { name: "Renamed" })).json()).toMatchObject({ pausedByArchive: true });
  expect(await (await req("PATCH", "/" + routine.id, { name: "Again", enabled: false })).json()).toMatchObject({ pausedByArchive: true });
});

it("makes waitFor event-driven, honors AbortSignal, exposes getRun, and threads job signal into runner", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const { run } = await f.service.trigger(id, { trigger: "manual", dedupeKey: "ev" });
  expect(await f.service.getRun?.(id, run.id)).toMatchObject({ id: run.id, status: "queued" });
  expect(await f.service.getRun?.(id, "missing")).toBeNull();

  // Caller AbortSignal cancels waitFor immediately.
  const ac = new AbortController();
  const aborted = f.service.waitFor(id, run.id, 60_000, ac.signal);
  ac.abort(new Error("Caller cancelled"));
  await expect(aborted).rejects.toThrow("Caller cancelled");

  // Event-driven waitFor resolves with only 2 doc reads (initial + post-event), not polling every 100ms.
  const getSpy = vi.spyOn(f.docs, "get");
  const waiting = f.service.waitFor(id, run.id, 60_000);
  await Promise.resolve();
  const readsBefore = getSpy.mock.calls.filter(([, sk]) => sk === keys.routineRun(run.id)).length;
  expect(readsBefore).toBeLessThanOrEqual(1);
  await f.queue.drain("routines");
  expect(await waiting).toMatchObject({ id: run.id, status: "succeeded" });
  const readsAfter = getSpy.mock.calls.filter(([, sk]) => sk === keys.routineRun(run.id)).length;
  expect(readsAfter).toBeLessThanOrEqual(4);
});

it("keeps a due occurrence when a routine is edited before the scheduler polls, and reschedules only schedule changes", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  await f.docs.put(keys.workspace, keys.bot("other"), { id: "other" });
  const { id } = await f.create({ trigger: { type: "schedule", cron: "* * * * *" } });
  const path = "/" + id;
  const patch = async (body: unknown) => {
    const res = await f.req("PATCH", path, body);
    expect(res.status).toBe(200);
    return (await res.json()) as Routine;
  };
  // Due at 60s; the 5s poll has not run yet when each edit lands.
  now = 61_000;
  expect(await patch({ name: "Renamed" })).toMatchObject({ name: "Renamed", nextRunAt: 60_000 });
  expect(await patch({ prompt: "New instructions", botId: "other" })).toMatchObject({ nextRunAt: 60_000 });
  // An editor resending the unchanged schedule and switch is not a schedule change either.
  expect(await patch({ trigger: { type: "schedule", cron: "* * * * *", timezone: "UTC" }, enabled: true })).toMatchObject({ nextRunAt: 60_000 });
  vi.advanceTimersByTime(5000);
  await vi.advanceTimersByTimeAsync(0);
  const history = async () => (await f.docs.query<RoutineRun>(keys.routineRuns(id), { prefix: "run#" })).items.map(d => d.data);
  expect((await history()).map(r => [r.dedupeKey, r.botId])).toEqual([[`sched:${id}:60000`, "other"]]);
  expect(await patch({ name: "After the run" })).toMatchObject({ nextRunAt: 120_000 });

  // A new cron, a new timezone or switching back on starts from now; past occurrences are not replayed.
  now = 190_000;
  expect(await patch({ trigger: { type: "schedule", cron: "*/2 * * * *" } })).toMatchObject({ nextRunAt: 240_000 });
  now = 250_000;
  expect(await patch({ trigger: { type: "schedule", cron: "*/2 * * * *", timezone: "Asia/Kolkata" } })).toMatchObject({ nextRunAt: 360_000 });
  expect(await patch({ enabled: false })).not.toHaveProperty("nextRunAt");
  now = 400_000;
  expect(await patch({ enabled: true })).toMatchObject({ nextRunAt: 480_000 });
  expect(await history()).toHaveLength(1);
});

it("applies two editors' simultaneous saves field by field instead of overwriting the other's", async () => {
  const f = await fixture();
  const routine = await f.create({ trigger: { type: "schedule", cron: "0 9 * * *" } });
  const path = "/" + routine.id;
  const transact = f.docs.transact.bind(f.docs);
  // Editor B's save lands between editor A's read and A's write.
  const spy = vi.spyOn(f.docs, "transact").mockImplementationOnce(async (pk, ops) => {
    const current = (await f.docs.get<Routine>(keys.workspace, keys.routine(routine.id)))!;
    await f.docs.put(keys.workspace, current.sk, { ...current.data, prompt: "B's prompt" }, { condition: { version: current.version } });
    return transact(pk, ops);
  });
  const a = await f.req("PATCH", path, { name: "A's name" });
  expect(a.status).toBe(200);
  expect(spy).toHaveBeenCalledTimes(2);
  expect(await a.json()).toMatchObject({ name: "A's name", prompt: "B's prompt", nextRunAt: routine.nextRunAt });
  const [x, y] = await Promise.all([f.req("PATCH", path, { name: "Both" }), f.req("PATCH", path, { prompt: "Both prompt" })]);
  expect([x.status, y.status]).toEqual([200, 200]);
  expect(await (await f.req("GET", path)).json()).toMatchObject({ name: "Both", prompt: "Both prompt", enabled: true, nextRunAt: routine.nextRunAt });
});

it("drops the archive's pause when a paused routine moves to another bot, so restoring that bot leaves it off", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const archived = { at: 0, by: "u", byName: "U", purgeAt: 1 };
  await f.docs.put(keys.workspace, keys.bot("juno"), { id: "juno", name: "Juno" });
  const { id } = await f.create({ trigger: { type: "schedule", cron: "* * * * *" } });
  const path = "/" + id;
  await f.docs.put(keys.workspace, keys.bot("bot"), { id: "bot", name: "Atlas", archived });
  await shelveBot(f.ctx, "bot", "u", archived.at);
  expect(await (await f.req("GET", path)).json()).toMatchObject({ enabled: false, pausedByArchive: true });

  // Moved to Juno and left off, as the editor sends it.
  const moved = await (await f.req("PATCH", path, { botId: "juno", enabled: false })).json();
  expect(moved).toMatchObject({ botId: "juno", enabled: false });
  expect(moved).not.toHaveProperty("pausedByArchive");
  await f.docs.put(keys.workspace, keys.bot("juno"), { id: "juno", name: "Juno", archived });
  await shelveBot(f.ctx, "juno", "u", archived.at);
  await f.docs.put(keys.workspace, keys.bot("juno"), { id: "juno", name: "Juno" });
  await unshelveBot(f.ctx, "juno");
  // Restoring the bot it was paused for does not reach it either.
  await f.docs.put(keys.workspace, keys.bot("bot"), { id: "bot", name: "Atlas" });
  await unshelveBot(f.ctx, "bot");
  expect(await (await f.req("GET", path)).json()).toMatchObject({ botId: "juno", enabled: false });

  // The next scheduler polls start nothing.
  for (const at of [60_000, 120_000]) {
    now = at;
    await vi.advanceTimersByTimeAsync(5000);
  }
  expect(f.jobs.size).toBe(0);
  expect((await f.docs.query(keys.routineRuns(id), { prefix: "run#" })).items).toHaveLength(0);

  // A routine that stays on its own bot is still turned back on by that bot's restore.
  const kept = await f.create({ trigger: { type: "schedule", cron: "* * * * *" } });
  await f.docs.put(keys.workspace, keys.bot("bot"), { id: "bot", name: "Atlas", archived });
  await shelveBot(f.ctx, "bot", "u", archived.at);
  expect(await (await f.req("PATCH", "/" + kept.id, { name: "Renamed", enabled: false })).json()).toMatchObject({ pausedByArchive: true });
  await f.docs.put(keys.workspace, keys.bot("bot"), { id: "bot", name: "Atlas" });
  await unshelveBot(f.ctx, "bot");
  expect(await (await f.req("GET", "/" + kept.id)).json()).toMatchObject({ enabled: true, nextRunAt: 180_000 });
});

it("bounds admission contention with backoff without false 404s or losing reservations", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const pk = keys.routineRuns(id);
  const origTransact = f.docs.transact.bind(f.docs);
  let admitAttempts = 0;
  const transactSpy = vi.spyOn(f.docs, "transact").mockImplementation(async (txPk, ops) => {
    // Allow reservation creation, then fail every admission transaction with contention.
    if (txPk === pk && ops.some((op) => op.type === "put" && op.sk === keys.routineActive)) {
      admitAttempts++;
      throw new ConditionFailedError("active list contended");
    }
    return origTransact(txPk, ops);
  });

  await expect(f.service.trigger(id, { trigger: "webhook", dedupeKey: "contended-admit" })).rejects.toBeInstanceOf(ConditionFailedError);
  expect(admitAttempts).toBe(ADMIT_MAX_ATTEMPTS);

  // The pending reservation and its queue job remain durable (not lost or turned into a 404).
  const pending = (await f.docs.query(pk, { prefix: "pending#" })).items;
  expect(pending).toHaveLength(1);
  const runId = (pending[0]!.data as { id: string }).id;
  expect(f.jobs.has(runId)).toBe(true);

  // onFailed must rethrow contention (not swallow a false 404) so the queue keeps retrying it.
  admitAttempts = 0;
  await expect(f.fail(runId)).rejects.toBeInstanceOf(ConditionFailedError);
  expect(admitAttempts).toBe(ADMIT_MAX_ATTEMPTS);
  expect((await f.docs.query(pk, { prefix: "pending#" })).items).toHaveLength(1);

  // Once contention clears, a retry or onFailed commits the reservation cleanly without losing it.
  transactSpy.mockRestore();
  const admitted = await f.service.trigger(id, { trigger: "webhook", dedupeKey: "contended-admit" });
  expect(admitted.run.id).toBe(runId);
  expect(admitted.created).toBe(false);
  expect((await f.docs.query(pk, { prefix: "pending#" })).items).toHaveLength(0);
  await f.queue.drain("routines");
  expect((await f.service.waitFor(id, runId)).status).toBe("succeeded");
});

it("recovers cleanly when another worker admits a reservation on the final contention attempt", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const pk = keys.routineRuns(id);
  const origTransact = f.docs.transact.bind(f.docs);
  let admitAttempts = 0;
  vi.spyOn(f.docs, "transact").mockImplementation(async (txPk, ops) => {
    if (txPk === pk && ops.some((op) => op.type === "put" && op.sk === keys.routineActive)) {
      admitAttempts++;
      if (admitAttempts === ADMIT_MAX_ATTEMPTS) {
        // Simulate another worker committing the reservation right before our final attempt fails.
        await origTransact(txPk, ops);
      }
      throw new ConditionFailedError("contended");
    }
    return origTransact(txPk, ops);
  });

  const result = await f.service.trigger(id, { trigger: "webhook", dedupeKey: "final-attempt-win" });
  expect(admitAttempts).toBe(ADMIT_MAX_ATTEMPTS);
  expect(result.created).toBe(true);
  expect(await f.service.getRun!(id, result.run.id)).toMatchObject({ id: result.run.id, status: "queued" });
});

it("aborts contended admission promptly on worker signal or shutdown without losing the reservation", async () => {
  const f = await fixture();
  const { id } = await f.create();
  const pk = keys.routineRuns(id);
  const origTransact = f.docs.transact.bind(f.docs);
  let reservationJobId = "";
  let firstConflict: (() => void) | undefined;
  const hitConflict = new Promise<void>((resolve) => { firstConflict = resolve; });

  // Reserve the run first while failing admission once via fake enqueue interception.
  let failAdmit = true;
  const transactSpy = vi.spyOn(f.docs, "transact").mockImplementation(async (txPk, ops) => {
    if (failAdmit && txPk === pk && ops.some((op) => op.type === "put" && op.sk === keys.routineActive)) {
      firstConflict?.();
      firstConflict = undefined;
      throw new ConditionFailedError("contended");
    }
    return origTransact(txPk, ops);
  });

  // Trigger in background with a job abort test: first seed the reservation and job directly via submit failing on shutdown.
  const pendingSubmit = f.service.trigger(id, { trigger: "webhook", dedupeKey: "shutdown-admit" });
  await hitConflict;
  const pendingDocs = (await f.docs.query(pk, { prefix: "pending#" })).items;
  expect(pendingDocs).toHaveLength(1);
  reservationJobId = (pendingDocs[0]!.data as { id: string }).id;

  // Aborting a worker's signal during contended admission aborts promptly without returning 404 or deleting pending#.
  const jobAbort = new AbortController();
  const workerRun = f.replay(reservationJobId, jobAbort.signal);
  jobAbort.abort(new Error("Worker stopping."));
  await expect(workerRun).rejects.toThrow("Worker stopping.");
  expect((await f.docs.query(pk, { prefix: "pending#" })).items).toHaveLength(1);

  // Closing the server aborts ctx.shutdownSignal so submit's contended admit stops with 503 shutting_down, not 404.
  const closePromise = f.close();
  await expect(pendingSubmit).rejects.toMatchObject({ status: 503, code: "shutting_down" });
  await closePromise;
  transactSpy.mockRestore();
  expect((await f.docs.query(pk, { prefix: "pending#" })).items).toHaveLength(1);
});

it.each(["schedule", "manual"] as const)("retries a %s approval resume after a proven pre-turn refusal instead of failing unknown", async (trigger) => {
  const f = await fixture();
  const { id } = await f.create(
    trigger === "schedule"
      ? { trigger: { type: "schedule", cron: "0 9 * * *" } }
      : { trigger: { type: "manual" } },
  );
  const { run } = await f.service.trigger(id, { trigger, dedupeKey: `resume-preturn-${trigger}` });
  const pk = keys.routineRuns(id);
  const sk = keys.routineRun(run.id);
  const stored = (await f.docs.get<Record<string, unknown>>(pk, sk))!;
  const resume = { generation: 1, conversationId: "conv-1", messageId: "msg-1" };
  await f.docs.put(pk, sk, {
    ...stored.data,
    status: "awaiting_approval",
    conversationId: resume.conversationId,
    approval: { ...resume, requestedAt: now, expiresAt: now + 60_000, pendingCount: 1 },
  });

  expect(await f.service.resumeRun!(id, run.id, resume)).toBe("dispatched");
  f.runner
    .mockRejectedValueOnce(trigger === "schedule" ? new TurnInProgressError() : new HttpError(429, "budget_exceeded", "Budget reached"))
    .mockResolvedValueOnce({ conversationId: "conv-1", messageId: "msg-2", text: "Resumed cleanly" });

  // Attempt 1 hits a proven pre-turn refusal: run returns to queued with resumeStartedGen cleared.
  await f.queue.drain("routines");
  const afterRefusal = (await f.docs.get<Record<string, unknown>>(pk, sk))!.data;
  expect(afterRefusal).toMatchObject({ status: "queued" });
  expect(afterRefusal.resumeStartedGen).toBeUndefined();

  // Attempt 2 executes the resume cleanly and succeeds.
  await f.queue.drain("routines");
  expect(f.runner).toHaveBeenCalledTimes(2);
  expect(await f.service.waitFor(id, run.id)).toMatchObject({ status: "succeeded", resultPreview: "Resumed cleanly" });
});

it("still fails a scheduled approval resume closed on retry after a mid-turn error", async () => {
  const f = await fixture();
  const { id } = await f.create({ trigger: { type: "schedule", cron: "0 9 * * *" } });
  const { run } = await f.service.trigger(id, { trigger: "schedule", dedupeKey: "resume-midturn" });
  const pk = keys.routineRuns(id);
  const sk = keys.routineRun(run.id);
  const stored = (await f.docs.get<Record<string, unknown>>(pk, sk))!;
  const resume = { generation: 1, conversationId: "conv-2", messageId: "msg-2" };
  await f.docs.put(pk, sk, {
    ...stored.data,
    status: "awaiting_approval",
    conversationId: resume.conversationId,
    approval: { ...resume, requestedAt: now, expiresAt: now + 60_000, pendingCount: 1 },
  });

  expect(await f.service.resumeRun!(id, run.id, resume)).toBe("dispatched");
  f.runner.mockRejectedValueOnce(new Error("Upstream model disconnected mid-turn"));

  // Attempt 1 fails mid-turn: resumeStartedGen stays set so attempt 2 refuses to replay the approved turn.
  await f.queue.drain("routines");
  expect((await f.docs.get<Record<string, unknown>>(pk, sk))?.data).toMatchObject({ status: "queued", resumeStartedGen: 1 });

  await f.queue.drain("routines");
  expect(f.runner).toHaveBeenCalledTimes(1);
  expect(await f.service.waitFor(id, run.id)).toMatchObject({
    status: "failed",
    error: "The previous resumed routine run has an unknown outcome.",
  });
});
