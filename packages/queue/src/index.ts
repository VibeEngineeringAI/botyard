import {
  ConditionFailedError,
  type DocumentStore,
  type Job,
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

export function createJobQueue({ docs, now = Date.now, workerId = newId("worker", now()) }: {
  docs: DocumentStore;
  now?: () => number;
  workerId?: string;
}): JobQueue {
  type Processor = { drain(): Promise<number> };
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
    process<T>(queue: string, handler: (job: Job<T>) => Promise<void>, options: ProcessOptions = {}) {
      const concurrency = positive(options.concurrency ?? 2, "Concurrency");
      const visibility = positive(options.visibilityTimeoutMs ?? 300_000, "Visibility timeout");
      const poll = positive(options.pollMs ?? 1000, "Poll interval");
      const pk = keys.queue(queue);
      let stopped = false;
      const active = new Set<Promise<boolean>>();
      const scans = new Set<Promise<number>>();
      let timer: NodeJS.Timeout;

      async function run(id: string, dueKey: string) {
        const doc = await docs.get<Job<T>>(pk, keys.job(id));
        if (!doc || stopped) return false;
        let job = doc.data;
        if (
          (job.status !== "queued" && job.status !== "running") || job.availableAt > now() ||
          keys.jobDue(job.availableAt, id) !== dueKey
        ) return false;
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

        if (job.status === "running" && job.attempts >= job.maxAttempts) {
          // Its last claim expired without a result. Running it again would exceed maxAttempts,
          // and loop forever if the job itself kills the worker.
          const abandoned = new Error("The worker stopped before the job finished.");
          try {
            await move({ ...job, status: "failed", lastError: abandoned.message }, true);
          } catch (error) {
            if (error instanceof ConditionFailedError) return false;
            throw error;
          }
          await options.onFailed?.(structuredClone(job), abandoned);
          return false;
        }
        try {
          await move({ ...job, status: "running", attempts: job.attempts + 1, availableAt: now() + visibility });
        } catch (error) {
          if (error instanceof ConditionFailedError) return false;
          throw error;
        }
        let extending: Promise<void> | undefined;
        let lost = false;
        const heartbeat = setInterval(() => {
          if (extending || lost || job.availableAt === now() + visibility) return;
          extending = move({ ...job, availableAt: now() + visibility }).catch((error) => {
            lost = true;
            if (!(error instanceof ConditionFailedError)) {
              console.error("Queue lease renewal failed.", { workerId, queue });
            }
          }).finally(() => {
            extending = undefined;
          });
        }, Math.max(1, Math.floor(visibility / 3)));
        let failure: { error: unknown } | undefined;
        try {
          await handler(structuredClone(job));
        } catch (error) {
          failure = { error };
        } finally {
          clearInterval(heartbeat);
          await extending;
        }
        if (lost) return true;
        const exhausted = failure && job.attempts >= job.maxAttempts;
        try {
          if (!failure) await move({ ...job, status: "done" }, true);
          else {
            const lastError = String(failure.error instanceof Error ? failure.error.message : failure.error).slice(
              0,
              2000,
            );
            if (exhausted) await move({ ...job, status: "failed", lastError }, true);
            else {await move({
                ...job,
                status: "queued",
                lastError,
                availableAt: now() + (options.backoffMs ?? defaultBackoff)(job.attempts),
              });}
          }
        } catch (error) {
          if (!(error instanceof ConditionFailedError)) throw error;
          return true;
        }
        if (exhausted) await options.onFailed?.(job, failure!.error);
        return true;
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
              const task = trackedRun(id, item.sk).then((ran) => {
                if (ran) count++;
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
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (!polling) {
            polling = pollOnce().catch(reportPollError).finally(() => {
              polling = undefined;
            });
          }
        }, delay);
        timer.unref();
      }
      function reportPollError() {
        console.error("Queue poll failed.", { workerId, queue });
      }
      async function pollOnce() {
        try {
          const free = concurrency - active.size;
          if (free < 1) return;
          const page = await docs.query<{ id: string }>(pk, {
            prefix: "due#",
            to: keys.jobDue(now() + 1, ""),
            limit: Math.min(1000, free),
          });
          for (const item of page.items) {
            if (stopped || active.size >= concurrency) break;
            void trackedRun(item.data.id, item.sk).then((ran) => {
              if (ran) schedule(0);
            }, reportPollError);
          }
        } finally {
          schedule(poll);
        }
      }
      const registration = {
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
          processors.delete(registration);
          if (!processors.size && workers.get(queue) === processors) workers.delete(queue);
          await Promise.allSettled([polling, ...scans, ...active]);
        },
      };
    },
  };
}
