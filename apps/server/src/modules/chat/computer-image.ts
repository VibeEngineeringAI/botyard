import { fork } from "node:child_process";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { keys, newId } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { guestFileLimit } from "../coordinator/provider.ts";
import type { PngReply } from "./png-worker.ts";
import type { LeaseManager } from "./tools.ts";

export interface ImageQueueOptions {
  maxActive?: number;
  maxQueued?: number;
  queueTimeoutMs?: number;
}

interface QueueWaiter {
  signal: AbortSignal | undefined;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

const DEFAULT_MAX_ACTIVE = 2;
const DEFAULT_MAX_QUEUED = 8;
const DEFAULT_QUEUE_TIMEOUT_MS = 15_000;
const DEFAULT_WORKER_TIMEOUT_MS = 10_000;

function abortError(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

export class ImageQueue {
  private readonly maxActive: number;
  private readonly maxQueued: number;
  private readonly queueTimeoutMs: number;
  private active = 0;
  private readonly queue: QueueWaiter[] = [];

  constructor(options: ImageQueueOptions = {}) {
    this.maxActive = options.maxActive ?? DEFAULT_MAX_ACTIVE;
    this.maxQueued = options.maxQueued ?? DEFAULT_MAX_QUEUED;
    this.queueTimeoutMs = options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
  }

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (this.active < this.maxActive) {
      this.active++;
      return Promise.resolve(this.makeRelease());
    }
    if (this.queue.length >= this.maxQueued) {
      return Promise.reject(new Error("The image processor is busy. Try again shortly."));
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueueWaiter = { signal, resolve, reject, cleanup: () => {} };
      const remove = () => {
        const index = this.queue.indexOf(waiter);
        if (index !== -1) this.queue.splice(index, 1);
      };
      const onAbort = () => {
        remove();
        waiter.cleanup();
        reject(abortError(signal));
      };
      const timer = setTimeout(() => {
        remove();
        waiter.cleanup();
        reject(new Error("The image processor is busy. Try again shortly."));
      }, this.queueTimeoutMs);
      timer.unref?.();
      waiter.cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        next.cleanup();
        if (next.signal?.aborted) {
          next.reject(abortError(next.signal));
          continue;
        }
        next.resolve(this.makeRelease());
        return;
      }
      this.active--;
    };
  }
}

const defaultImageQueue = new ImageQueue();

export function pngWorkerUrl(moduleUrl = import.meta.url): URL {
  const base = new URL(moduleUrl);
  const file = base.pathname.endsWith(".js")
    ? "./png-worker.js"
    : base.pathname.endsWith(".mjs")
      ? "./png-worker.mjs"
      : "./png-worker.ts";
  return new URL(file, base);
}

export interface NormalizePngOptions {
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  workerUrl?: URL;
}

export function normalizePng(
  bytes: Uint8Array,
  options: NormalizePngOptions = {},
): Promise<Exclude<PngReply, { error: string }>> {
  const { signal, timeoutMs = DEFAULT_WORKER_TIMEOUT_MS, workerUrl = pngWorkerUrl() } = options;
  if (signal?.aborted) return Promise.reject(abortError(signal));
  if (!bytes.length || bytes.length > guestFileLimit) return Promise.reject(new Error("Choose a PNG file up to 5 MiB."));
  const child = fork(workerUrl, {
    execArgv: ["--max-old-space-size=96"], env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced",
  });
  return new Promise((resolve, reject) => {
    let reply: PngReply | undefined;
    let timedOut = false;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      child.kill("SIGKILL");
      finish(() => reject(abortError(signal)));
    };
    // Terminating the process also stops native libvips work outside the JavaScript heap.
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("message", (value: PngReply) => { reply = value; });
    child.once("error", () => finish(() => reject(new Error("Could not start the PNG decoder."))));
    child.once("close", (code) => {
      finish(() => {
        if (timedOut) reject(new Error("The PNG took too long to process. Reduce its dimensions and try again."));
        else if (code !== 0 || !reply) reject(new Error("The PNG decoder stopped before it finished."));
        else if ("error" in reply) reject(new Error(reply.error));
        else resolve(reply);
      });
    });
    child.send(bytes, error => { if (error && !settled) child.kill("SIGKILL"); });
  });
}

export function computerImageTool(
  ctx: AppContext,
  lease: LeaseManager,
  conversationId: string,
  queue: ImageQueue = defaultImageQueue,
): ToolSet {
  return {
    computer_show_image: tool({
      description: "Show a static PNG screenshot or plot from your computer to everyone in this conversation. The computer is shared across your chats. Choose a file intended for this audience.",
      inputSchema: z.object({ path: z.string().min(1).max(4096), alt: z.string().trim().min(1).max(500) }),
      execute: async ({ path, alt }, { abortSignal }) => {
        abortSignal?.throwIfAborted();
        // Read under the turn's lease, so a computer update in the same turn waits for it. The
        // processor slot is taken only after, so a boot, an update, or object upload never holds one.
        const file = await lease.withComputer(
          (computer) => computer.readFile(path, abortSignal ? { signal: abortSignal } : {}),
          { retryOnLost: true, ...(abortSignal ? { signal: abortSignal } : {}) },
        );
        abortSignal?.throwIfAborted();
        const release = await queue.acquire(abortSignal);
        let normalized: Awaited<ReturnType<typeof normalizePng>>;
        try {
          normalized = await normalizePng(file, { signal: abortSignal });
        } finally {
          release();
        }
        const { png, width, height } = normalized;
        abortSignal?.throwIfAborted();
        const imageId = newId("img", ctx.now());
        const key = keys.messageParts(conversationId, imageId);
        try {
          await ctx.objects.put(key, png, {
            contentType: "image/png",
            ifAbsent: true,
            ...(abortSignal ? { signal: abortSignal } : {}),
          });
        } catch (cause) {
          if (abortSignal?.aborted) throw abortError(abortSignal);
          throw new Error("Could not save the image to this conversation.", { cause });
        }
        if (abortSignal?.aborted) {
          await ctx.objects.delete(key);
          abortSignal.throwIfAborted();
        }
        return { imageId, alt, width, height, bytes: png.byteLength };
      },
    }),
  };
}
