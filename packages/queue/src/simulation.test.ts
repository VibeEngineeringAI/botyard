import { MemoryDocumentStore, type DocumentStore, type JobQueue } from "@botyard/core";
import { afterEach, expect, it, vi } from "vitest";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../../apps/server/src/lib/seeded.ts";
import { createJobQueue } from "./index.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Two or three worker processes and a producer that runs no workers share one store. Jobs are
// enqueued at random by the workers (local: their own workers wake at once) and by the producer
// (remote: only polling finds them), some delayed, some failing their first attempt; worker processes
// crash mid-job (their store calls fail from then on and their claims expire) and are replaced.
// Every job runs to completion at least once and ends done; no job runs in two live workers at once;
// a remote job is started within the queue's default maxIdleMs of falling due, a local one at once.
// BOTYARD_EVENTS_QUEUE_SEED / _RUNS / _STEPS replay or widen it.
const QUEUE = "BOTYARD_EVENTS_QUEUE";
const params = simulationParams(QUEUE, { runs: 10, steps: 60 });
const MAX_IDLE_MS = 60_000;
const POLL_MS = 1_000;
const VISIBILITY_MS = 30_000;
const CONCURRENCY = 8;
const MAX_HANDLER_MS = 3_000;

type Proc = { id: number; queue: JobQueue; dead: boolean; worker?: { stop(): Promise<void> } };

it("runs every job to completion, never twice at once, and picks up remote jobs in time, under crashes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  // Crashed processes keep failing their store calls; that is expected noise here.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await forEachSeed(QUEUE, params, async (seed, random) => {
    // The queue shuffles due jobs with Math.random; seeding it too makes a run replayable from its seed.
    vi.spyOn(Math, "random").mockImplementation(random);
    const inner = new MemoryDocumentStore({ now: Date.now });
    const procs: Proc[] = [];
    const log: string[] = [];
    type Tracked = { dueAt: number; by?: Proc; startedAt?: number; completed: boolean; failFirst: boolean };
    const jobs = new Map<string, Tracked>();
    /** Live handlers by job id: the process running it. */
    const running = new Map<string, number>();
    let jobCount = 0;
    const where = () => `seed ${seed}: ${log.slice(-14).join("; ")}`;
    /**
     * Remote jobs (or local ones whose process crashed): within one idle poll of falling due.
     * Local ones: at once, since enqueueing wakes the process's own worker.
     */
    const expectStartedInTime = (id: string, job: Tracked) => {
      const remote = !job.by || job.by.dead;
      const late = (job.startedAt ?? Date.now()) - job.dueAt;
      if (late > (remote ? MAX_IDLE_MS + 50 : 50)) violations.push(`${id} (${remote ? "remote" : "local"}) started ${late} ms after due; ${where()}`);
    };
    const violations: string[] = [];

    const storeFor = (proc: { dead: boolean }): DocumentStore => {
      const guard = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
        if (proc.dead) throw new Error("This process has crashed.");
        // A few milliseconds of store latency, so workers that wake together interleave their claims.
        await new Promise((resolve) => setTimeout(resolve, pickInt(random, 4)));
        if (proc.dead) throw new Error("This process has crashed.");
        return call(...args);
      };
      return {
        get: guard((pk: string, sk: string) => inner.get(pk, sk)),
        put: guard((pk: string, sk: string, data: unknown, options?: Parameters<DocumentStore["put"]>[3]) => inner.put(pk, sk, data, options)),
        delete: guard((pk: string, sk: string, options?: Parameters<DocumentStore["delete"]>[2]) => inner.delete(pk, sk, options)),
        query: guard((pk: string, options?: Parameters<DocumentStore["query"]>[1]) => inner.query(pk, options)),
        transact: guard((pk: string, ops: Parameters<DocumentStore["transact"]>[1]) => inner.transact(pk, ops)),
        ping: async () => undefined,
        close: async () => undefined,
      } as DocumentStore;
    };

    const startProc = () => {
      const proc = { id: procs.length, dead: false } as Proc;
      proc.queue = createJobQueue({ docs: storeFor(proc), now: Date.now, workerId: `worker_${proc.id}` });
      proc.worker = proc.queue.process<{ n: number }>("q", async (job, { signal }) => {
        const tracked = jobs.get(job.id)!;
        // Inside a handler a failed expect would only fail the job, so violations are collected and checked after each step.
        const holder = running.get(job.id);
        if (holder !== undefined && !procs[holder]!.dead) violations.push(`${job.id} runs in worker_${holder} and worker_${proc.id} at once; ${where()}`);
        running.set(job.id, proc.id);
        if (tracked.startedAt === undefined) {
          tracked.startedAt = Date.now();
          expectStartedInTime(job.id, tracked);
        }
        await new Promise((resolve) => setTimeout(resolve, pickInt(random, MAX_HANDLER_MS)));
        if (proc.dead) {
          // A crashed process never finishes; its claim expires and another worker takes the job.
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          throw new Error("This process has crashed.");
        }
        running.delete(job.id);
        if (tracked.failFirst && job.attempts === 1) throw new Error("The first attempt fails.");
        tracked.completed = true;
      }, { concurrency: CONCURRENCY, pollMs: POLL_MS, visibilityTimeoutMs: VISIBILITY_MS, backoffMs: () => 2_000 });
      procs.push(proc);
      log.push(`start worker_${proc.id}`);
      return proc;
    };
    const producer = { dead: false };
    const producerQueue = createJobQueue({ docs: storeFor(producer), now: Date.now, workerId: "producer" });
    const live = () => procs.filter((proc) => !proc.dead);
    const count = 2 + pickInt(random, 2);
    for (let i = 0; i < count; i++) startProc();

    for (let step = 0; step < params.steps; step++) {
      const pick = random();
      const outstanding = [...jobs.values()].filter((job) => !job.completed).length;
      if (pick < 0.5 && outstanding < CONCURRENCY) {
        // At most one worker's slots outstanding, so a free slot always waits for a due job.
        const burst = 1 + pickInt(random, Math.min(3, CONCURRENCY - outstanding));
        for (let i = 0; i < burst; i++) {
          const remote = random() < 0.5;
          // Delayed jobs fall due at the same moment for every worker that saw them coming: they race to claim.
          const delayMs = random() < 0.4 ? pickInt(random, 10_000) : 0;
          const id = `job_${jobCount++}`;
          const by = remote ? undefined : pickOne(random, live());
          jobs.set(id, { dueAt: Date.now() + delayMs, ...(by ? { by } : {}), completed: false, failFirst: random() < 0.15 });
          const enqueued = (by?.queue ?? producerQueue).enqueue("q", { n: jobCount }, { id, delayMs });
          await vi.advanceTimersByTimeAsync(5);
          await enqueued;
          log.push(`enqueue ${id} ${remote ? "remote" : "local"}${delayMs ? ` +${delayMs}ms` : ""}`);
        }
      } else if (pick < 0.62 && live().length > 1) {
        const proc = pickOne(random, live());
        proc.dead = true;
        log.push(`crash worker_${proc.id}`);
      } else if (pick < 0.72 && live().length < count) {
        startProc();
      }
      // Mostly busy, sometimes idle long enough for polling to back off all the way.
      const ms = random() < 0.1 ? pickInt(random, 300_000) : pickInt(random, 8_000);
      await vi.advanceTimersByTimeAsync(ms);
      log.push(`+${ms}ms`);
      for (const [id, job] of jobs) if (job.startedAt === undefined) expectStartedInTime(id, job);
      expect(violations).toEqual([]);
    }
    // Long enough for crashed workers' claims to expire, an idle poll to find them, retries and the handler.
    await vi.advanceTimersByTimeAsync(VISIBILITY_MS + MAX_IDLE_MS + 2_000 + MAX_HANDLER_MS + 1_000);
    expect(violations).toEqual([]);
    for (const [id, job] of jobs) {
      expect(job.completed, `${id} never completed; ${where()}`).toBe(true);
      const stored = producerQueue.get("q", id);
      await vi.advanceTimersByTimeAsync(5);
      expect((await stored)?.status, `${id}; ${where()}`).toBe("done");
    }
    // Crashed workers' handlers end when stopping aborts them.
    const stopped = Promise.all(procs.map((proc) => proc.worker!.stop()));
    await vi.advanceTimersByTimeAsync(MAX_HANDLER_MS);
    await stopped;
  });
  // A deep run gets time in proportion, so only its invariants can fail it.
}, Math.max(20_000, params.runs * params.steps * 20));
