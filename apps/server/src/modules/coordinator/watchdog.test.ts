import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "linux")("consumes queued host renewals after a stall and rejects expired renewals", async () => {
  const child = fork(new URL("./kernel-child.ts", import.meta.url), {
    execArgv: [], env: { BOTYARD_WORKER_DIRECTORY: "/unused" }, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = once(child, "close");
  try {
    await once(child, "message"); // Worker startup acknowledgement.
    child.send({ op: "watchdog", remainingMs: 450, sentAt: Date.now() });
    // IPC ordering puts this acknowledgement after the first renewal.
    child.send({ op: "sync", id: 1 });
    await once(child, "message");
    child.kill("SIGSTOP");
    await delay(550);
    child.send({ op: "watchdog", remainingMs: 700, sentAt: Date.now() });
    child.send({ op: "sync", id: 2 });
    const resumed = once(child, "message");
    child.kill("SIGCONT");
    expect((await Promise.race([closed, resumed]))[0]).toMatchObject({ id: 2 });
    // A stale/expired renewal must never extend the deadline past what was left.
    child.send({ op: "watchdog", remainingMs: 0, sentAt: Date.now() });
    expect(await closed).toEqual([72, null]);
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
});

it.skipIf(process.platform !== "linux")("starts its watchdog at the host lease the parent last renewed", async () => {
  const started = Date.now();
  const child = fork(new URL("./kernel-child.ts", import.meta.url), {
    execArgv: [], env: { BOTYARD_WORKER_DIRECTORY: "/unused", BOTYARD_WATCHDOG_REMAINING_MS: "500" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = once(child, "close");
  try {
    expect(await closed).toEqual([72, null]);
    expect(Date.now() - started).toBeLessThan(10_000);
  } finally {
    child.kill("SIGKILL");
  }
});
