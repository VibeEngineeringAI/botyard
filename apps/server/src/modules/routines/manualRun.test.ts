/**
 * Run now is retried by clients whose response got lost. The idempotency key
 * (body `idempotencyKey`, or the `Idempotency-Key` header) tells a retry of one
 * press apart from a second press, so a retry never queues a second job. Real queue on the in-memory store, fake bot runner.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { keys, type BotRunRequest, type Routine, type RoutineRun, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import queue from "../queue/index.ts";
import routines from "./index.ts";

const viewer = (userId: string, role: Viewer["role"] = "member"): Viewer => ({ userId, role, name: userId, email: `${userId}@example.test`, via: "session" });
const alice = viewer("alice");
const admin = viewer("boss", "admin");

let app: BotyardApp | undefined;
let clock = 1_000;
afterEach(async () => {
  await app?.close();
  app = undefined;
  clock = 1_000;
});

async function setup() {
  app = await createTestApp({ modules: [queue, routines], testViewers: true, testDefaultViewer: null, now: () => clock });
  const { ctx } = app;
  const now = ctx.now();
  for (const v of [alice, admin]) {
    await ctx.docs.put(keys.workspace, keys.user(v.userId), { id: v.userId, email: v.email, name: v.userId, role: v.role, disabled: false, createdAt: now, updatedAt: now });
  }
  await ctx.docs.put(keys.workspace, keys.bot("bot"), { id: "bot" });
  const runner = vi.fn(async (_: BotRunRequest) => ({ conversationId: "chat", messageId: "message", text: "done" }));
  ctx.services.runner = { run: runner };
  const local = app;
  function request(method: string, path: string, opts: { body?: unknown; as?: Viewer; key?: string } = {}) {
    return local.app.request(`/api/routines${path}`, {
      method,
      headers: {
        [TEST_VIEWER_HEADER]: JSON.stringify(opts.as ?? alice),
        ...(opts.key !== undefined ? { "idempotency-key": opts.key } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  }
  const res = await request("POST", "", { body: { name: "Daily", botId: "bot", prompt: "Go", trigger: { type: "manual" } } });
  expect(res.status).toBe(201);
  const routine: Routine = await res.json();
  // The web client sends the key in the body; `header` sends it the other way.
  const run = (key?: string, as?: Viewer, via: "body" | "header" = "body") =>
    request("POST", `/${routine.id}/run`, via === "body" ? { as, ...(key !== undefined && { body: { idempotencyKey: key } }) } : { as, key });
  async function history(): Promise<RoutineRun[]> {
    return (await (await request("GET", `/${routine.id}/runs`)).json()).items;
  }
  /** A press from an editor showing version `seen` of the routine. */
  const press = (key: string, seen: number) => request("POST", `/${routine.id}/run`, { body: { idempotencyKey: key, routineUpdatedAt: seen } });
  async function edit(prompt: string, advance = 1000) {
    clock += advance;
    const res = await request("PATCH", `/${routine.id}`, { body: { prompt } });
    expect(res.status).toBe(200);
    return ((await res.json()) as Routine).updatedAt;
  }
  return { ctx, runner, routine, run, press, edit, history, drain: () => ctx.services.queue!.drain("routines") };
}

describe("POST /api/routines/:id/run", () => {
  it("returns the first run when the same press is retried after its response was lost", async () => {
    const t = await setup();
    const first = await t.run("press-1");
    expect(first.status).toBe(202);
    expect(first.headers.get("Idempotent-Replayed")).toBeNull();
    const lost: RoutineRun = await first.json(); // The client never sees this.

    const retry = await t.run("press-1");
    expect(retry.status).toBe(202);
    expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await retry.json()).toEqual(lost);

    expect(await t.history()).toHaveLength(1);
    expect(await t.drain()).toBe(1);
    expect(await t.drain()).toBe(0);
    expect(t.runner).toHaveBeenCalledTimes(1);

    // A retry after the run finished still reports that run, and still runs nothing.
    const late = await t.run("press-1");
    expect(late.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await late.json()).toMatchObject({ id: lost.id, status: "succeeded" });
    expect(await t.drain()).toBe(0);
    expect(t.runner).toHaveBeenCalledTimes(1);
  });

  it("admits one run and one job for concurrent retries of the same press", async () => {
    const t = await setup();
    const responses = await Promise.all(Array.from({ length: 8 }, () => t.run("press-1")));
    expect(responses.map((r) => r.status)).toEqual(Array(8).fill(202));
    const runs: RoutineRun[] = await Promise.all(responses.map((r) => r.json()));
    expect(new Set(runs.map((r) => r.id)).size).toBe(1);
    expect(responses.filter((r) => r.headers.get("Idempotent-Replayed") === null)).toHaveLength(1);
    expect(await t.history()).toHaveLength(1);
    expect(await t.drain()).toBe(1);
    expect(t.runner).toHaveBeenCalledTimes(1);
  });

  it("starts a new run for a second press, for requests without a key, and per person", async () => {
    const t = await setup();
    const a = await (await t.run("press-1")).json();
    const b = await (await t.run("press-2")).json();
    const c = await (await t.run()).json();
    const d = await (await t.run()).json();
    // Keys are scoped to the person who sent them: an admin reusing the creator's key gets a run of their own.
    const e = await (await t.run("press-1", admin)).json();
    expect(new Set([a.id, b.id, c.id, d.id, e.id]).size).toBe(5);
    expect(await t.history()).toHaveLength(5);
    expect(await t.drain()).toBe(5);
    expect(t.runner).toHaveBeenCalledTimes(5);
  });

  it("treats the header and the body as the same key", async () => {
    const t = await setup();
    const first: RoutineRun = await (await t.run("press-1", alice, "header")).json();
    const retry = await t.run("press-1");
    expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await retry.json()).id).toBe(first.id);
    expect(await t.drain()).toBe(1);
  });

  it("reads the body whatever the Content-Type spelling, and accepts an empty body", async () => {
    const t = await setup();
    const post = (headers: Record<string, string>, body?: string) =>
      app!.app.request(`/api/routines/${t.routine.id}/run`, { method: "POST", headers: { [TEST_VIEWER_HEADER]: JSON.stringify(alice), ...headers }, body });
    const key = JSON.stringify({ idempotencyKey: "press-1" });
    const a: RoutineRun = await (await post({ "content-type": "Application/JSON" }, key)).json();
    const b: RoutineRun = await (await post({}, key)).json();
    expect(b.id).toBe(a.id);
    // An empty body (with or without a JSON type) is an unkeyed run, as before.
    expect((await post({ "content-type": "application/json" }, "")).status).toBe(202);
    expect((await post({})).status).toBe(202);
    const mismatch = await post({ "content-type": "application/json", "idempotency-key": "press-2" }, key);
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({ error: { code: "invalid_idempotency_key" } });
    expect(await t.history()).toHaveLength(3);
  });

  it("rejects malformed keys without queuing anything", async () => {
    const t = await setup();
    for (const via of ["body", "header"] as const) {
      for (const key of ["", "has space", "x".repeat(201)]) {
        const res = await t.run(key, alice, via);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: { code: "invalid_idempotency_key" } });
      }
    }
    expect(await t.history()).toEqual([]);
    expect(await t.drain()).toBe(0);
  });

  it("finishes admitting a press whose first request died after reserving the run", async () => {
    const t = await setup();
    const queueService = t.ctx.services.queue!;
    const enqueue = queueService.enqueue.bind(queueService);
    const spy = vi.spyOn(queueService, "enqueue").mockRejectedValueOnce(new Error("Connection reset"));
    const failed = await t.run("press-1");
    expect(failed.status).toBe(500);
    spy.mockImplementation(enqueue);
    const [retryA, retryB] = await Promise.all([t.run("press-1"), t.run("press-1")]);
    const a: RoutineRun = await retryA.json();
    const b: RoutineRun = await retryB.json();
    expect(a.id).toBe(b.id);
    expect(await t.history()).toEqual([expect.objectContaining({ id: a.id })]);
    expect(await t.drain()).toBe(1);
    expect(t.runner).toHaveBeenCalledTimes(1);
  });

  it("with two editors, a retry after a lost reply returns its own run and a stale new press is refused", async () => {
    const t = await setup();
    const v1 = t.routine.updatedAt;
    // Editor A presses Run now; the run is queued but the reply is lost.
    const lost: RoutineRun = await (await t.press("press-a", v1)).json();
    // Editor A presses again, but this request never reaches the server.
    const neverArrived = "press-b";
    // Editor B changes the prompt.
    const v2 = await t.edit("New instructions");
    expect(v2).not.toBe(v1);

    // A retries its first press: that run (of version 1) is the answer, nothing new is queued.
    const retry = await t.press("press-a", v1);
    expect(retry.status).toBe(202);
    expect(retry.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await retry.json()).id).toBe(lost.id);
    // A retries the press that never arrived, or presses anew, still showing version 1: refused.
    for (const key of [neverArrived, "press-c"]) {
      const stale = await t.press(key, v1);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: { code: "routine_changed", message: expect.stringContaining("changed") } });
    }
    // Once A shows version 2, its press runs version 2.
    expect((await t.press("press-d", v2)).status).toBe(202);
    expect(await t.history()).toHaveLength(2);
    expect(await t.drain()).toBe(2);
    expect(t.runner.mock.calls.map(([call]) => call.prompt).sort()).toEqual(["Go", "New instructions"]);
  });

  it("completes a press reserved before the routine changed, with the settings it was pressed with", async () => {
    const t = await setup();
    const v1 = t.routine.updatedAt;
    const queueService = t.ctx.services.queue!;
    const enqueue = queueService.enqueue.bind(queueService);
    const spy = vi.spyOn(queueService, "enqueue").mockRejectedValueOnce(new Error("Connection reset"));
    expect((await t.press("press-a", v1)).status).toBe(500);
    spy.mockImplementation(enqueue);
    await t.edit("New instructions");
    const [a, b] = await Promise.all([t.press("press-a", v1), t.press("press-a", v1)]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect((await a.json()).id).toBe((await b.json()).id);
    expect(await t.drain()).toBe(1);
    expect(t.runner.mock.calls.map(([call]) => call.prompt)).toEqual(["Go"]);
  });

  it("replays, not refuses, a retry whose earlier request is admitted while it checks the version", async () => {
    const t = await setup();
    const v1 = t.routine.updatedAt;
    const queueService = t.ctx.services.queue!;
    const enqueue = queueService.enqueue.bind(queueService);
    const spy = vi.spyOn(queueService, "enqueue").mockRejectedValueOnce(new Error("Connection reset"));
    expect((await t.press("press-a", v1)).status).toBe(500);
    spy.mockImplementation(enqueue);
    await t.edit("New instructions");
    // While this retry looks for the unfinished reservation, another retry of the same press admits it.
    const docs = t.ctx.docs;
    const get = docs.get.bind(docs);
    let other: ReturnType<typeof t.press> | undefined;
    vi.spyOn(docs, "get").mockImplementation(async (pk, sk) => {
      if (sk.startsWith("pending#") && !other) {
        other = t.press("press-a", v1);
        await other;
      }
      return get(pk, sk) as never;
    });
    const retry = await t.press("press-a", v1);
    expect(retry.status).toBe(202);
    const first = await other!;
    expect((await retry.json()).id).toBe((await first.json()).id);
    expect(await t.history()).toHaveLength(1);
  });

  it("moves the version forward for edits within the same millisecond", async () => {
    const t = await setup();
    const v1 = t.routine.updatedAt;
    const v2 = await t.edit("New instructions", 0);
    expect(v2).toBeGreaterThan(v1);
    expect((await t.press("press-a", v1)).status).toBe(409);
    expect(await t.history()).toEqual([]);
  });

  it("never runs a changed routine for a press whose reservation expired unfinished", async () => {
    const t = await setup();
    const v1 = t.routine.updatedAt;
    const queueService = t.ctx.services.queue!;
    const enqueue = queueService.enqueue.bind(queueService);
    const spy = vi.spyOn(queueService, "enqueue").mockRejectedValueOnce(new Error("Connection reset"));
    expect((await t.press("press-a", v1)).status).toBe(500);
    spy.mockImplementation(enqueue);
    await t.edit("New instructions");
    // Seconds before the reservation (kept 90 days) expires.
    clock = 1_000 + 90 * 86_400_000 - 5_000;
    const late = await t.press("press-a", v1);
    expect(late.status).toBe(409);
    expect(await t.drain()).toBe(0);
    expect(t.runner).not.toHaveBeenCalled();
  });
});
