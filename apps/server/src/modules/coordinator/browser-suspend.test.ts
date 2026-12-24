// Unit tests for BrowserDriver suspend fence/disposal safety and >2 GiB chunked memory-save I/O.
import { mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeSnapshot, type KernelSnapshot } from "unkernel/node";
import { BrowserDriver } from "./browser.ts";
import { MAX_MEMORY_SAVE_BYTES, readMemorySaveFile, saveSnapshotToFile } from "./memory-save.ts";
import type { CdpPipe } from "./provider.ts";

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeFakePipe(options: {
  hangDispose?: boolean;
  failDispose?: boolean;
} = {}) {
  let dataHandler: ((chunk: Uint8Array) => void) | undefined;
  let closeHandler: ((reason: string) => void) | undefined;
  let closed = false;
  let closeCalls = 0;
  const sent: Array<{ id: number; method: string; params?: Record<string, unknown> }> = [];

  const emit = (msg: unknown) => {
    if (closed || !dataHandler) return;
    dataHandler(new TextEncoder().encode(JSON.stringify(msg) + "\0"));
  };

  const pipe: CdpPipe = {
    get closed() { return closed; },
    async write(data: Uint8Array) {
      const frames = new TextDecoder().decode(data).split("\0").filter(Boolean);
      for (const frame of frames) {
        const req = JSON.parse(frame) as { id: number; method: string; params?: Record<string, unknown> };
        sent.push(req);
        if (req.method === "Browser.getVersion") {
          emit({ id: req.id, result: { product: "Chrome/130.0", protocolVersion: "1.3" } });
        } else if (req.method === "Target.createBrowserContext") {
          emit({ id: req.id, result: { browserContextId: "ctx-1" } });
        } else if (req.method === "Target.createTarget") {
          emit({ id: req.id, result: { targetId: "tgt-1" } });
        } else if (req.method === "Target.attachToTarget") {
          emit({ id: req.id, result: { sessionId: "sess-1" } });
        } else if (req.method === "Page.getFrameTree") {
          emit({ id: req.id, result: { frameTree: { frame: { id: "frame-1", url: "https://example.com" } } } });
        } else if (req.method === "Page.createIsolatedWorld") {
          emit({ id: req.id, result: { executionContextId: 1 } });
        } else if (req.method === "Accessibility.getFullAXTree") {
          emit({ id: req.id, result: { nodes: [] } });
        } else if (req.method === "Runtime.evaluate") {
          emit({ id: req.id, result: { result: { value: { url: "https://example.com", title: "Example", text: "hi", boxes: [] } } } });
        } else if (req.method === "Target.closeTarget" || req.method === "Target.disposeBrowserContext") {
          if (options.hangDispose) {
            // Never reply: simulates a hung Chromium that hits DISPOSE_TIMEOUT_MS.
            continue;
          }
          if (options.failDispose) {
            emit({ id: req.id, error: { code: -32000, message: "dispose failed" } });
            continue;
          }
          emit({ id: req.id, result: {} });
        } else {
          emit({ id: req.id, result: {} });
        }
      }
    },
    onData(cb) {
      dataHandler = cb;
      return () => { if (dataHandler === cb) dataHandler = undefined; };
    },
    onClose(cb) {
      closeHandler = cb;
      return () => { if (closeHandler === cb) closeHandler = undefined; };
    },
    async close() {
      closeCalls++;
      if (!closed) {
        closed = true;
        closeHandler?.("closed");
      }
    },
  };
  return { pipe, sent, getCloseCalls: () => closeCalls };
}

describe("BrowserDriver suspend fence hardening", () => {
  it("awaits in-flight prewarm/openPipe (including its abort cleanup) before fenceLifecycle('suspend') resolves", async () => {
    const timeline: string[] = [];
    let releaseOpen!: () => void;
    const openBlocked = new Promise<void>((resolve) => { releaseOpen = resolve; });
    const ac = new AbortController();

    const driver = new BrowserDriver({
      computerId: "cmp-prewarm-race",
      memoryMiB: 1024,
      openPipe: async (_dir, signal) => {
        timeline.push("openPipe:start");
        await openBlocked;
        if (signal?.aborted) {
          // Simulate unkernel.ts catch-block cdp.close cleanup after an aborted cdp.open.
          await new Promise((resolve) => setTimeout(resolve, 25));
          timeline.push("openPipe:abort-cleanup-done");
          throw new Error("The operation was aborted.");
        }
        return makeFakePipe().pipe;
      },
    });

    const prewarmPromise = driver.prewarm({ profile: "conversation", signal: ac.signal }).catch(() => {});
    // Let openPipe enter.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(timeline).toEqual(["openPipe:start"]);

    // Eviction starts suspending while prewarm is still inside openPipe.
    let suspendResolved = false;
    const suspendPromise = driver.fenceLifecycle("suspend").then(() => {
      suspendResolved = true;
      timeline.push("suspend:resolved");
    });

    // Give microtasks a turn: suspend MUST still be waiting for prewarm/openPipe!
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(suspendResolved).toBe(false);

    // Abort prewarm and unblock openPipe so its cdp.close cleanup runs.
    ac.abort();
    releaseOpen();

    await Promise.all([prewarmPromise, suspendPromise]);
    expect(timeline).toEqual([
      "openPipe:start",
      "openPipe:abort-cleanup-done",
      "suspend:resolved",
    ]);
  });

  it("awaits a succeeding prewarm before detaching without closing the newly opened pipe", async () => {
    const fake = makeFakePipe();
    let releaseOpen!: () => void;
    const openBlocked = new Promise<void>((resolve) => { releaseOpen = resolve; });
    const timeline: string[] = [];

    const driver = new BrowserDriver({
      computerId: "cmp-prewarm-ok",
      memoryMiB: 1024,
      openPipe: async () => {
        timeline.push("openPipe:start");
        await openBlocked;
        timeline.push("openPipe:resolved");
        return fake.pipe;
      },
    });

    const prewarmPromise = driver.prewarm({ profile: "conversation" });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const suspendPromise = driver.fenceLifecycle("suspend").then(() => {
      timeline.push("suspend:resolved");
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(timeline).toEqual(["openPipe:start"]);

    releaseOpen();
    await Promise.all([prewarmPromise, suspendPromise]);

    expect(timeline).toEqual(["openPipe:start", "openPipe:resolved", "suspend:resolved"]);
    expect(fake.sent.some((m) => m.method === "Browser.getVersion")).toBe(true);
    // Prewarm finished cleanly, so detachForSuspend keeps the warm browser alive for saveMemory.
    expect(fake.getCloseCalls()).toBe(0);
  });

  it("closes the browser on suspend if conversation disposal hits disposeTimeoutMs so a dirty browser is never reused", async () => {
    const fake = makeFakePipe({ hangDispose: true });
    const driver = new BrowserDriver({
      computerId: "cmp-dirty-timeout",
      memoryMiB: 1024,
      disposeTimeoutMs: 40,
      openPipe: async () => fake.pipe,
    });

    // Open a conversation tab and BrowserContext via observe().
    await driver.observe("conv-1", { screenshot: false, fence: { actor: "bot", epoch: 0 }, profile: "conversation" });
    expect(fake.sent.some((m) => m.method === "Target.createBrowserContext")).toBe(true);
    expect(fake.getCloseCalls()).toBe(0);

    // Suspending attempts disposal, times out after 40ms, and MUST close the browser pipe!
    await driver.fenceLifecycle("suspend");
    expect(fake.sent.some((m) => m.method === "Target.closeTarget")).toBe(true);
    expect(fake.sent.some((m) => m.method === "Target.disposeBrowserContext")).toBe(true);
    expect(fake.getCloseCalls()).toBe(1);
    expect(fake.pipe.closed).toBe(true);
  });

  it("closes the browser on suspend if conversation disposal returns a CDP error", async () => {
    const fake = makeFakePipe({ failDispose: true });
    const driver = new BrowserDriver({
      computerId: "cmp-dirty-error",
      memoryMiB: 1024,
      disposeTimeoutMs: 500,
      openPipe: async () => fake.pipe,
    });

    await driver.observe("conv-1", { screenshot: false, fence: { actor: "bot", epoch: 0 }, profile: "conversation" });
    await driver.fenceLifecycle("suspend");
    expect(fake.getCloseCalls()).toBe(1);
    expect(fake.pipe.closed).toBe(true);
  });
});

describe("memory-save.ts large file I/O and atomic cleanup", () => {
  it("reads a sparse file larger than 2 GiB without ERR_FS_FILE_TOO_LARGE and rejects out-of-range sizes", async () => {
    const dir = await tempDir("botyard-large-memsave-");
    const largePath = join(dir, "mem-over-2g.snap");
    const size = 2 * 1024 * 1024 * 1024 + 4096; // 2 GiB + 4 KiB
    const head = Buffer.from("KWSNAP01");
    const tail = Buffer.from("TAIL4096");

    const fh = await open(largePath, "w");
    try {
      await fh.truncate(size);
      await fh.write(head, 0, head.byteLength, 0);
      await fh.write(tail, 0, tail.byteLength, size - tail.byteLength);
    } finally {
      await fh.close();
    }

    const buf = await readMemorySaveFile(largePath);
    expect(buf.byteLength).toBe(size);
    expect(Buffer.from(buf.subarray(0, head.byteLength)).toString()).toBe("KWSNAP01");
    expect(Buffer.from(buf.subarray(size - tail.byteLength)).toString()).toBe("TAIL4096");
    // Spot-check interior sparse hole is zero.
    expect(buf[1024 * 1024 * 1024]).toBe(0);

    // Rejects when size exceeds maxBytes.
    await expect(readMemorySaveFile(largePath, { maxBytes: 1024 })).rejects.toThrow(/out of range/i);
    // Rejects empty files.
    const emptyPath = join(dir, "empty.snap");
    const emptyFh = await open(emptyPath, "w");
    await emptyFh.close();
    await expect(readMemorySaveFile(emptyPath)).rejects.toThrow(/out of range/i);
    // MAX_MEMORY_SAVE_BYTES allows > 2 GiB.
    expect(MAX_MEMORY_SAVE_BYTES).toBeGreaterThan(size);
  });

  it("saveSnapshotToFile honours AbortSignal and leaves no .tmp file behind on abort", async () => {
    const dir = await tempDir("botyard-save-abort-");
    const target = join(dir, "mem.snap");
    const snap: KernelSnapshot = {
      version: 1,
      fingerprint: "test",
      cpus: 1,
      memory64: false,
      memory: new Uint8Array(64 * 1024),
      freeBytes: 0,
      monotonicMs: 1,
      consoleSize: (80 << 16) | 24,
      input: new Uint8Array(0),
      disks: [{ name: "wda", identity: "file uid=disk_test size=1048576", gen: 1, stamp: "size=1048576 mtime=1" }],
      devices: {},
    };
    expect(encodeSnapshot(snap).byteLength).toBeGreaterThan(0);

    const ac = new AbortController();
    ac.abort(new Error("aborted"));
    await expect(saveSnapshotToFile(snap, target, ac.signal)).rejects.toThrow(/aborted/i);

    const files = await readdir(dir);
    expect(files).toEqual([]);
  });
});
