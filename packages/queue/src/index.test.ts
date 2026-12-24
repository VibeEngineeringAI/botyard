import { keys, MemoryDocumentStore } from "@botyard/core";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createJobQueue } from "./index.ts";

function fixture() {
  let time = 100_000;
  const now = () => time;
  const docs = new MemoryDocumentStore({ now });
  const instance = () => createJobQueue({ docs, now });
  return {
    queue: instance(),
    instance,
    docs,
    advance: (ms: number) => {
      time += ms;
    },
  };
}
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
afterEach(() => vi.useRealTimers());

it("orders by due time and skips future jobs", async () => {
  const { queue, advance } = fixture();
  const order: string[] = [];
  const worker = queue.process("q", async (j) => {
    order.push(j.id);
  }, { concurrency: 1 });
  for (const [id, delayMs] of [["a", 20], ["z", 10], ["m", 0]] as const) await queue.enqueue("q", {}, { id, delayMs });
  expect(await queue.drain("q")).toBe(1);
  advance(20);
  expect(await queue.drain("q")).toBe(2);
  expect(order).toEqual(["m", "z", "a"]);
  await worker.stop();
});

it("deduplicates concurrent enqueues and retains terminal jobs for seven days", async () => {
  const { queue, advance } = fixture();
  const put = () => queue.enqueue("q", 1, { id: "same" });
  expect((await Promise.all(Array.from({ length: 50 }, put))).filter((r) => r.created)).toHaveLength(1);
  const worker = queue.process("q", async () => {});
  await queue.drain("q");
  expect(await put()).toMatchObject({ created: false });
  advance(7 * 86_400_000);
  expect(await put()).toMatchObject({ created: true });
  await worker.stop();
});

it("reschedules on rejection and notifies on terminal failure", async () => {
  const { queue, advance } = fixture();
  const onFailed = vi.fn();
  const worker = queue.process("q", async () => {
    throw Error("x".repeat(3000));
  }, { backoffMs: (n) => n * 10, onFailed });
  const { id } = await queue.enqueue("q", {}, { maxAttempts: 3 });
  for (const n of [1, 2]) {
    expect(await queue.drain("q")).toBe(1);
    expect(await queue.drain("q")).toBe(0);
    advance(n * 10);
  }
  await queue.drain("q");
  expect(await queue.get("q", id)).toMatchObject({ attempts: 3, status: "failed", lastError: "x".repeat(2000) });
  expect(onFailed).toHaveBeenCalledTimes(1);
  expect(await queue.drain("q")).toBe(0);
  await worker.stop();
});

it("drains zero-backoff jobs once per call across pages", async () => {
  const { queue } = fixture();
  const worker = queue.process("q", async () => {
    throw Error("retry");
  }, { backoffMs: () => 0 });
  await Promise.all(Array.from({ length: 103 }, () => queue.enqueue("q", {})));
  expect(await queue.drain("q")).toBe(103);
  expect(await queue.drain("q")).toBe(103);
  await worker.stop();
});

it("reclaims a paused worker's expired job and fences its stale completion", async () => {
  const { queue, instance, advance, docs } = fixture();
  const other = instance();
  const started = gate(), release = gate();
  const a = queue.process("q", async () => {
    started.resolve();
    await release.promise;
  }, { visibilityTimeoutMs: 1000 });
  const b = other.process("q", async () => {
    throw Error("retry");
  }, { backoffMs: () => 100 });
  const { id } = await queue.enqueue("q", {});
  const first = queue.drain("q");
  await started.promise;
  advance(1001);
  expect(await other.drain("q")).toBe(1);
  release.resolve();
  await first;
  expect(await queue.get("q", id)).toMatchObject({ status: "queued", attempts: 2 });
  expect((await docs.query(keys.queue("q"), { prefix: "due#" })).items).toHaveLength(1);
  await Promise.all([a.stop(), b.stop()]);
});

it("extends a long-running claim while stopping and awaits its handler", async () => {
  vi.useFakeTimers();
  const { queue, instance, advance } = fixture();
  const other = instance();
  const started = gate(), release = gate();
  const a = queue.process("q", async () => {
    started.resolve();
    await release.promise;
  }, { visibilityTimeoutMs: 90 });
  const b = other.process("q", async () => {
    throw Error("unexpected");
  });
  const { id } = await queue.enqueue("q", {});
  const drain = queue.drain("q");
  await started.promise;
  let stopped = false;
  const stopping = a.stop().then(() => {
    stopped = true;
  });
  for (let i = 0; i < 8; i++) {
    advance(30);
    await vi.advanceTimersByTimeAsync(30);
    expect(await other.drain("q")).toBe(0);
  }
  expect(stopped).toBe(false);
  release.resolve();
  await Promise.all([stopping, drain, b.stop()]);
  expect(await queue.get("q", id)).toMatchObject({ attempts: 1, status: "done" });
});

it("four independent pollers finish 500 jobs once within their concurrency limits", async () => {
  const { queue, instance } = fixture();
  const counts = new Map<string, number>();
  const peaks = [0, 0, 0, 0];
  const workers = peaks.map((_, i) => {
    let active = 0;
    return instance().process("q", async (j) => {
      counts.set(j.id, (counts.get(j.id) ?? 0) + 1);
      peaks[i] = Math.max(peaks[i]!, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
    }, { concurrency: 4, pollMs: 2 });
  });
  const jobs = await Promise.all(Array.from({ length: 500 }, () => queue.enqueue("q", {})));
  try {
    await vi.waitFor(() => expect(counts.size).toBe(500), { timeout: 4000 });
  } finally {
    await Promise.all(workers.map((w) => w.stop()));
  }
  expect([...counts.values()].every((n) => n === 1)).toBe(true);
  expect(peaks.every((n) => n <= 4)).toBe(true);
  const finished = await Promise.all(jobs.map((j) => queue.get("q", j.id)));
  expect(finished.every((j) => j?.status === "done" && j.attempts === 1)).toBe(true);
});

it("abandons an uncertain heartbeat and leaves the reclaimed job to its new owner", async () => {
  vi.useFakeTimers();
  const { queue, instance, docs, advance } = fixture();
  const started = gate(), release = gate();
  const worker = queue.process("q", async () => {
    started.resolve();
    await release.promise;
  }, { visibilityTimeoutMs: 90 });
  const { id } = await queue.enqueue("q", {});
  const first = queue.drain("q");
  await started.promise;
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(docs, "transact").mockRejectedValueOnce(new Error("Disconnected"));
  advance(30);
  await vi.advanceTimersByTimeAsync(30);
  expect(report).toHaveBeenCalledTimes(1);
  const other = instance();
  const live = other.process("q", async () => {});
  advance(61);
  expect(await other.drain("q")).toBe(1);
  release.resolve();
  await first;
  expect(await queue.get("q", id)).toMatchObject({ status: "done", attempts: 2 });
  await Promise.all([worker.stop(), live.stop()]);
  vi.restoreAllMocks();
});

it("backs off from the configured interval while idle and supports independent local processors", async () => {
  vi.useFakeTimers();
  const { queue, docs } = fixture();
  const polls = vi.spyOn(docs, "query");
  const a = queue.process("q", async () => {}, { pollMs: 100 });
  await vi.advanceTimersByTimeAsync(350);
  expect(polls).toHaveBeenCalledTimes(2);
  const work = vi.fn(async () => {});
  const b = queue.process("q", work);
  await a.stop();
  await queue.enqueue("q", {});
  expect(await queue.drain("q")).toBe(1);
  expect(work).toHaveBeenCalledTimes(1);
  await b.stop();
});

it("fails a job whose last attempt was abandoned instead of running it again", async () => {
  const { queue, instance, advance } = fixture();
  const other = instance();
  const started = gate(), release = gate();
  // Stands in for a worker that dies (for example, the job crashes the process) on its last attempt.
  const a = queue.process("q", async () => {
    started.resolve();
    await release.promise;
  }, { visibilityTimeoutMs: 60_000 });
  const handler = vi.fn(async () => {});
  const onFailed = vi.fn();
  const b = other.process("q", handler, { onFailed });
  const { id } = await queue.enqueue("q", {}, { maxAttempts: 1 });
  const first = queue.drain("q");
  await started.promise;
  advance(60_001);
  await other.drain("q");
  expect(handler).not.toHaveBeenCalled();
  expect(await queue.get("q", id)).toMatchObject({ status: "failed", attempts: 1 });
  expect(onFailed).toHaveBeenCalledTimes(1);
  release.resolve();
  await first;
  expect(await queue.get("q", id)).toMatchObject({ status: "failed" });
  await Promise.all([a.stop(), b.stop()]);
});

it("caps remote discovery and wakes for local jobs, delayed jobs and retries", async () => {
  vi.useFakeTimers();
  const docs = new MemoryDocumentStore();
  const queue = createJobQueue({ docs, maxIdleMs: 400 });
  const remote = createJobQueue({ docs });
  const work = vi.fn(async (job: { id: string; attempts: number }) => {
    if (job.id === "retry" && job.attempts === 1) throw Error("retry");
  });
  const worker = queue.process("jobs", work, { pollMs: 10, backoffMs: () => 75 });
  try {
    await vi.advanceTimersByTimeAsync(1030);
    await remote.enqueue("jobs", {}, { id: "remote" });
    await vi.advanceTimersByTimeAsync(400);
    expect(work).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    await queue.enqueue("jobs", {}, { id: "later", delayMs: 103 });
    await queue.enqueue("jobs", {}, { id: "retry" });
    await vi.advanceTimersByTimeAsync(1);
    expect(work.mock.calls.map(([job]) => job.id)).toEqual(["remote", "retry"]);
    await vi.advanceTimersByTimeAsync(74);
    expect(work).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(28);
    expect(work.mock.calls.at(-1)?.[0].id).toBe("later");
  } finally { await worker.stop(); }
});

it("aborts the job signal on lease loss and on worker stop, and guards onFailed errors", async () => {
  vi.useFakeTimers();
  const { queue, docs, advance } = fixture();
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  const started = gate();
  const release = gate();
  let observedSignal: AbortSignal | undefined;
  const worker = queue.process("q", async (_job, { signal }) => {
    observedSignal = signal;
    started.resolve();
    await release.promise;
  }, { visibilityTimeoutMs: 90 });
  await queue.enqueue("q", {});
  const first = queue.drain("q");
  await started.promise;
  expect(observedSignal?.aborted).toBe(false);
  vi.spyOn(docs, "transact").mockRejectedValueOnce(new Error("Network down"));
  advance(30);
  await vi.advanceTimersByTimeAsync(30);
  expect(observedSignal?.aborted).toBe(true);
  expect(report).toHaveBeenCalledWith("Queue lease renewal failed.", expect.objectContaining({ error: expect.any(Error) }));
  release.resolve();
  await first;
  await worker.stop();

  // Stopping a worker aborts active job signals immediately.
  const started2 = gate();
  let stopSignal: AbortSignal | undefined;
  const worker2 = queue.process("q2", async (_job, { signal }) => {
    stopSignal = signal;
    started2.resolve();
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  }, { visibilityTimeoutMs: 60_000 });
  await queue.enqueue("q2", {});
  const second = queue.drain("q2");
  await started2.promise;
  expect(stopSignal?.aborted).toBe(false);
  await worker2.stop();
  expect(stopSignal?.aborted).toBe(true);
  await second;

  // Throwing from onFailed is logged without rejecting drain.
  const worker3 = queue.process("q3", async () => {
    throw new Error("boom");
  }, {
    onFailed() {
      throw new Error("hook exploded");
    },
  });
  await queue.enqueue("q3", {}, { maxAttempts: 1 });
  expect(await queue.drain("q3")).toBe(1);
  expect(report).toHaveBeenCalledWith(
    "Queue failure handler failed; it will run again.",
    expect.objectContaining({ error: expect.any(Error) }),
  );
  await worker3.stop();
  vi.restoreAllMocks();
});

it("retries a throwing failure handler after its claim expires before marking the job failed", async () => {
  const { queue, advance } = fixture();
  let handlerFailures = 2;
  const onFailed = vi.fn(async () => {
    if (handlerFailures-- > 0) throw Error("store down");
  });
  const worker = queue.process("q", async () => {
    throw Error("boom");
  }, { visibilityTimeoutMs: 1000, onFailed });
  const { id } = await queue.enqueue("q", {}, { maxAttempts: 1 });
  await queue.drain("q");
  // Still claimed: the outcome has not been handled yet.
  expect(await queue.get("q", id)).toMatchObject({ status: "running", attempts: 1, lastError: "boom" });
  advance(999);
  expect(await queue.drain("q")).toBe(0);
  expect(onFailed).toHaveBeenCalledTimes(1);
  advance(1);
  await queue.drain("q");
  expect(await queue.get("q", id)).toMatchObject({ status: "running" });
  advance(1000);
  await queue.drain("q");
  expect(await queue.get("q", id)).toMatchObject({ status: "failed", attempts: 1, lastError: "boom" });
  expect(onFailed).toHaveBeenCalledTimes(3);
  for (const call of onFailed.mock.calls as unknown as [{ lastError: string; status: string }][]) {
    expect(call[0]).toMatchObject({ status: "failed", lastError: "boom" });
  }
  advance(1_000_000);
  expect(await queue.drain("q")).toBe(0);
  expect(onFailed).toHaveBeenCalledTimes(3);
  await worker.stop();
});

it("does not run the failure handler from a worker whose last claim was taken over", async () => {
  const { queue, instance, advance } = fixture();
  const onFailedA = vi.fn(), onFailedB = vi.fn();
  const started = gate(), release = gate();
  const a = queue.process("q", async () => {
    started.resolve();
    await release.promise;
    throw Error("late");
  }, { visibilityTimeoutMs: 1000, onFailed: onFailedA });
  const { id } = await queue.enqueue("q", {}, { maxAttempts: 1 });
  const first = queue.drain("q");
  await started.promise;
  advance(1001);
  const other = instance();
  const b = other.process("q", async () => {}, { onFailed: onFailedB });
  await other.drain("q");
  release.resolve();
  await first;
  expect(onFailedB).toHaveBeenCalledTimes(1);
  expect(onFailedA).not.toHaveBeenCalled();
  expect(await queue.get("q", id)).toMatchObject({ status: "failed", lastError: "The worker stopped before the job finished." });
  await Promise.all([a.stop(), b.stop()]);
});

it("reports an abandoned last attempt as stopped, not with an earlier attempt's error", async () => {
  const { queue, instance, advance } = fixture();
  const onFailed = vi.fn();
  const started = gate(), release = gate();
  let calls = 0;
  const a = queue.process("q", async () => {
    if (++calls === 1) throw Error("first attempt");
    started.resolve();
    await release.promise; // this worker stalls past its lease
  }, { backoffMs: () => 10, visibilityTimeoutMs: 1000 });
  const { id } = await queue.enqueue("q", {}, { maxAttempts: 2 });
  await queue.drain("q");
  advance(10);
  void queue.drain("q");
  await started.promise;
  advance(1001);
  const other = instance();
  const b = other.process("q", async () => {}, { onFailed });
  await other.drain("q");
  expect(onFailed).toHaveBeenCalledTimes(1);
  expect(await queue.get("q", id)).toMatchObject({ status: "failed", lastError: "The worker stopped before the job finished." });
  release.resolve();
  await Promise.all([a.stop(), b.stop()]);
  expect(await queue.get("q", id)).toMatchObject({ status: "failed" });
});

it("keeps the claim while a slow failure handler runs, so another worker does not run it too", async () => {
  const { queue, instance, advance } = fixture();
  const entered = gate(), release = gate();
  const onFailedA = vi.fn(async () => {
    entered.resolve();
    await release.promise;
  });
  const onFailedB = vi.fn();
  const a = queue.process("q", async () => {
    throw Error("boom");
  }, { visibilityTimeoutMs: 30, onFailed: onFailedA });
  const { id } = await queue.enqueue("q", {}, { maxAttempts: 1 });
  const first = queue.drain("q");
  await entered.promise;
  // Time passes beyond the claim the handler started with, in steps shorter than the claim, as a real
  // clock does. Renewals (every 10 ms here) keep the claim.
  for (let i = 0; i < 4; i++) {
    advance(20);
    await sleep(40);
  }
  const other = instance();
  const b = other.process("q", async () => {}, { visibilityTimeoutMs: 30, onFailed: onFailedB });
  expect(await other.drain("q")).toBe(0);
  release.resolve();
  await first;
  expect(onFailedA).toHaveBeenCalledTimes(1);
  expect(onFailedB).not.toHaveBeenCalled();
  expect(await queue.get("q", id)).toMatchObject({ status: "failed", lastError: "boom" });
  await Promise.all([a.stop(), b.stop()]);
});

it("stops renewing the claim when the failure handler returns, and leaves no timer once the worker stops", async () => {
  vi.useFakeTimers();
  const { queue, docs, advance } = fixture();
  const entered = gate(), release = gate();
  const worker = queue.process("q", async () => {
    throw Error("boom");
  }, {
    visibilityTimeoutMs: 30,
    onFailed: async () => {
      entered.resolve();
      await release.promise;
    },
  });
  const { id } = await queue.enqueue("q", {}, { maxAttempts: 1 });
  const draining = queue.drain("q");
  await entered.promise;
  const writes = vi.spyOn(docs, "transact");
  advance(20);
  await vi.advanceTimersByTimeAsync(10);
  expect(writes).toHaveBeenCalledTimes(1); // renewed while the handler runs
  release.resolve();
  await draining;
  expect(await queue.get("q", id)).toMatchObject({ status: "failed" });
  writes.mockClear();
  for (let i = 0; i < 5; i++) {
    advance(20);
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(writes).not.toHaveBeenCalled();
  await worker.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("leaves no renewal timer when the worker stops while a failure handler is still running", async () => {
  vi.useFakeTimers();
  const { queue, advance } = fixture();
  const entered = gate(), release = gate();
  const worker = queue.process("q", async () => {
    throw Error("boom");
  }, {
    visibilityTimeoutMs: 30,
    onFailed: async () => {
      entered.resolve();
      await release.promise;
    },
  });
  await queue.enqueue("q", {}, { maxAttempts: 1 });
  const draining = queue.drain("q");
  await entered.promise;
  // Shutdown waits for the running handler, then nothing is left scheduled.
  const stopping = worker.stop();
  advance(20);
  await vi.advanceTimersByTimeAsync(10);
  release.resolve();
  await Promise.all([draining, stopping]);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not poll again right after a job when its poll found every due job", async () => {
  vi.useFakeTimers();
  const docs = new MemoryDocumentStore();
  const queue = createJobQueue({ docs });
  const remote = createJobQueue({ docs });
  const polls = vi.spyOn(docs, "query");
  const work = vi.fn(async () => {});
  const worker = queue.process("q", work, { pollMs: 1000 });
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(polls).toHaveBeenCalledTimes(1);
    // Enqueued by another process, so nothing wakes this worker: its next poll finds the job.
    await remote.enqueue("q", {});
    await vi.advanceTimersByTimeAsync(2000);
    expect(work).toHaveBeenCalledTimes(1);
    const after = polls.mock.calls.length;
    // The job ran; the next poll waits for the poll interval instead of coming at once.
    await vi.advanceTimersByTimeAsync(999);
    expect(polls.mock.calls.length).toBe(after);
  } finally { await worker.stop(); }
});

it("keeps polling at once while a backlog of due jobs exceeds the free slots", async () => {
  vi.useFakeTimers();
  const docs = new MemoryDocumentStore();
  const queue = createJobQueue({ docs });
  const remote = createJobQueue({ docs });
  for (let i = 0; i < 30; i++) await remote.enqueue("q", {});
  const done: number[] = [];
  const worker = queue.process("q", async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    done.push(Date.now());
  }, { pollMs: 1000, concurrency: 2 });
  try {
    await vi.advanceTimersByTimeAsync(1000 + 15 * 10 + 50);
    // Two at a time, 10 ms each: no poll interval between batches.
    expect(done).toHaveLength(30);
  } finally { await worker.stop(); }
});

it("backs off to a minute when idle by default", async () => {
  vi.useFakeTimers();
  const docs = new MemoryDocumentStore();
  const queue = createJobQueue({ docs });
  const polls = vi.spyOn(docs, "query");
  const worker = queue.process("q", async () => {}, { pollMs: 1000 });
  try {
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const before = polls.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(polls.mock.calls.length - before).toBe(10);
  } finally { await worker.stop(); }
});
