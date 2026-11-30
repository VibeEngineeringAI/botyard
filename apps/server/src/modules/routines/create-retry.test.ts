/**
 * Retrying POST /api/routines after a lost response. The regression: the server
 * committed an enabled every-minute routine, its 201 never reached the client,
 * the client sent the request again, and two routines then ran twice a minute.
 * These tests go through the real router and scheduler with a controlled clock.
 */
import { afterEach, expect, it, vi } from "vitest";
import { MemoryDocumentStore, keys, type Job, type JobQueue, type Routine } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import routines from "./index.ts";

/** A queue that only records jobs: one job per run started. */
function recordingQueue() {
  const jobs = new Map<string, Job>();
  const queue = {
    async enqueue(name: string, payload: unknown, opts?: { id?: string; maxAttempts?: number }) {
      const id = opts!.id!;
      const created = !jobs.has(id);
      if (created) jobs.set(id, { id, queue: name, payload, status: "queued", attempts: 0, maxAttempts: opts!.maxAttempts ?? 1, availableAt: 0, createdAt: 0 });
      return { id, created };
    },
    async get(_: string, id: string) { return jobs.get(id) ?? null; },
    process() { return { async stop() {} }; },
    async drain() { return 0; },
  } as unknown as JobQueue;
  return { jobs, queue };
}

let now = 0;
const apps: BotyardApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  now = 0;
  vi.useRealTimers();
});

const everyMinute = { name: "Pulse", prompt: "Check in.", botId: "bot", trigger: { type: "schedule", cron: "* * * * *", timezone: "UTC" } };

async function fixture(env: Record<string, string> = {}) {
  const docs = new MemoryDocumentStore({ now: () => now });
  const app = await createTestApp({ modules: [routines], now: () => now, docs, config: { env } });
  apps.push(app);
  const { jobs, queue } = recordingQueue();
  app.ctx.services.queue = queue;
  await docs.put(keys.workspace, keys.bot("bot"), { id: "bot", name: "Atlas" });
  function create(body: unknown, opts: { key?: string; userId?: string } = {}) {
    return app.app.request("/api/routines", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [TEST_VIEWER_HEADER]: JSON.stringify({ userId: opts.userId ?? "alice", role: "member" }),
        ...(opts.key !== undefined && { "idempotency-key": opts.key }),
      },
      body: JSON.stringify(body),
    });
  }
  /** Sends a create whose response is lost on the way back: the server finishes, the client learns nothing. */
  async function createAndDropResponse(body: unknown, opts: { key?: string; userId?: string } = {}) {
    const response = await create(body, opts);
    await response.body?.cancel();
  }
  const stored = async () => (await docs.query<Routine>(keys.workspace, { prefix: keys.routine("") })).items.map((d) => d.data);
  /** Moves the clock and lets the scheduler's interval run its tick. */
  async function tick(time: number) {
    now = time;
    await vi.advanceTimersByTimeAsync(5000);
  }
  return { app, docs, jobs, create, createAndDropResponse, stored, tick };
}

it("a retry with the same key after a lost 201 makes one routine that runs once per tick", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  await f.createAndDropResponse(everyMinute, { key: "create-1" });
  const retry = await f.create(everyMinute, { key: "create-1" });
  expect(retry.status).toBe(201);
  expect(retry.headers.get("idempotent-replayed")).toBe("true");
  const routine: Routine = await retry.json();
  expect(await f.stored()).toEqual([routine]);
  await f.tick(60_000);
  await f.tick(120_000);
  expect(f.jobs.size).toBe(2);
  expect([...f.jobs.values()].every((job) => (job.payload as { routineId: string }).routineId === routine.id)).toBe(true);
});

it("without a key, as older clients send, each request is a routine of its own (the original regression)", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  await f.createAndDropResponse(everyMinute);
  expect((await f.create(everyMinute)).status).toBe(201);
  expect(await f.stored()).toHaveLength(2);
  await f.tick(60_000);
  await f.tick(120_000);
  expect(f.jobs.size).toBe(4);
});

it("keeps identical routines made on purpose with different keys apart", async () => {
  const f = await fixture();
  const first: Routine = await (await f.create(everyMinute, { key: "a" })).json();
  const second = await f.create(everyMinute, { key: "b" });
  expect(second.status).toBe(201);
  expect(second.headers.get("idempotent-replayed")).toBeNull();
  expect((await second.json()).id).not.toBe(first.id);
  expect(await f.stored()).toHaveLength(2);
});

it("makes one routine from concurrent submissions with the same key", async () => {
  const f = await fixture();
  const responses = await Promise.all(Array.from({ length: 5 }, () => f.create(everyMinute, { key: "double-click" })));
  expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
  const bodies: Routine[] = await Promise.all(responses.map((r) => r.json()));
  expect(new Set(bodies.map((b) => b.id)).size).toBe(1);
  expect(responses.filter((r) => r.headers.get("idempotent-replayed") === "true")).toHaveLength(4);
  expect(await f.stored()).toHaveLength(1);
});

it("replays a key even when its retry loses every race to the person's other creates", async () => {
  const f = await fixture();
  const responses = await Promise.all([
    ...["k1", "k2", "k3", "k4", "k5"].map((key) => f.create({ ...everyMinute, name: key }, { key })),
    f.create(everyMinute, { key: "k6" }),
    f.create(everyMinute, { key: "k6" }),
  ]);
  const last = responses.slice(5);
  expect(last.map((r) => r.status)).toEqual([201, 201]);
  const [a, b]: Routine[] = await Promise.all(last.map((r) => r.json()));
  expect(a!.id).toBe(b!.id);
  expect((await f.stored()).filter((r) => r.name === "Pulse")).toHaveLength(1);
});

it("scopes keys to the person: the same key from someone else makes their own routine", async () => {
  const f = await fixture();
  const alice: Routine = await (await f.create(everyMinute, { key: "shared", userId: "alice" })).json();
  const bobResponse = await f.create(everyMinute, { key: "shared", userId: "bob" });
  expect(bobResponse.status).toBe(201);
  expect(bobResponse.headers.get("idempotent-replayed")).toBeNull();
  const bob: Routine = await bobResponse.json();
  expect(bob).toMatchObject({ createdBy: "bob" });
  expect(bob.id).not.toBe(alice.id);
  // Bob's own retry finds Bob's routine, not Alice's.
  expect((await (await f.create(everyMinute, { key: "shared", userId: "bob" })).json()).id).toBe(bob.id);
});

it("accepts the key in the body for browsers, and refuses a key reused for a different routine", async () => {
  const f = await fixture();
  const first = await f.create({ ...everyMinute, idempotencyKey: "body-key" });
  const routine: Routine = await first.json();
  expect(routine).not.toHaveProperty("idempotencyKey");
  // Omitted `enabled` and `enabled: true` are the same request.
  const replay = await f.create({ ...everyMinute, enabled: true, idempotencyKey: "body-key" });
  expect(replay.headers.get("idempotent-replayed")).toBe("true");
  expect((await replay.json()).id).toBe(routine.id);
  // The header and the body field name the same key.
  expect((await (await f.create(everyMinute, { key: "body-key" })).json()).id).toBe(routine.id);
  const conflict = await f.create({ ...everyMinute, name: "Other" }, { key: "body-key" });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: { code: "idempotency_key_conflict", message: "This idempotency key was already used to create a different routine." } });
  for (const [body, key] of [[{ ...everyMinute, idempotencyKey: "x" }, "y"], [everyMinute, "has space"], [everyMinute, "k".repeat(256)]] as const) {
    const refused = await f.create(body, { key });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error.code).toBe("invalid_idempotency_key");
  }
  const badBody = await f.create({ ...everyMinute, idempotencyKey: "" });
  expect(badBody.status).toBe(400);
  expect(await f.stored()).toHaveLength(1);
});

it("answers a late retry with the routine as it is now, even past the limit or after the bot was archived", async () => {
  const f = await fixture({ BOTYARD_MAX_ROUTINES_PER_PERSON: "1" });
  const routine: Routine = await (await f.create(everyMinute, { key: "late" })).json();
  await f.app.app.request(`/api/routines/${routine.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", [TEST_VIEWER_HEADER]: JSON.stringify({ userId: "alice", role: "member" }) },
    body: JSON.stringify({ name: "Renamed" }),
  });
  await f.docs.put(keys.workspace, keys.bot("bot"), { id: "bot", name: "Atlas", archived: { at: 0, by: "u", byName: "U", purgeAt: 1 } });
  const retry = await f.create(everyMinute, { key: "late" });
  expect(retry.status).toBe(201);
  expect(await retry.json()).toMatchObject({ id: routine.id, name: "Renamed" });
  // A new key is a new routine, and that one is refused by the limit as usual.
  expect((await f.create(everyMinute, { key: "another" })).status).toBe(409);
});

it("does not bring back a deleted routine, and forgets keys after a day", async () => {
  const f = await fixture();
  const routine: Routine = await (await f.create(everyMinute, { key: "gone" })).json();
  await f.app.app.request(`/api/routines/${routine.id}`, {
    method: "DELETE", headers: { [TEST_VIEWER_HEADER]: JSON.stringify({ userId: "alice", role: "member" }) },
  });
  const retry = await f.create(everyMinute, { key: "gone" });
  expect(retry.status).toBe(409);
  expect(await retry.json()).toEqual({ error: { code: "idempotency_key_used", message: "The routine this request created has since been deleted." } });
  expect(await f.stored()).toEqual([]);
  now = 24 * 3_600_000;
  const fresh = await f.create(everyMinute, { key: "gone" });
  expect(fresh.status).toBe(201);
  expect((await fresh.json()).id).not.toBe(routine.id);
});
