import {
  ConditionFailedError,
  type DocumentStore,
  type Job,
  type JobContext,
  type JobQueue,
  keys,
  newId,
  type ProcessOptions,
  type TransactOp,
} from "@botyard/core";

const week = 7 * 86_400_000;
const defaultBackoff = (n: number) =>
  Math.min(300_000, Math.round(2000 * 2 ** Math.min(8, n - 1) * (0.75 + Math.random() / 2)));

function positive(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer.`);
  return value;
}

export function createJobQueue({ docs, now = Date.now, workerId = newId("worker", now()), maxIdleMs = 60_000 }: {
  docs: DocumentStore;
  now?: () => number;
  workerId?: string;
  /**
   * Maximum idle poll interval, floored at each worker's configured pollMs. Jobs enqueued, retried or
   * delayed through this queue wake its own workers at once (or when due), so this bounds only how
   * long an idle worker takes to notice a job another process enqueued and could not run itself, or
   * a claim that expired after the worker's last poll: within this long of the job falling due.
   */
  maxIdleMs?: number;
}): JobQueue {
  positive(maxIdleMs, "Max idle interval");
  type Processor = { wake(delay: number): void; drain(): Promise<number> };
  const workers = new Map<string, Set<Processor>>();

  return {
    async enqueue(queue, payload, { id = newId("job", now()), delayMs = 0, maxAttempts = 5 } = {}) {
      const createdAt = now();
      if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw new RangeError("Delay must be a nonnegative integer.");
      positive(maxAttempts, "Max attempts");
      const job: Job = {
        id,
        queue,
        payload,
        createdAt,
        availableAt: createdAt + delayMs,
        attempts: 0,
        maxAttempts,
        status: "queued",
      };
      try {
        await docs.transact(keys.queue(queue), [
          { type: "put", sk: keys.job(id), data: job, condition: "absent" },
          { type: "put", sk: keys.jobDue(job.availableAt, id), data: { id } },
        ]);
        for (const worker of workers.get(queue) ?? []) worker.wake(Math.max(0, job.availableAt - now()));
        return { id, created: true };
      } catch (err) {
        if (err instanceof ConditionFailedError) return { id, created: false };
        throw err;
      }
    },
    async get<T>(queue: string, id: string) {
      return (await docs.get<Job<T>>(keys.queue(queue), keys.job(id)))?.data ?? null;
    },
    async drain(queue) {
      return workers.get(queue)?.values().next().value?.drain() ?? 0;
    },
    process<T>(queue: string, handler: (job: Job<T>, context: JobContext) => Promise<void>, options: ProcessOptions = {}) {
      const concurrency = positive(options.concurrency ?? 2, "Concurrency");
      const visibility = positive(options.visibilityTimeoutMs ?? 300_000, "Visibility timeout");
      const poll = positive(options.pollMs ?? 1000, "Poll interval");
      const pk = keys.queue(queue);
      let stopped = false;
      type RunOutcome = "ran" | "contended" | "skipped";
      const active = new Set<Promise<RunOutcome>>();
      const scans = new Set<Promise<number>>();
      const controllers = new Set<AbortController>();
      let timer: NodeJS.Timeout;
      let scheduledAt = Infinity;
      let interval = poll;
      const maxInterval = Math.max(poll, maxIdleMs);

      async function run(id: string, dueKey: string): Promise<RunOutcome> {
        const doc = await docs.get<Job<T>>(pk, keys.job(id));
        if (!doc || stopped) return "skipped";
        let job = doc.data;
        if (
          (job.status !== "queued" && job.status !== "running") || job.availableAt > now() ||
          keys.jobDue(job.availableAt, id) !== dueKey
        ) return "skipped";
        let version = doc.version;
        const jobKey = doc.sk;
        async function move(next: Job<T>, terminal = false) {
          const oldKey = keys.jobDue(job.availableAt, id);
          const newKey = keys.jobDue(next.availableAt, id);
          const ops: TransactOp[] = [{
            type: "put",
            sk: jobKey,
            data: next,
            condition: { version },
            ...(terminal && { expiresAt: now() + week }),
          }];
          if (terminal || oldKey !== newKey) ops.push({ type: "delete", sk: oldKey, condition: "exists" });
          if (!terminal && oldKey !== newKey) ops.push({ type: "put", sk: newKey, data: { id } });
          await docs.transact(pk, ops);
          version++;
          job = next;
        }

        /**
         * Renews the claim every third of the visibility timeout while work runs, so no
         * other worker takes the job meanwhile. `release` stops renewing and says whether
         * the claim held; once it is lost, another worker owns the job.
         */
        function hold(controller?: AbortController) {
          let extending: Promise<void> | undefined;
          let lost = false;
          const heartbeat = setInterval(() => {
            if (extending || lost || job.availableAt === now() + visibility) return;
            extending = move({ ...job, availableAt: now() + visibility }).catch((error) => {
              lost = true;
              controller?.abort(error instanceof Error ? error : new Error("Queue lease lost."));
              if (!(error instanceof ConditionFailedError)) {
                console.error("Queue lease renewal failed.", { workerId, queue, jobId: id, error });
              }
            }).finally(() => {
              extending = undefined;
            });
          }, Math.max(1, Math.floor(visibility / 3)));
          return {
            async release() {
              clearInterval(heartbeat);
              await extending;
              return !lost;
            },
          };
        }

        /**
         * Ends a job that used all its attempts. It first renews the claim (fencing a
         * worker whose claim expired, and saving the error), then runs the failure
         * handler while holding the claim, then marks the job failed. If the handler
         * throws, the job stays claimed and is offered again when the claim expires, so
         * a handler that records the outcome elsewhere is retried until it succeeds. If
         * the claim is lost meanwhile, the worker that took it over finishes the job.
         */
        async function fail(lastError: string, error: unknown) {
          await move({ ...job, lastError, availableAt: now() + visibility });
          if (options.onFailed) {
            const claim = hold();
            let handled = false;
            try {
              await options.onFailed(structuredClone({ ...job, status: "failed" }), error ?? new Error(lastError));
              handled = true;
            } catch (hookError) {
              console.error("Queue failure handler failed; it will run again.", {
                workerId,
                queue,
                jobId: id,
                error: hookError,
              });
            }
            if (!(await claim.release()) || !handled) return;
          }
          await move({ ...job, status: "failed" }, true);
        }

        if (job.status === "running" && job.attempts >= job.maxAttempts) {
          // Its last claim expired without a result, or its failure handler has not succeeded yet.
          // Running it again would exceed maxAttempts, and loop forever if the job itself kills the worker.
          try {
            await fail(job.lastError ?? "The worker stopped before the job finished.", undefined);
          } catch (error) {
            if (error instanceof ConditionFailedError) return "contended";
            throw error;
          }
          return "skipped";
        }
        try {
          // An earlier attempt's error would be misreported if this attempt's worker dies.
          const { lastError: _, ...fresh } = job;
          await move({ ...fresh, status: "running", attempts: job.attempts + 1, availableAt: now() + visibility });
        } catch (error) {
          if (error instanceof ConditionFailedError) return "contended";
          throw error;
        }
        const controller = new AbortController();
        controllers.add(controller);
        if (stopped) controller.abort(new Error("Worker stopping."));
        const claim = hold(controller);
        let failure: { error: unknown } | undefined;
        try {
          await handler(structuredClone(job), { signal: controller.signal });
        } catch (error) {
          failure = { error };
        } finally {
          controllers.delete(controller);
        }
        if (!(await claim.release())) return "ran";
        try {
          if (!failure) await move({ ...job, status: "done" }, true);
          else {
            const lastError = String(failure.error instanceof Error ? failure.error.message : failure.error).slice(
              0,
              2000,
            );
            if (job.attempts >= job.maxAttempts) await fail(lastError, failure.error);
            else {
              await move({
                ...job,
                status: "queued",
                lastError,
                availableAt: now() + (options.backoffMs ?? defaultBackoff)(job.attempts),
              });
              for (const worker of workers.get(queue) ?? []) worker.wake(Math.max(0, job.availableAt - now()));
            }
          }
        } catch (error) {
          if (!(error instanceof ConditionFailedError)) throw error;
          return "ran";
        }
        return "ran";
      }

      function trackedRun(id: string, sk: string) {
        const task = run(id, sk);
        active.add(task);
        void task.then(() => active.delete(task), () => active.delete(task));
        return task;
      }

      // Use one horizon and skip retries that move forward within that horizon.
      async function scan() {
        const to = keys.jobDue(now() + 1, "");
        const seen = new Set<string>();
        let cursor: string | undefined;
        let count = 0;
        do {
          const page = await docs.query<{ id: string }>(pk, { prefix: "due#", to, cursor, limit: 100 });
          const tasks: Promise<void>[] = [];
          try {
            for (const item of page.items) {
              while (active.size >= concurrency) await Promise.race(active);
              if (stopped) break;
              const { id } = item.data;
              if (seen.has(id)) continue;
              seen.add(id);
              const task = trackedRun(id, item.sk).then((outcome) => {
                if (outcome === "ran") count++;
              });
              // Keep the rejection observable until all this page's work settles.
              void task.catch(() => {});
              tasks.push(task);
            }
          } finally {
            await Promise.all(tasks);
          }
          cursor = page.cursor;
        } while (cursor && !stopped);
        return count;
      }

      let polling: Promise<void> | undefined;
      function schedule(delay: number) {
        if (stopped) return;
        const at = Date.now() + delay;
        if (scheduledAt <= at) return;
        scheduledAt = at;
        if (polling) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          scheduledAt = Infinity;
          polling = pollOnce().catch(reportPollError).finally(() => {
            polling = undefined;
            const next = scheduledAt;
            scheduledAt = Infinity;
            schedule(Math.min(interval, Math.max(0, next - Date.now())));
          });
        }, delay);
        timer.unref();
      }
      function reportPollError(error: unknown) {
        console.error("Queue poll failed.", { workerId, queue, error });
      }
      async function pollOnce() {
        const free = concurrency - active.size;
        if (free < 1) return;
        const idleInterval = Math.min(maxInterval, interval * 2);
        // Include deadlines before the next idle poll so an intervening wake
        // cannot discard the timer for another delayed job. Over-fetch due items
        // so replicas can jitter candidate order and avoid head-of-line stalls.
        const limit = Math.min(1000, Math.max(free, Math.min(100, free * 4)));
        const page = await docs.query<{ id: string }>(pk, {
          prefix: "due#",
          to: keys.jobDue(now() + idleInterval + 1, ""),
          limit,
        });
        const due: typeof page.items = [];
        for (const item of page.items) {
          const dueIn = Number(item.sk.split("#")[1]) - now();
          if (dueIn > 0) {
            schedule(dueIn);
            break;
          }
          due.push(item);
        }
        for (let i = due.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          const tmp = due[i]!;
          due[i] = due[j]!;
          due[j] = tmp;
        }
        const started = stopped ? 0 : Math.max(0, Math.min(due.length, concurrency - active.size));
        // Poll again as soon as a slot frees only if this poll may have left due jobs behind: some it
        // had no slot for, or a full page of due jobs (a page that reached a future one holds every due
        // one). Otherwise the next poll comes after `poll`, and a job enqueued here wakes the worker.
        const pageFull = page.items.length >= limit || Boolean(page.cursor);
        const more = started < due.length || (pageFull && due.length === page.items.length);
        for (const item of due.slice(0, started)) {
          void trackedRun(item.data.id, item.sk).then((outcome) => {
            if (more && (outcome === "ran" || outcome === "contended")) schedule(0);
          }, reportPollError);
        }
        interval = started ? poll : idleInterval;
      }
      const registration = {
        wake: schedule,
        drain() {
          const task = scan();
          scans.add(task);
          void task.then(() => scans.delete(task), () => scans.delete(task));
          return task;
        },
      };
      const processors = workers.get(queue) ?? new Set<Processor>();
      processors.add(registration);
      workers.set(queue, processors);
      schedule(poll);
      return {
        async stop() {
          stopped = true;
          clearTimeout(timer);
          for (const controller of controllers) controller.abort(new Error("Worker stopping."));
          processors.delete(registration);
          if (!processors.size && workers.get(queue) === processors) workers.delete(queue);
          await Promise.allSettled([polling, ...scans, ...active]);
        },
      };
    },
  };
}
