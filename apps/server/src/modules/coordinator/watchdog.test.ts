import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { monotonicMs } from "./provider.ts";

it.skipIf(process.platform !== "linux")("consumes queued host renewals after a stall and rejects expired renewals", async () => {
  const child = fork(new URL("./kernel-child.ts", import.meta.url), {
    execArgv: [], env: { BOTYARD_WORKER_DIRECTORY: "/unused" }, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = once(child, "close");
  try {
    await once(child, "message"); // Worker startup acknowledgement.
    child.send({ op: "watchdog", expiresAt: monotonicMs() + 450 });
    // IPC ordering puts this acknowledgement after the first renewal.
    child.send({ op: "sync", id: 1 });
    await once(child, "message");
    child.kill("SIGSTOP");
    await delay(550);
    child.send({ op: "watchdog", expiresAt: monotonicMs() + 700 });
    child.send({ op: "sync", id: 2 });
    const resumed = once(child, "message");
    child.kill("SIGCONT");
    expect((await Promise.race([closed, resumed]))[0]).toMatchObject({ id: 2 });
    // A stale message must never reset the deadline to the time it is received.
    child.send({ op: "watchdog", expiresAt: monotonicMs() - 1 });
    expect(await closed).toEqual([72, null]);
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
});

it.skipIf(process.platform !== "linux")("starts its watchdog at the host lease the parent last renewed", async () => {
  const started = monotonicMs();
  const child = fork(new URL("./kernel-child.ts", import.meta.url), {
    execArgv: [], env: { BOTYARD_WORKER_DIRECTORY: "/unused", BOTYARD_WATCHDOG_EXPIRES_AT: String(started + 1500) },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = once(child, "close");
  try {
    expect(await closed).toEqual([72, null]);
    expect(monotonicMs() - started).toBeGreaterThanOrEqual(1500);
    expect(monotonicMs() - started).toBeLessThan(10_000);
  } finally {
    child.kill("SIGKILL");
  }
});

// The child's wall clock a minute behind the parent's, as after a step between a renewal's send and
// its receipt. Deadlines are on the clock both share, so the child still exits on time.
const clockBehind = "data:text/javascript," + encodeURIComponent("const real = Date.now; Date.now = () => real() - 60_000;");

it.skipIf(process.platform !== "linux")("keeps the parent's renewed deadline when the child's wall clock is stepped back", async () => {
  const child = fork(new URL("./kernel-child.ts", import.meta.url), {
    execArgv: ["--import", clockBehind], env: { BOTYARD_WORKER_DIRECTORY: "/unused" }, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = once(child, "close");
  try {
    await once(child, "message");
    const started = monotonicMs();
    child.send({ op: "watchdog", expiresAt: started + 500 });
    expect(await closed).toEqual([72, null]);
    expect(monotonicMs() - started).toBeLessThan(5000);
  } finally {
    child.kill("SIGKILL");
  }
});

it.skipIf(process.platform !== "linux")("starts at the parent's deadline when the child's wall clock is stepped back", async () => {
  const started = monotonicMs();
  const child = fork(new URL("./kernel-child.ts", import.meta.url), {
    execArgv: ["--import", clockBehind], env: { BOTYARD_WORKER_DIRECTORY: "/unused", BOTYARD_WATCHDOG_EXPIRES_AT: String(started + 1500) },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = once(child, "close");
  try {
    expect(await closed).toEqual([72, null]);
    expect(monotonicMs() - started).toBeGreaterThanOrEqual(1500);
    expect(monotonicMs() - started).toBeLessThan(5000);
  } finally {
    child.kill("SIGKILL");
  }
});
