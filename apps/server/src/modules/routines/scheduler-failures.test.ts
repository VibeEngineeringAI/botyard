/** One routine the scheduler cannot read or start must not hold up the others, and must not be retried every poll. */
import { afterEach, expect, it, vi } from "vitest";
import { MemoryDocumentStore, keys, type Job, type JobQueue, type Routine, type RoutineRun } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import routines, { SCHEDULE_REFRESH_MS } from "./index.ts";

let now = 0;
const apps: BotyardApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  now = 0;
  vi.useRealTimers();
});

/** A queue shared by every process that only records jobs; runs are not executed. */
function recordingQueue(jobs = new Map<string, Job>()) {
  return {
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
}

const routine = (id: string, extra: Partial<Routine> = {}): Routine => ({
  id, name: id, prompt: `SECRET-PROMPT-${id}`, botId: "bot", trigger: { type: "schedule", cron: "* * * * *", timezone: "UTC" },
  enabled: true, nextRunAt: 60_000, createdBy: "alice", createdAt: 0, updatedAt: 0, ...extra,
});

/**
 * Processes sharing one store and one queue. Reads of routines in `broken`
 * fail like a transient storage error whose message quotes the stored row.
 */
async function cluster(processes: number) {
  vi.useFakeTimers();
  const docs = new MemoryDocumentStore({ now: () => now });
  const broken = new Set<string>();
  const reads = new Map<string, number>();
  const get = docs.get.bind(docs);
  docs.get = (async (pk: string, sk: string) => {
    if (sk.startsWith("routine#")) reads.set(sk, (reads.get(sk) ?? 0) + 1);
    if (broken.has(sk)) throw new SyntaxError(`Unexpected token in JSON: "{\\"prompt\\":\\"SECRET-PROMPT\\"..." is not valid JSON`);
    return get(pk, sk);
  }) as typeof docs.get;
  await docs.put(keys.workspace, keys.bot("bot"), { id: "bot" });
  const jobs = new Map<string, Job>();
  const logs: { message: string; extra?: Record<string, unknown> }[] = [];
  const ctxs: BotyardApp["ctx"][] = [];
  for (let i = 0; i < processes; i++) {
    const app = await createTestApp({ modules: [routines], now: () => now, docs });
    apps.push(app);
    ctxs.push(app.ctx);
    app.ctx.services.queue = recordingQueue(jobs);
    app.ctx.log = (_scope, message, extra) => void logs.push({ message, ...(extra && { extra }) });
  }
  async function poll(time: number) {
    now = time;
    // Release every process's interval callback before any can resume its storage reads.
    vi.advanceTimersByTime(5000);
    await vi.advanceTimersByTimeAsync(0);
  }
  async function pollUntil(end: number) {
    for (let time = now + 5000; time <= end; time += 5000) await poll(time);
  }
  async function history(id: string) {
    return (await docs.query<RoutineRun>(keys.routineRuns(id), { prefix: "run#" })).items.map((doc) => doc.data.dedupeKey);
  }
  const occurrences = (id: string, ...times: number[]) => times.map((time) => `sched:${id}:${time}`);
  return { ctxs, docs, broken, reads, jobs, logs, poll, pollUntil, history, occurrences };
}

it("keeps running a healthy routine on two servers while its neighbour cannot be read, then catches the neighbour up once", async () => {
  const c = await cluster(2);
  // rtn_a sorts first, so before the fix its failed read ended every pass before rtn_b.
  for (const id of ["rtn_a", "rtn_b"]) await c.docs.put(keys.workspace, keys.routine(id), routine(id));
  c.broken.add(keys.routine("rtn_a"));
  await c.pollUntil(185_000);
  // Three due periods: the healthy routine ran in each, exactly once despite two schedulers.
  expect(await c.history("rtn_b")).toEqual(c.occurrences("rtn_b", 60_000, 120_000, 180_000));
  expect(c.jobs.size).toBe(3);
  expect(await c.history("rtn_a")).toEqual([]);
  // Backoff, not a read every five-second poll: each process failed at 60s and 120s (next try at 240s).
  expect(c.reads.get(keys.routine("rtn_a"))).toBe(4);
  const failures = c.logs.filter((log) => log.extra?.routineId === "rtn_a");
  expect(failures.map((log) => [log.extra!.failures, log.extra!.retryInSeconds])).toEqual([[1, 60], [1, 60], [2, 120], [2, 120]]);
  expect(failures[0]!.message).toContain("other routines are not affected");
  expect(failures[0]!.extra!.error).toContain("SyntaxError");
  expect(JSON.stringify(c.logs)).not.toContain("SECRET");
  // One routine failing is not reported as the whole store failing.
  expect(c.logs.some((log) => log.message.includes("any due routine"))).toBe(false);

  c.broken.clear();
  await c.pollUntil(250_000);
  // Recovery runs only the most recent missed occurrence, once, and says it works again.
  expect(await c.history("rtn_a")).toEqual(c.occurrences("rtn_a", 240_000));
  expect(c.logs.filter((log) => log.message.includes("works again")).map((log) => log.extra)).toEqual([
    { routineId: "rtn_a", failuresBefore: 2 }, { routineId: "rtn_a", failuresBefore: 2 },
  ]);
  await c.pollUntil(365_000);
  expect(await c.history("rtn_a")).toEqual(c.occurrences("rtn_a", 240_000, 300_000, 360_000));
  expect(await c.history("rtn_b")).toEqual(c.occurrences("rtn_b", 60_000, 120_000, 180_000, 240_000, 300_000, 360_000));
  expect(c.jobs.size).toBe(9);
});

it("caps retries of a routine that keeps failing at one per full refresh, and forgets it once deleted", async () => {
  const c = await cluster(1);
  for (const id of ["rtn_a", "rtn_b"]) await c.docs.put(keys.workspace, keys.routine(id), routine(id));
  c.broken.add(keys.routine("rtn_a"));
  await c.pollUntil(3_600_000);
  // 1, 2, 4 minutes, then every five: 60s, 120s, 240s, 480s, 780s, ... — 14 reads in an hour, not 708.
  const reads = c.reads.get(keys.routine("rtn_a"))!;
  expect(reads).toBe(14);
  expect(c.logs.filter((log) => log.extra?.routineId === "rtn_a")).toHaveLength(reads);
  expect(c.logs.at(-1)!.extra).toMatchObject({ retryInSeconds: SCHEDULE_REFRESH_MS / 1000 });
  expect(await c.history("rtn_b")).toHaveLength(60);
  await c.docs.delete(keys.workspace, keys.routine("rtn_a"));
  c.broken.clear();
  const before = c.reads.get(keys.routine("rtn_a"));
  await c.pollUntil(4_200_000);
  expect(c.reads.get(keys.routine("rtn_a"))).toBe(before);
});

it("skips a malformed stored routine without stopping the list, and reports a failing list on every poll", async () => {
  const c = await cluster(1);
  await c.docs.put(keys.workspace, keys.routine("rtn_a"), { ...routine("rtn_a"), trigger: undefined });
  await c.docs.put(keys.workspace, keys.routine("rtn_b"), routine("rtn_b"));
  await c.pollUntil(65_000);
  expect(await c.history("rtn_b")).toEqual(c.occurrences("rtn_b", 60_000));
  // Tried at the first poll and once more after its one-minute backoff.
  expect(c.logs.filter((log) => log.extra?.routineId === "rtn_a").map((log) => [log.extra!.failures, log.extra!.error])).toEqual([
    [1, expect.stringContaining("TypeError")], [2, expect.stringContaining("TypeError")],
  ]);
  expect(JSON.stringify(c.logs)).not.toContain("SECRET");

  // Listing failing stops the poll and says so, every poll, until it works again.
  const query = c.docs.query.bind(c.docs);
  c.docs.query = (async () => { throw new Error("The table is unavailable."); }) as typeof c.docs.query;
  const polled = c.logs.length;
  await c.pollUntil(125_000 + SCHEDULE_REFRESH_MS + 10_000);
  const listing = c.logs.slice(polled).filter((log) => log.message.includes("Could not poll scheduled routines"));
  expect(listing.length).toBeGreaterThanOrEqual(2);
  expect(listing[0]!.extra).toEqual({ error: "Error: The table is unavailable." });
  c.docs.query = query;
  c.broken.clear();
  await c.pollUntil(now + SCHEDULE_REFRESH_MS + 5000);
  expect((await c.history("rtn_b")).length).toBeGreaterThan(1);
});

it("reports every due routine failing at once as a store problem, not only per routine", async () => {
  const c = await cluster(1);
  for (const id of ["rtn_a", "rtn_b"]) await c.docs.put(keys.workspace, keys.routine(id), routine(id));
  c.broken.add(keys.routine("rtn_a"));
  c.broken.add(keys.routine("rtn_b"));
  await c.pollUntil(65_000);
  expect(c.logs.filter((log) => log.extra?.routineId)).toHaveLength(2);
  expect(c.logs.filter((log) => log.message.includes("any due routine"))).toEqual([
    { message: expect.stringContaining("check the document store"), extra: { routines: 2, error: expect.stringContaining("SyntaxError") } },
  ]);
  expect(JSON.stringify(c.logs)).not.toContain("SECRET");
  c.broken.clear();
  await c.pollUntil(125_000);
  // Both recover after their backoff and run the latest missed occurrence once.
  expect(await c.history("rtn_a")).toEqual(c.occurrences("rtn_a", 120_000));
  expect(await c.history("rtn_b")).toEqual(c.occurrences("rtn_b", 120_000));
});

it("ends a backoff quietly when the routine is deleted, and treats a non-numeric next run time as a broken row", async () => {
  const c = await cluster(1);
  await c.docs.put(keys.workspace, keys.routine("rtn_a"), routine("rtn_a"));
  await c.docs.put(keys.workspace, keys.routine("rtn_b"), { ...routine("rtn_b"), nextRunAt: "soon" });
  c.broken.add(keys.routine("rtn_a"));
  await c.pollUntil(65_000);
  expect(c.logs.filter((log) => log.extra?.routineId === "rtn_b").map((log) => log.extra!.error)).toEqual([
    expect.stringContaining("no valid next run time"), expect.stringContaining("no valid next run time"),
  ]);
  expect(c.jobs.size).toBe(0);
  // Deleted while backing off: its change event makes it read once more, and nothing claims it works again.
  c.broken.clear();
  await c.docs.delete(keys.workspace, keys.routine("rtn_a"));
  c.ctxs[0]!.events.publish({ type: "routine.changed", routineId: "rtn_a" });
  const reads = c.reads.get(keys.routine("rtn_a"))!;
  await c.pollUntil(500_000);
  expect(c.reads.get(keys.routine("rtn_a"))).toBe(reads + 1);
  expect(c.logs.some((log) => log.message.includes("works again"))).toBe(false);
});

it("keeps a backoff to one retry delay when the clock steps back", async () => {
  const c = await cluster(1);
  now = 1_000_000;
  await c.docs.put(keys.workspace, keys.routine("rtn_a"), routine("rtn_a", { nextRunAt: 400_000 }));
  c.broken.add(keys.routine("rtn_a"));
  await c.poll(1_000_000);
  expect(c.logs.at(-1)!.extra).toMatchObject({ routineId: "rtn_a", retryInSeconds: 60 });
  c.broken.clear();
  // The clock steps back 500 s: the routine is retried a minute later, not 560 s later at the old retry time.
  await c.poll(500_000);
  await c.pollUntil(555_000);
  expect(await c.history("rtn_a")).toEqual([]);
  await c.pollUntil(565_000);
  expect(await c.history("rtn_a")).toHaveLength(1);
});
