import { performance } from "node:perf_hooks";
import { createJobQueue } from "@botyard/queue";
import type { Job, JobContext, JobQueue, ProcessOptions } from "@botyard/core";
import type { ServerModule } from "../../context.ts";

export default {
  name: "queue",
  setup(_app, ctx) {
    const inner = createJobQueue({ docs: ctx.docs, now: ctx.now, workerId: ctx.config.hostId });
    const instrumented: JobQueue = {
      enqueue: inner.enqueue,
      get: inner.get,
      drain: inner.drain,
      process<T>(queue: string, handler: (job: Job<T>, context: JobContext) => Promise<void>, options?: ProcessOptions) {
        return inner.process<T>(
          queue,
          async (job, jobCtx) => {
            const started = performance.now();
            let outcome = "ok";
            try {
              await ctx.telemetry.withSpan("queue.job", { queue, attempt: job.attempts }, () => handler(job, jobCtx));
            } catch (error) {
              outcome = "error";
              throw error;
            } finally {
              ctx.telemetry.metrics.queueJobs.inc({ queue, outcome });
              ctx.telemetry.metrics.queueJobDuration.observe({ queue }, (performance.now() - started) / 1000);
            }
          },
          options,
        );
      },
    };
    ctx.services.queue = instrumented;
  },
} satisfies ServerModule;
