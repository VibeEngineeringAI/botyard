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
    child.send({ op: "watchdog", expiresAt: Date.now() + 450 });
    // IPC ordering puts this acknowledgement after the first renewal.
    child.send({ op: "sync", id: 1 });
    await once(child, "message");
    child.kill("SIGSTOP");
    await delay(550);
    child.send({ op: "watchdog", expiresAt: Date.now() + 700 });
    child.send({ op: "sync", id: 2 });
    const resumed = once(child, "message");
    child.kill("SIGCONT");
    expect((await Promise.race([closed, resumed]))[0]).toMatchObject({ id: 2 });
    // A stale message must never reset the deadline to the time it is received.
    child.send({ op: "watchdog", expiresAt: Date.now() - 1 });
    expect(await closed).toEqual([72, null]);
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
});

it.skipIf(process.platform !== "linux")("starts its watchdog at the host lease the parent last renewed", async () => {
  const started = Date.now();
  const child = fork(new URL("./kernel-child.ts", import.meta.url), [`--watchdog-expires-at=${started + 500}`], {
    execArgv: [], env: { BOTYARD_WORKER_DIRECTORY: "/unused" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = once(child, "close");
  try {
    expect(await closed).toEqual([72, null]);
    expect(Date.now() - started).toBeLessThan(10_000);
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
});
