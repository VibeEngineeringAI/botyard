// Runs the real kernel-child.ts against a fake unkernel (no VM): a module hook swaps
// "unkernel/node" for a stand-in whose guest programs follow a spec embedded in the command or
// path, and which logs spawns, kills and connection closes to a file.
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { trackerHostResolverRules } from "./tracker-hosts.ts";

const fakeUnkernel = `
import { appendFileSync } from "node:fs";
const log = (event) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(event) + "\\n");
export class PtyError extends Error {}
export async function fetchDistro() { throw new Error("no distro in tests"); }
export function encodeSnapshot(s) {
  const header = JSON.stringify({
    version: s.version ?? 1,
    cpus: s.cpus ?? 1,
    memoryBytes: s.memory.byteLength,
    disks: s.disks ?? [],
  });
  return new TextEncoder().encode(header);
}
export function decodeSnapshot(bytes) {
  const h = JSON.parse(new TextDecoder().decode(bytes));
  return {
    version: h.version ?? 1,
    cpus: h.cpus ?? 1,
    memory: new Uint8Array(h.memoryBytes),
    input: new Uint8Array(0),
    disks: h.disks ?? [],
    devices: {},
  };
}
let spawned = 0;
let kernelSeq = 0;
function parseSpec(text) {
  const at = text.indexOf("spec:");
  const spec = {};
  if (at < 0) return spec;
  for (const pair of text.slice(at + 5).split(/[,\\s]/)) {
    const [key, value = ""] = pair.split("=");
    if (key) spec[key] = value;
  }
  return spec;
}
function subprocess(file, args, options) {
  const n = ++spawned;
  const cdp = args.some(a => a.includes("--remote-debugging-pipe"));
  const cdpAttach = !cdp && args.some(a => a.includes('cat < "$dir/out"'));
  const spec = (cdp || cdpAttach) ? { cdp: "1" } : parseSpec(args[0] === "-lc" ? args[1] : args.slice(3).join(" ") || args[1]);
  const tag = spec.tag ?? "s" + n;
  log({ ev: "spawn", tag, file, args, pty: options?.pty });
  let out, err, resolveEnded, done = false;
  const ended = new Promise(r => { resolveEnded = r; });
  const stdout = new ReadableStream(cdp ? {
    start(c) { out = c; globalThis.__countImmediates = true; globalThis.__immediates = 0; },
    pull(c) {
      if ((this.sent = (this.sent ?? 0) + 1) > Number(process.env.FAKE_CDP_CHUNKS)) {
        globalThis.__countImmediates = false;
        c.close();
        return;
      }
      c.enqueue(new TextEncoder().encode('{"id":' + this.sent + '}\\0'));
    },
  } : { start(c) { out = c; } });
  const stderr = new ReadableStream({ start(c) { err = c; } });
  let resyncInjected = false;
  const stdin = new WritableStream({
    write(chunk) {
      if (!cdpAttach) return;
      const text = new TextDecoder().decode(chunk);
      for (const frame of text.split("\\0").filter(Boolean)) {
        const req = JSON.parse(frame);
        const enc = new TextEncoder();
        if (!resyncInjected && process.env.FAKE_RESYNC_MODE === "partial-glued") {
          resyncInjected = true;
          // Emit a trailing partial fragment with NUL, a stale event, AND an unterminated partial fragment
          // glued right onto probe 1's reply to prove resync discards ALL of them and sends probe 2.
          out.enqueue(enc.encode('stale_tail"}\\0{"method":"Stale.event"}\\0{"partial_unterminated'));
          out.enqueue(enc.encode(JSON.stringify({ id: req.id, result: { product: "Fake/1" } }) + "\\0"));
          continue;
        }
        out.enqueue(enc.encode(JSON.stringify({ id: req.id, result: { product: "Fake/1", ok: true } }) + "\\0"));
      }
    },
  });
  const finish = (end) => {
    if (done) return;
    done = true;
    for (const c of [out, err]) try { c.close(); } catch {}
    resolveEnded(end);
  };
  if (spec.exit !== undefined || spec.lost !== undefined || spec.report !== undefined) {
    setTimeout(() => {
      if (done) return;
      const text = spec.report !== undefined ? String(globalThis.__immediates ?? 0) : spec.out ?? "";
      if (text) try { out.enqueue(new TextEncoder().encode(text)); } catch {}
      if (spec.lost !== undefined) finish({ type: "lost" });
      else finish({ type: "exit", code: Number(spec.exit ?? 0) });
    }, Number(spec.delay ?? 0));
  }
  return {
    stdin, stdout, stderr, ended,
    kill(signal) { log({ ev: "kill", tag, signal }); finish({ type: "signal", signal: signal ?? "KILL" }); },
    async close() {
      log({ ev: "close-start", tag });
      finish({ type: "closed" });
      await new Promise(r => setTimeout(r, Number(spec.close ?? 0)));
      log({ ev: "close-end", tag });
    },
  };
}
export async function createKernel(options) {
  const kid = ++kernelSeq;
  log({ ev: "createKernel", kid, restore: Boolean(options.restore), zram: options.zram, zswap: options.zswap, worker: options.worker, memoryMiB: options.memoryMiB });
  let resolveExit;
  const exited = new Promise(r => { resolveExit = r; });
  return {
    exited,
    async stop() {
      log({ ev: "kernel-stop", kid });
      if (Number(process.env.FAKE_HANG_STOP_KID) === kid) {
        return new Promise(() => {});
      }
      const delay = Number(process.env.FAKE_STOP_DELAY_MS ?? 0);
      if (delay > 0) await new Promise(r => setTimeout(r, delay));
      log({ ev: "kernel-exited", kid });
      resolveExit({ code: 0, kind: "stopped" });
      return exited;
    },
    async exec(file, args) {
      if (file === "cat" && args?.[0] === "/proc/mounts" && Number(process.env.FAKE_FAIL_MOUNT_KID) === kid) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: "/dev/wdb /data ext4 rw,relatime 0 0\\n2\\n", stderr: "", exitCode: 0 };
    },
    async spawn(file, args, opts) { return subprocess(file, args, opts); },
    async sync() {
      const delay = Number(process.env.FAKE_SYNC_DELAY_MS ?? 0);
      if (delay > 0) await new Promise(r => setTimeout(r, delay));
      return true;
    },
    async snapshot(opts = {}) {
      log({ ev: "snapshot-start", kid });
      const delay = Number(process.env.FAKE_SNAPSHOT_DELAY_MS ?? 0);
      if (delay > 0) await new Promise(r => setTimeout(r, delay));
      const snap = {
        version: 1,
        cpus: 1,
        memory: new Uint8Array(64 * 1024),
        input: new Uint8Array(0),
        disks: [{ identity: "file uid=disk_fake size=1048576", gen: 1, stamp: "size=1048576 mtime=1" }],
        devices: {},
      };
      const ac = new AbortController();
      if (opts.commit) await opts.commit(snap, ac.signal);
      log({ ev: "snapshot-committed", kid });
      return snap;
    },
    write() {},
  };
}
`;

// Counts the yields of the stdout pump while a fake CDP stream is open, each taking ~20 ms as on a busy inline guest.
const hooks = (fakeUrl: string) => `
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "unkernel/node") return { url: ${JSON.stringify(fakeUrl)}, shortCircuit: true };
    return next(specifier, context);
  },
});
const original = globalThis.setImmediate;
globalThis.setImmediate = (callback, ...args) => {
  if (!globalThis.__countImmediates) return original(callback, ...args);
  globalThis.__immediates++;
  return original(() => { const start = performance.now(); while (performance.now() - start < 20); callback(...args); });
};
`;

let dir: string;
let hooksUrl: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "botyard-kernel-child-"));
  await writeFile(join(dir, "fake-unkernel.mjs"), fakeUnkernel);
  await writeFile(join(dir, "hooks.mjs"), hooks(pathToFileURL(join(dir, "fake-unkernel.mjs")).href));
  hooksUrl = pathToFileURL(join(dir, "hooks.mjs")).href;
});
afterAll(() => rm(dir, { recursive: true, force: true }));

interface LogEvent { ev: string; tag?: string; args?: string[]; zram?: unknown; zswap?: unknown; worker?: unknown; kid?: number; restore?: boolean; pty?: boolean }
interface Reply { id: number; value?: unknown; error?: string }

/** A booted kernel-child with the fake guest. `send` resolves with the reply and the log as it was when the reply arrived. */
async function bootChild(
  name: string,
  env: Record<string, string> = {},
  bootOverrides: Record<string, unknown> = {},
  expectBootOk = true,
) {
  const logPath = join(dir, `${name}.log`);
  await writeFile(logPath, "");
  const disk = join(dir, `${name}.img`);
  const file = await open(disk, "w");
  await file.truncate(1024 * 1024);
  await file.close();
  const child: ChildProcess = fork(new URL("./kernel-child.ts", import.meta.url), {
    execArgv: ["--import", hooksUrl],
    env: { ...process.env, BOTYARD_WORKER_DIRECTORY: dir, FAKE_LOG: logPath, ...env },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const readLog = (): LogEvent[] => readFileSync(logPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as LogEvent);
  const waiting = new Map<number, (result: { reply: Reply; log: LogEvent[] }) => void>();
  const events: { event: string; data?: Uint8Array; reason?: string }[] = [];
  child.on("message", (message: Reply | { event: string; data?: Uint8Array; reason?: string }) => {
    if ("event" in message) { events.push(message); return; }
    const resolve = waiting.get(message.id);
    if (!resolve) return;
    waiting.delete(message.id);
    resolve({ reply: message, log: readLog() });
  });
  const expectReply = (id: number) => new Promise<{ reply: Reply; log: LogEvent[] }>(resolve => waiting.set(id, resolve));
  await expectReply(0);
  child.send({ op: "watchdog", remainingMs: 120_000 });
  let nextId = 1;
  const send = (request: Record<string, unknown>) => {
    const id = nextId++;
    const reply = expectReply(id);
    child.send({ ...request, id });
    return { id, reply };
  };
  const boot = await send({
    op: "boot",
    spec: { distro: "none", network: false, memoryMiB: 256, diskMiB: 1 },
    disk,
    net: { allowRanges: [], allowHosts: [], selfAddresses: [] },
    cpus: 1,
    ...bootOverrides,
  }).reply;
  if (expectBootOk) expect(boot.reply.error).toBeUndefined();
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL");
    await closed;
  };
  return { child, boot, disk, send, readLog, events, stop, cancel: (id: number) => child.send({ op: "cancel", id }) };
}

/** Polls the log until `done` holds, for what happens after a reply. */
async function waitForLog(readLog: () => LogEvent[], done: (log: LogEvent[]) => boolean, ms = 5_000) {
  const until = performance.now() + ms;
  while (!done(readLog())) {
    if (performance.now() > until) throw new Error("The fake guest's log never reached the expected state.");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const has = (log: LogEvent[], ev: string, tag: string) => log.some(e => e.ev === ev && e.tag === tag);

it.skipIf(process.platform !== "linux")("boots with zram swap and never zswap", async () => {
  const k = await bootChild("zram");
  try {
    expect(k.readLog().filter(e => e.ev === "createKernel")).toEqual([{ ev: "createKernel", kid: 1, restore: false, zram: true, memoryMiB: 256, worker: false }]);
  } finally { await k.stop(); }
});

it.skipIf(process.platform !== "linux")("stops and awaits exit of a failed restore kernel before cold-booting on the same disk", async () => {
  const snapPath = join(dir, "restore-ok-stop.snap");
  await writeFile(snapPath, JSON.stringify({
    version: 1,
    cpus: 1,
    memoryBytes: 256 * 1024 * 1024,
    disks: [{ identity: "file uid=disk_1 size=1048576", gen: 1, stamp: "size=1048576 mtime=1" }],
  }));
  const k = await bootChild(
    "restore-stop-order",
    { FAKE_FAIL_MOUNT_KID: "1", FAKE_STOP_DELAY_MS: "60" },
    { restore: { path: snapPath, diskUid: "disk_1", diskGen: 1 } },
  );
  try {
    const lifecycle = k.readLog().filter(e => ["createKernel", "kernel-stop", "kernel-exited"].includes(e.ev));
    expect(lifecycle.map(e => `${e.ev}:${e.kid}:${e.restore ?? ""}`)).toEqual([
      "createKernel:1:true",
      "kernel-stop:1:",
      "kernel-exited:1:",
      "createKernel:2:false",
    ]);
    expect((k.boot.reply.value as { resumed?: boolean; resumeFallbackReason?: string }).resumed).toBeUndefined();
    expect((k.boot.reply.value as { resumeFallbackReason?: string }).resumeFallbackReason).toBeTruthy();
  } finally { await k.stop(); }
});

it.skipIf(process.platform !== "linux")("fails the boot instead of cold-booting if a failed restore kernel does not exit", async () => {
  const snapPath = join(dir, "restore-hung-stop.snap");
  await writeFile(snapPath, JSON.stringify({
    version: 1,
    cpus: 1,
    memoryBytes: 256 * 1024 * 1024,
    disks: [{ identity: "file uid=disk_2 size=1048576", gen: 1, stamp: "size=1048576 mtime=1" }],
  }));
  const k = await bootChild(
    "restore-hung-stop",
    { FAKE_FAIL_MOUNT_KID: "1", FAKE_HANG_STOP_KID: "1", BOTYARD_KERNEL_STOP_TIMEOUT_MS: "150" },
    { restore: { path: snapPath, diskUid: "disk_2", diskGen: 1 } },
    false,
  );
  try {
    expect(k.boot.reply.error).toBeTruthy();
    const creates = k.readLog().filter(e => e.ev === "createKernel");
    // Must NEVER open the same disk in a second kernel while the first kernel has not exited!
    expect(creates).toHaveLength(1);
    expect(k.readLog().some(e => e.ev === "kernel-stop" && e.kid === 1)).toBe(true);
  } finally { await k.stop(); }
});

it.skipIf(process.platform !== "linux")("stops and awaits exit of a cold-boot kernel when /proc/mounts fails", async () => {
  const k = await bootChild("cold-mount-fail", { FAKE_FAIL_MOUNT_KID: "1", FAKE_STOP_DELAY_MS: "20" }, {}, false);
  try {
    expect(k.boot.reply.error).toBeTruthy();
    const lifecycle = k.readLog().filter(e => ["createKernel", "kernel-stop", "kernel-exited"].includes(e.ev));
    expect(lifecycle.map(e => `${e.ev}:${e.kid}`)).toEqual([
      "createKernel:1",
      "kernel-stop:1",
      "kernel-exited:1",
    ]);
  } finally { await k.stop(); }
});

it.skipIf(process.platform !== "linux")("answers a command that exited without waiting for its connection to close, and still closes it", async () => {
  const k = await bootChild("fire-and-forget");
  try {
    const { reply, log } = await k.send({ op: "exec", command: "spec:tag=ok,exit=3,out=hello,close=1500", options: {} }).reply;
    expect(reply.value).toEqual({ stdout: "hello", stderr: "", exitCode: 3, timedOut: false });
    expect(has(log, "close-start", "ok")).toBe(true);
    expect(has(log, "close-end", "ok")).toBe(false);
    await waitForLog(k.readLog, l => has(l, "close-end", "ok"));

    // A timed-out command is killed and its close awaited before the answer.
    const timedOut = await k.send({ op: "exec", command: "spec:tag=slow,close=200", options: { timeoutMs: 50 } }).reply;
    expect(timedOut.reply.value).toEqual({ stdout: "", stderr: "", exitCode: null, timedOut: true });
    expect(has(timedOut.log, "kill", "slow") && has(timedOut.log, "close-end", "slow")).toBe(true);
  } finally { await k.stop(); }
});

it.skipIf(process.platform !== "linux")("launches Chromium with the tracker host rules as one argument (plain pipe when memorySaves=false, FIFO pipe bridge when true)", async () => {
  for (const memorySaves of [false, true] as const) {
    const k = await bootChild(`chromium-${memorySaves ? "on" : "off"}`, { FAKE_CDP_CHUNKS: "0" }, { memorySaves });
    try {
      const { reply, log } = await k.send({ op: "cdp.open", userDataDir: "/tmp/botyard-chromium" }).reply;
      expect(reply.error).toBeUndefined();
      const spawn = log.find(e => e.ev === "spawn" && e.args?.[0] === "-c")!;
      expect(spawn.pty).toBe(false);
      if (!memorySaves) {
        // Plain fast path must not use mkfifo, setsid, or stty.
        expect(spawn.args![1]).not.toMatch(/mkfifo|setsid|stty/);
      } else {
        expect(spawn.args![1]).toContain("mkfifo");
        expect(spawn.args![1]).not.toContain("stty");
      }
      // Run the launch script with a stand-in Chromium that records its arguments, and the cache/session directories moved here.
      const bin = join(dir, `bin-${memorySaves}`);
      execFileSync("mkdir", ["-p", bin]);
      const argsFile = join(dir, `chromium-args-${memorySaves}`);
      await writeFile(join(bin, "chromium-headless-shell"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${argsFile}"\n`);
      await chmod(join(bin, "chromium-headless-shell"), 0o755);
      const script = spawn.args![1]!.replaceAll("/tmp/chromium-cache", join(dir, `cache-${memorySaves}`));
      const sessionDir = join(dir, `cdp-sess-${memorySaves}`);
      execFileSync("sh", ["-c", script, "sh", join(dir, `profile-${memorySaves}`), sessionDir], {
        env: { PATH: `${bin}:/usr/bin:/bin` },
        stdio: ["ignore", "ignore", "ignore"],
      });
      const args = (await readFile(argsFile, "utf8")).split("\n");
      expect(args).toContain(`--host-resolver-rules=${trackerHostResolverRules}`);
      expect(args).toContain("--js-flags=--no-sparkplug --no-maglev --no-turbofan");
      expect(args).toContain(`--user-data-dir=${join(dir, `profile-${memorySaves}`)}`);
    } finally { await k.stop(); }
  }
});

it.skipIf(process.platform !== "linux")("resyncs a resumed FIFO CDP pipe and never delivers partial or stale pre-resume bytes", async () => {
  const snapPath = join(dir, "resync.snap");
  await writeFile(snapPath, JSON.stringify({
    version: 1,
    cpus: 1,
    memoryBytes: 256 * 1024 * 1024,
    disks: [{ identity: "file uid=disk_resync size=1048576", gen: 1, stamp: "size=1048576 mtime=1" }],
  }));
  const sessionId = "cdp-0123456789abcdef01234567";
  const k = await bootChild(
    "cdp-resync",
    { FAKE_RESYNC_MODE: "partial-glued" },
    {
      memorySaves: true,
      restore: {
        path: snapPath,
        diskUid: "disk_resync",
        diskGen: 1,
        cdpSessionId: sessionId,
        cdpUserDataDir: "/tmp/botyard-chromium",
      },
    },
  );
  try {
    expect((k.boot.reply.value as { resumed?: boolean }).resumed).toBe(true);
    const opened = await k.send({ op: "cdp.open", userDataDir: "/tmp/botyard-chromium" }).reply;
    expect(opened.reply.error).toBeUndefined();
    expect(opened.reply.value).toEqual({ ok: true, reused: true });
    // After resync, send a real Browser.getVersion and verify ONLY its clean JSON frame arrives.
    // Note: kernel-child.test.ts forks with JSON IPC, so pass a number[] array (converted via new Uint8Array(data)).
    await k.send({ op: "cdp.write", data: Array.from(new TextEncoder().encode(JSON.stringify({ id: 7, method: "Browser.getVersion" }) + "\0")) }).reply;
    const until = performance.now() + 5_000;
    while (k.events.filter(e => e.event === "cdp").length === 0 && performance.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const toBytes = (d: unknown): Buffer => {
      if (d instanceof Uint8Array) return Buffer.from(d);
      if (d && typeof d === "object" && "data" in d && Array.isArray((d as { data: number[] }).data)) {
        return Buffer.from((d as { data: number[] }).data);
      }
      return Buffer.from(Object.values(d as Record<string, number>));
    };
    const received = Buffer.concat(k.events.filter(e => e.event === "cdp").map(e => toBytes(e.data))).toString("utf8");
    expect(received).not.toContain("stale_tail");
    expect(received).not.toContain("Stale.event");
    expect(received).not.toContain("partial_unterminated");
    const frames = received.split("\0").filter(Boolean);
    expect(frames).toHaveLength(1);
    expect(JSON.parse(frames[0]!)).toEqual({ id: 7, result: { product: "Fake/1", ok: true } });
  } finally { await k.stop(); }
});

it.skipIf(process.platform !== "linux")("honours cancellation of saveMemory, leaves no .tmp or target file behind, and keeps the VM alive", async () => {
  const saveDir = join(dir, "cancel-save");
  execFileSync("mkdir", ["-p", saveDir]);
  const target = join(saveDir, "mem.snap");
  const k = await bootChild("cancel-save", { FAKE_SNAPSHOT_DELAY_MS: "250" });
  try {
    const pending = k.send({ op: "saveMemory", target });
    // Wait until snapshot starts, then cancel the RPC.
    await waitForLog(k.readLog, l => l.some(e => e.ev === "snapshot-start"));
    k.cancel(pending.id);
    const { reply } = await pending.reply;
    expect(reply.error).toBeTruthy();
    expect(await readdir(saveDir)).toEqual([]);
    // Child must stay alive after a cancelled save so the parent can fall back to normal stop.
    expect(k.child.exitCode).toBeNull();
    const after = await k.send({ op: "exec", command: "spec:tag=after,exit=0,out=still-alive", options: {} }).reply;
    expect(after.reply.value).toEqual({ stdout: "still-alive", stderr: "", exitCode: 0, timedOut: false });
  } finally { await k.stop(); }
});

it.skipIf(process.platform !== "linux")("yields the CDP pump once per 16 chunks when every yield takes a guest time slice", async () => {
  const chunks = 96;
  const k = await bootChild("pump", { FAKE_CDP_CHUNKS: String(chunks) });
  try {
    await k.send({ op: "cdp.open" }).reply;
    const until = performance.now() + 10_000;
    while (k.events.filter(e => e.event === "cdp").length < chunks && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
    expect(k.events.filter(e => e.event === "cdp")).toHaveLength(chunks);
    const { reply } = await k.send({ op: "exec", command: "spec:report", options: {} }).reply;
    const yields = Number((reply.value as { stdout: string }).stdout);
    // Measuring the 4 ms interval from before the 20 ms yield made it yield on every chunk.
    expect(yields).toBeGreaterThanOrEqual(chunks / 16 - 1);
    expect(yields).toBeLessThanOrEqual(chunks / 16 + 4);
  } finally { await k.stop(); }
});

type Op = "exit" | "timeout" | "cancel" | "lost" | "read-ok" | "read-fail" | "write-ok" | "write-fail";

// Random batches of concurrent guest operations (commands that exit, time out, are cancelled or lose
// their connection; file reads and writes that succeed or fail) with random close latencies. Every
// program the child starts has its connection closed; an answer after a normal exit never waits for
// the close, and an answer after an error, timeout or cancel always comes after the close finished.
// BOTYARD_VMGUEST_CLOSE_SEED, _RUNS and _STEPS replay or widen it.
it.skipIf(process.platform !== "linux")("closes every guest program and waits for the close only after a failure, under random outcomes", async () => {
  const params = simulationParams("BOTYARD_VMGUEST_CLOSE", { runs: 2, steps: 8 });
  await forEachSeed("BOTYARD_VMGUEST_CLOSE", params, async (seed, random) => {
    const k = await bootChild(`sim-${seed}`);
    try {
      for (let step = 0; step < params.steps; step++) {
        const batch = Array.from({ length: 1 + pickInt(random, 4) }, (_, i) => {
          const op = pickOne(random, ["exit", "exit", "timeout", "cancel", "lost", "read-ok", "read-fail", "write-ok", "write-fail"] as Op[]);
          const tag = `t${seed}x${step}x${i}`;
          const normal = op === "exit" || op === "read-ok" || op === "write-ok";
          // Normal exits get a slow close so an answer that waited for it would show; failures any latency.
          const close = normal ? 600 + pickInt(random, 300) : pickInt(random, 250);
          const delay = pickInt(random, 30);
          const code = pickInt(random, 3);
          const spec = `spec:tag=${tag},close=${close},delay=${delay}`;
          const request =
            op === "exit" ? { op: "exec", command: `${spec},exit=${code},out=${tag}`, options: {} }
            : op === "timeout" ? { op: "exec", command: spec, options: { timeoutMs: 20 + pickInt(random, 60) } }
            : op === "cancel" ? { op: "exec", command: spec, options: {} }
            : op === "lost" ? { op: "exec", command: `${spec},lost=1`, options: {} }
            : op === "read-ok" ? { op: "read", path: `/${spec},exit=0,out=${tag}` }
            : op === "read-fail" ? { op: "read", path: `/${spec},exit=1` }
            : op === "write-ok" ? { op: "write", path: `/${spec},exit=0`, content: "data" }
            : { op: "write", path: `/${spec},exit=2`, content: "data" };
          const sent = k.send(request);
          if (op === "cancel") setTimeout(() => k.cancel(sent.id), pickInt(random, 40));
          return { op, tag, code, normal, reply: sent.reply };
        });
        for (const { op, tag, code, normal, reply: pending } of batch) {
          const { reply, log } = await pending;
          const what = `${tag} ${op}`;
          expect(has(log, "spawn", tag), what).toBe(true);
          expect(has(log, "close-start", tag), what).toBe(true);
          if (normal) expect(has(log, "close-end", tag), `${what}: the answer waited for the close`).toBe(false);
          else expect(has(log, "close-end", tag), `${what}: the answer came before the close finished`).toBe(true);
          if (op === "exit") expect(reply.value, what).toEqual({ stdout: tag, stderr: "", exitCode: code, timedOut: false });
          if (op === "timeout") expect(reply.value, what).toMatchObject({ timedOut: true, exitCode: null });
          if (op === "timeout" || op === "cancel") expect(has(log, "kill", tag), what).toBe(true);
          if (op === "cancel" || op === "lost") expect(reply.error, what).toBe("The computer could not complete the exec operation.");
          if (op === "read-ok") expect(Buffer.from((reply.value as { data: number[] }).data).toString(), what).toBe(tag);
          if (op === "read-fail") expect(reply.error, what).toMatch(/^Could not read the file/);
          if (op === "write-ok") expect(reply.error, what).toBeUndefined();
          if (op === "write-fail") expect(reply.error, what).toMatch(/^Could not write the file/);
        }
      }
      // Nothing is left open: every program started has its close finished.
      await waitForLog(k.readLog, log => log.filter(e => e.ev === "spawn").every(s => has(log, "close-end", s.tag!)));
    } finally { await k.stop(); }
  });
}, 60_000);
