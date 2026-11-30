import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerSpec, keys, Bot } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import { Coordinator } from "./coordinator.ts";
import { MockProvider } from "./mock.ts";
import { RemoteComputerProvider } from "./remote-provider.ts";
import { createRunnerApp } from "./runner-server.ts";
import {
  MAX_GUEST_STDIO_SESSIONS,
  STDIO_FRAME_CLOSED,
  STDIO_FRAME_HEARTBEAT,
  STDIO_FRAME_STDERR,
  STDIO_FRAME_STDOUT,
  STDIO_MAX_BUFFER_BYTES,
  createGuestProcessController,
  encodeStdioChunks,
  encodeStdioFrame,
  readStdioFrames,
} from "./stdio-pipe.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("stdio-pipe", () => {
  it("encodes and decodes split binary stdio frames accurately", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const frames = [
      ...encodeStdioChunks(STDIO_FRAME_STDOUT, encoder.encode("hello world")),
      encodeStdioFrame(STDIO_FRAME_STDERR, encoder.encode("warn")),
      encodeStdioFrame(STDIO_FRAME_HEARTBEAT),
      encodeStdioFrame(STDIO_FRAME_CLOSED, encoder.encode("exit:0")),
    ];
    const combined = Buffer.concat(frames.map((f) => Buffer.from(f)));

    // Drip 3 bytes at a time to verify incremental reassembly across header & payload boundaries.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < combined.length; i += 3) {
          controller.enqueue(new Uint8Array(combined.subarray(i, i + 3)));
        }
        controller.close();
      },
    });

    const received: Array<{ type: number; text: string }> = [];
    await readStdioFrames(stream, (type, payload) => {
      received.push({ type, text: decoder.decode(payload) });
    });

    expect(received).toEqual([
      { type: STDIO_FRAME_STDOUT, text: "hello world" },
      { type: STDIO_FRAME_STDERR, text: "warn" },
      { type: STDIO_FRAME_HEARTBEAT, text: "" },
      { type: STDIO_FRAME_CLOSED, text: "exit:0" },
    ]);
  });

  it("buffers early data/stderr/close arriving before listeners attach and enforces write queue bounds", async () => {
    let closedBackend = false;
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });

    const ctrl = createGuestProcessController({
      write: async () => { await writeGate; },
      close: async () => { closedBackend = true; },
      maxBufferBytes: 32,
      maxStderrBytes: 16,
    });

    // Push early output before listeners attach.
    ctrl.pushData(new TextEncoder().encode("early-out"));
    ctrl.pushStderr(new TextEncoder().encode("early-err-0123456789"));

    const out: string[] = [];
    const err: string[] = [];
    ctrl.process.onData((chunk) => out.push(new TextDecoder().decode(chunk)));
    ctrl.process.onStderr?.((chunk) => err.push(new TextDecoder().decode(chunk)));
    expect(out).toEqual(["early-out"]);
    expect(err.join("")).toBe("early-err-012345"); // capped at maxStderrBytes = 16

    // Fill write queue and verify overflow rejection.
    const pendingWrite = ctrl.process.write(new Uint8Array(24));
    await expect(ctrl.process.write(new Uint8Array(16))).rejects.toThrow(/write queue limit/i);
    releaseWrite();
    await pendingWrite;

    // Emit close before onClose listener attaches; late listener still fires.
    ctrl.emitClose("exit:127");
    let seenReason: string | undefined;
    ctrl.process.onClose((reason) => { seenReason = reason; });
    await vi.waitFor(() => expect(seenReason).toBe("exit:127"));

    await ctrl.process.close();
    expect(closedBackend).toBe(true);
  });

  it("enforces incarnation fencing and cleans up runner stdio sessions on guest stop", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "botyard-stdio-fence-"));
    tempDirs.push(dataDir);
    let killed = false;
    const mock = new MockProvider();
    mock.onSpawn = async () => {
      const ctrl = createGuestProcessController({
        write: async () => {},
        close: async () => { killed = true; },
      });
      return ctrl.process;
    };

    const token = "fence-token";
    const runner = createRunnerApp({ hostId: "runner_fence", token, dataDir, provider: mock });
    const runnerFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return runner.app.request(new Request(url, init));
    };

    const remote = new RemoteComputerProvider({ urls: ["http://127.0.0.1:8788"], token, fetch: runnerFetch, exitPollMs: 60_000 });
    const guest = await remote.boot(ComputerSpec.parse({ enabled: true }), "/unused", new AbortController().signal, {
      computerId: "cmp_fence",
      ownerSession: "sess_1",
      incarnation: "inc_1",
    });

    try {
      // Wrong incarnation is rejected with 409 stale_incarnation.
      const badRes = await runner.app.request(
        new Request("http://127.0.0.1:8788/v1/guests/cmp_fence/stdio/open", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "x-botyard-incarnation": "wrong_inc",
            "x-botyard-owner-session": "sess_1",
          },
          body: JSON.stringify({ command: "echo", args: [] }),
        }),
      );
      expect(badRes.status).toBe(409);

      // Valid spawn opens a runner session; stopping the guest terminates it cleanly.
      const proc = await guest.spawn!("echo", ["hi"]);
      let closeReason: string | undefined;
      proc.onClose((reason) => { closeReason = reason; });
      expect(runner.guests.get("cmp_fence")?.stdioSessions?.size).toBe(1);

      await guest.stop();
      await vi.waitFor(() => expect(killed).toBe(true));
      await vi.waitFor(() => expect(closeReason).toBeDefined());
    } finally {
      await runner.shutdown();
    }
  });

  it("rejects truncated EOF frames, cancels upstream on decoder error, and skips aborted queued writes", async () => {
    let cancelled = false;
    const badStream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Invalid frame type 0x99
        controller.enqueue(new Uint8Array([0x99, 0, 0, 0, 1, 0x41]));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readStdioFrames(badStream, () => {})).rejects.toThrow(/Unknown runner stdio frame type/);
    expect(cancelled).toBe(true);

    // Truncated EOF mid-payload throws.
    const truncatedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([STDIO_FRAME_STDOUT, 0, 0, 0, 10, 0x41, 0x42]));
        controller.close();
      },
    });
    await expect(readStdioFrames(truncatedStream, () => {})).rejects.toThrow(/ended mid-frame/i);

    // Queued write whose signal aborts while waiting behind an earlier write is never dispatched.
    const dispatched: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const ctrl = createGuestProcessController({
      write: async (data) => {
        const text = new TextDecoder().decode(data);
        dispatched.push(text);
        if (text === "first") await firstGate;
      },
      close: async () => {},
    });
    const ac = new AbortController();
    const w1 = ctrl.process.write(new TextEncoder().encode("first"));
    const w2 = ctrl.process.write(new TextEncoder().encode("second"), { signal: ac.signal });
    ac.abort(new DOMException("Cancelled", "AbortError"));
    releaseFirst();
    await w1;
    await expect(w2).rejects.toMatchObject({ name: "AbortError" });
    expect(dispatched).toEqual(["first"]);
  });

  it("bounds attached runner stream memory on a stalled HTTP reader, closes sessions on /attach takeover, and enforces concurrent session cap", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "botyard-stdio-hardening-"));
    tempDirs.push(dataDir);

    let activeController: ReturnType<typeof createGuestProcessController> | undefined;
    let killed = false;
    let spawnDelayMs = 0;
    const mock = new MockProvider();
    mock.onSpawn = async () => {
      if (spawnDelayMs) await new Promise((r) => setTimeout(r, spawnDelayMs));
      const ctrl = createGuestProcessController({
        write: async () => {},
        close: async () => { killed = true; },
      });
      activeController = ctrl;
      return ctrl.process;
    };

    const token = "hardening-token";
    const runner = createRunnerApp({ hostId: "runner_hard", token, dataDir, provider: mock });
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-botyard-incarnation": "inc_1",
      "x-botyard-owner-session": "sess_1",
    };

    try {
      await runner.app.request(new Request("http://127.0.0.1:8788/v1/guests/cmp_h/boot", {
        method: "POST",
        headers,
        body: JSON.stringify({ spec: ComputerSpec.parse({ enabled: true }), incarnation: "inc_1", ownerSession: "sess_1" }),
      }));

      // 1. Open and attach a stream, then NEVER read from it while guest floods > STDIO_MAX_BUFFER_BYTES.
      const openResp = await runner.app.request(new Request("http://127.0.0.1:8788/v1/guests/cmp_h/stdio/open", {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "flood", args: [] }),
      }));
      expect(openResp.status).toBe(200);
      const { sessionId } = await openResp.json() as { sessionId: string };
      const streamResp = await runner.app.request(new Request(`http://127.0.0.1:8788/v1/guests/cmp_h/stdio/${sessionId}/stream`, {
        method: "GET",
        headers,
      }));
      expect(streamResp.status).toBe(200);

      // Push > 4 MiB without reading the HTTP response body -> runner must close & kill guest process!
      const chunk = new Uint8Array(512 * 1024).fill(0x61);
      for (let i = 0; i < Math.ceil(STDIO_MAX_BUFFER_BYTES / chunk.byteLength) + 3; i++) {
        activeController!.pushData(chunk);
      }
      await vi.waitFor(() => expect(killed).toBe(true));
      expect(runner.guests.get("cmp_h")?.stdioSessions?.size ?? 0).toBe(0);
      await streamResp.body?.cancel().catch(() => {});

      // 2. Concurrent /stdio/open calls cannot bypass MAX_GUEST_STDIO_SESSIONS.
      killed = false;
      spawnDelayMs = 20;
      const opens = await Promise.all(
        Array.from({ length: MAX_GUEST_STDIO_SESSIONS + 4 }, () =>
          runner.app.request(new Request("http://127.0.0.1:8788/v1/guests/cmp_h/stdio/open", {
            method: "POST",
            headers,
            body: JSON.stringify({ command: "concurrent", args: [] }),
          })),
        ),
      );
      expect(opens.filter((r) => r.status === 200)).toHaveLength(MAX_GUEST_STDIO_SESSIONS);
      expect(opens.filter((r) => r.status === 429)).toHaveLength(4);
      expect(runner.guests.get("cmp_h")?.stdioSessions?.size).toBe(MAX_GUEST_STDIO_SESSIONS);

      // 3. Ownership transfer (/attach) closes all existing stdio sessions from the previous owner.
      const attachResp = await runner.app.request(new Request("http://127.0.0.1:8788/v1/guests/cmp_h/attach", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ownerSession: "sess_2", expectedOwnerSession: "sess_1" }),
      }));
      expect(attachResp.status).toBe(200);
      expect(runner.guests.get("cmp_h")?.stdioSessions?.size ?? 0).toBe(0);
    } finally {
      await runner.shutdown();
    }
  });

  it("closes a process whose spawn was still in flight when Coordinator handle.release() ran", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "botyard-stdio-release-race-"));
    tempDirs.push(dataDir);
    let markEntered!: () => void;
    const spawnEntered = new Promise<void>((r) => { markEntered = r; });
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((r) => { releaseSpawn = r; });
    let closedLate = false;
    const mock = new MockProvider();
    mock.onSpawn = async () => {
      markEntered();
      await spawnGate;
      const ctrl = createGuestProcessController({
        write: async () => {},
        close: async () => { closedLate = true; },
      });
      return ctrl.process;
    };
    const app = await createTestApp({ modules: [], config: { dataDir } });
    const coord = new Coordinator(app.ctx, mock);
    await coord.initialize();
    try {
      await app.ctx.docs.put(keys.workspace, keys.bot("race_bot"), Bot.parse({
        id: "race_bot",
        name: "RaceBot",
        role: "Tester",
        instructions: "",
        color: "#0EA5E9",
        glyph: "circle",
        computer: { enabled: true },
        createdAt: app.ctx.now(),
        updatedAt: app.ctx.now(),
      }));
      const handle = await coord.acquire("race_bot", { holder: "test" });
      const pendingSpawn = handle.spawn!("slow", []);
      await spawnEntered;
      // Release while vm.spawn is genuinely in flight.
      const releasing = handle.release();
      releaseSpawn();
      await expect(pendingSpawn).rejects.toThrow(/not running/i);
      await releasing;
      expect(closedLate).toBe(true);
    } finally {
      await coord.shutdown();
      await app.close();
    }
  });
});
