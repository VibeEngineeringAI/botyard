import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConditionFailedError,
  MemoryDocumentStore,
  MemoryObjectStore,
  StorageError,
  idTimePart,
  keys,
  newId,
  type BotRunRequest,
  type BotRunResult,
  type Routine,
} from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { HttpError } from "../../context.ts";
import queueModule from "../queue/index.ts";
import routines from "./index.ts";
import {
  PAYLOAD_OBJECT_METADATA,
  PAYLOAD_SWEEP_CLOCK_SKEW_MS,
  PAYLOAD_SWEEP_INTERVAL_MS,
  PAYLOAD_SWEEP_KEY,
  PAYLOAD_SWEEP_LEASE_MS,
  PAYLOAD_UPLOAD_CLAIM_TTL_MS,
  RUN_RETENTION_MS,
  parsePayloadKey,
  parseRunIdTime,
  payloadKey,
  payloadOwnerKey,
  sweepPayloads,
  type PayloadOwnerDoc,
} from "./retention.ts";
import type { StoredRun } from "./runs.ts";

const BASE_NOW = Date.now() + 86_400_000;
let now = BASE_NOW;
const apps: BotyardApp[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.close();
  now = BASE_NOW;
});

const largePayload = (tag = "A") => ({ name: tag.repeat(5000) });
const runIdAt = (time: number, suffix = "0000000000000001") => `run_${idTimePart(time)}${suffix}`;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function fixture(
  docs = new MemoryDocumentStore({ now: () => now }),
  objects = new MemoryObjectStore({ now: () => now }),
) {
  const app = await createTestApp({ modules: [queueModule, routines], now: () => now, docs, objects });
  apps.push(app);
  const runner = vi.fn(async (request: BotRunRequest): Promise<BotRunResult> => ({
    conversationId: "conv-1",
    messageId: "msg-1",
    text: `Handled ${request.prompt.slice(0, 20)}`,
  }));
  app.ctx.services.runner = { run: runner };
  await docs.put(keys.workspace, keys.bot("bot"), { id: "bot" });
  const create = async (patch: Partial<Routine> = {}) => {
    const res = await app.app.request("/api/routines", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Webhook Routine",
        prompt: "Review {{payload.name}}",
        botId: "bot",
        trigger: { type: "webhook", endpointId: "hook_1" },
        ...patch,
      }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as Routine;
  };
  const listKeys = async (prefix = "routines/") => {
    const all: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await objects.list(prefix, { limit: 1000, ...(cursor ? { cursor } : {}) });
      all.push(...page.items.map((item) => item.key));
      cursor = page.cursor;
    } while (cursor);
    return all;
  };
  return {
    app,
    ctx: app.ctx,
    docs,
    objects,
    runner,
    queue: app.ctx.services.queue!,
    service: app.ctx.services.routines!,
    create,
    listKeys,
  };
}

describe("routine webhook payload retention helpers", () => {
  it("parses only exact payload.json keys and validates time-sortable run ids", () => {
    const id = runIdAt(1_700_000_123_456);
    expect(parsePayloadKey(`routines/rtn_1/${id}/payload.json`)).toEqual({ routineId: "rtn_1", runId: id });
    expect(parsePayloadKey(`routines/rtn_1/${id}/answer.json`)).toBeNull();
    expect(parsePayloadKey("routines/rtn_1/payload.json")).toBeNull();
    expect(parsePayloadKey("routines/rtn_1/run_1/extra/payload.json")).toBeNull();
    expect(parsePayloadKey("webhooks/hook_1/dlv_1/payload.json")).toBeNull();
    expect(payloadOwnerKey(id)).toBe(`payload#${id}`);

    expect(parseRunIdTime(id)).toBe(1_700_000_123_456);
    expect(parseRunIdTime(runIdAt(0))).toBe(0);
    expect(parseRunIdTime("legacy-run-1")).toBeUndefined();
    expect(parseRunIdTime("run_short")).toBeUndefined();
    expect(parseRunIdTime("run_0000000000000000000000000i")).toBeUndefined();
    expect(parseRunIdTime(`msg_${idTimePart(1_700_000_123_456)}0000000000000001`)).toBeUndefined();
  });
});

describe("eager payload cleanup on terminal runs", () => {
  it("keeps large payload across retries and deletes it immediately once the run succeeds", async () => {
    const f = await fixture();
    const routine = await f.create();
    const payload = largePayload("B");
    // A pre-execution rejection (e.g. budget_exceeded) retries instead of failing closed.
    f.runner.mockRejectedValueOnce(new HttpError(429, "budget_exceeded", "Daily budget reached"));
    const { run } = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:retry-ok", payload });
    const key = payloadKey(routine.id, run.id);

    expect(await f.objects.head(key)).not.toBeNull();
    // Ownership doc is released atomically when admit() creates run#<id>.
    expect(await f.docs.get(keys.routineRuns(routine.id), payloadOwnerKey(run.id))).toBeNull();
    await f.queue.drain("routines");
    // Still queued for retry: payload must remain intact.
    expect(await f.service.getRun!(routine.id, run.id)).toMatchObject({ status: "queued", error: "Daily budget reached" });
    expect(await f.objects.head(key)).not.toBeNull();

    now += 10_000;
    await f.queue.drain("routines");
    expect((await f.service.waitFor(routine.id, run.id)).status).toBe("succeeded");
    expect(f.runner).toHaveBeenCalledTimes(2);
    expect(f.runner.mock.calls[1]![0].prompt).toBe(`Review ${payload.name}`);
    expect(await f.objects.head(key)).toBeNull();
  });

  it("deletes large payload once retries are exhausted or a webhook run fails closed", async () => {
    const f = await fixture();
    const routine = await f.create();

    // Case 1: retryable pre-execution error exhausts retries.
    f.runner.mockRejectedValue(new HttpError(429, "budget_exceeded", "Daily budget reached"));
    const first = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:fail-retry", payload: largePayload("F") });
    const firstKey = payloadKey(routine.id, first.run.id);

    expect(await f.objects.head(firstKey)).not.toBeNull();
    await f.queue.drain("routines");
    expect((await f.service.getRun!(routine.id, first.run.id))?.status).toBe("queued");
    expect(await f.objects.head(firstKey)).not.toBeNull();
    now += 10_000;
    await f.queue.drain("routines");
    expect((await f.service.waitFor(routine.id, first.run.id)).status).toBe("failed");
    expect(await f.objects.head(firstKey)).toBeNull();

    // Case 2: mid-execution error fails closed immediately and deletes payload.
    f.runner.mockRejectedValueOnce(new Error("Bot unavailable"));
    const second = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:fail-closed", payload: largePayload("G") });
    const secondKey = payloadKey(routine.id, second.run.id);
    await f.queue.drain("routines");
    expect((await f.service.waitFor(routine.id, second.run.id)).status).toBe("failed");
    expect(await f.objects.head(secondKey)).toBeNull();
  });

  it("preserves payload while awaiting approval, resumes cleanly, and deletes on terminal completion or failPausedRun", async () => {
    const f = await fixture();
    const routine = await f.create();

    // Case 1: pause -> failPausedRun deletes payload.
    f.runner.mockResolvedValueOnce({
      conversationId: "conv-pause-1",
      messageId: "msg-pause-1",
      text: "",
      pendingApproval: {
        messageId: "msg-pause-1",
        requestedAt: now,
        expiresAt: now + 3_600_000,
        generation: 1,
        requests: [{ toolCallId: "tc-1", approvalId: "ap-1", approvalHash: "h1", toolName: "exec", summary: "Run cmd" }],
      },
    });
    const first = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:pause-fail", payload: largePayload("P") });
    const firstKey = payloadKey(routine.id, first.run.id);
    await f.queue.drain("routines");
    expect((await f.service.getRun!(routine.id, first.run.id))?.status).toBe("awaiting_approval");
    expect(await f.objects.head(firstKey)).not.toBeNull();

    // Sweep must spare awaiting_approval runs even past the upload claim TTL.
    now += PAYLOAD_UPLOAD_CLAIM_TTL_MS + 60_000;
    await sweepPayloads(f.ctx);
    expect(await f.objects.head(firstKey)).not.toBeNull();

    await f.service.failPausedRun!(routine.id, first.run.id, { generation: 1, error: "Approval expired." });
    expect(await f.objects.head(firstKey)).toBeNull();

    // Case 2: pause -> resume -> succeed deletes payload.
    f.runner.mockResolvedValueOnce({
      conversationId: "conv-pause-2",
      messageId: "msg-pause-2",
      text: "",
      pendingApproval: {
        messageId: "msg-pause-2",
        requestedAt: now,
        expiresAt: now + 3_600_000,
        generation: 1,
        requests: [{ toolCallId: "tc-2", approvalId: "ap-2", approvalHash: "h2", toolName: "exec", summary: "Run cmd" }],
      },
    });
    const second = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:pause-ok", payload: largePayload("Q") });
    const secondKey = payloadKey(routine.id, second.run.id);
    await f.queue.drain("routines");
    expect(await f.objects.head(secondKey)).not.toBeNull();

    expect(
      await f.service.resumeRun!(routine.id, second.run.id, {
        generation: 1,
        conversationId: "conv-pause-2",
        messageId: "msg-pause-2",
      }),
    ).toBe("dispatched");
    await f.queue.drain("routines");
    expect((await f.service.waitFor(routine.id, second.run.id)).status).toBe("succeeded");
    expect(await f.objects.head(secondKey)).toBeNull();
  });

  it("does not fail a completed run when eager payload deletion fails, and the sweep removes it later", async () => {
    const f = await fixture();
    const routine = await f.create();
    const deleteSpy = vi.spyOn(f.objects, "delete").mockRejectedValueOnce(new Error("Object store timeout"));
    const { run } = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:del-fail", payload: largePayload("E") });
    const key = payloadKey(routine.id, run.id);

    await f.queue.drain("routines");
    expect((await f.service.waitFor(routine.id, run.id)).status).toBe("succeeded");
    expect(deleteSpy).toHaveBeenCalledWith(key);
    // Left behind because eager delete failed.
    expect(await f.objects.head(key)).not.toBeNull();

    // Sweep cleans up the terminal run's leftover payload immediately.
    const result = await sweepPayloads(f.ctx);
    expect(result).toMatchObject({ scanned: 1, deleted: 1, kept: 0, errors: 0, hasMore: false });
    expect(await f.objects.head(key)).toBeNull();
  });
});

describe("upload claim ownership races and scale regressions", () => {
  it("never publishes a queued run referencing a deleted payload when submit stalls past claim TTL and sweep runs", async () => {
    const f = await fixture();
    const routine = await f.create();
    const pk = keys.routineRuns(routine.id);
    const payload = largePayload("S");

    // Pause submit() right after objects.put() and right before the reservation docs.transact().
    const enteredTransact = deferred<void>();
    const releaseTransact = deferred<void>();
    const origTransact = f.docs.transact.bind(f.docs);
    vi.spyOn(f.docs, "transact").mockImplementationOnce(async (txPk, ops) => {
      enteredTransact.resolve();
      await releaseTransact.promise;
      return origTransact(txPk, ops);
    });

    const stalledSubmit = f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:stalled-15m", payload });
    await enteredTransact.promise;

    // Upload claim and tracked payload both exist while submit is stalled.
    const [uploadedKey] = await f.listKeys();
    expect(uploadedKey).toBeDefined();
    const parsed = parsePayloadKey(uploadedKey!)!;
    const claim = await f.docs.get<PayloadOwnerDoc>(pk, payloadOwnerKey(parsed.runId));
    expect(claim?.data).toEqual({ state: "uploading", key: uploadedKey });
    expect((await f.objects.head(uploadedKey!))?.metadata).toEqual(PAYLOAD_OBJECT_METADATA);

    // Just before claim expiry (14m59s): sweep MUST preserve the in-flight upload.
    now += PAYLOAD_UPLOAD_CLAIM_TTL_MS - 1_000;
    expect(await sweepPayloads(f.ctx, { intervalMs: 0 })).toMatchObject({ scanned: 1, deleted: 0, kept: 1, errors: 0 });
    expect(await f.objects.head(uploadedKey!)).not.toBeNull();

    // Past claim expiry (15m01s): claim has expired, so sweep reclaims the tracked object.
    now += 2_000;
    expect(await sweepPayloads(f.ctx, { intervalMs: 0 })).toMatchObject({ scanned: 1, deleted: 1, kept: 0, errors: 0 });
    expect(await f.objects.head(uploadedKey!)).toBeNull();

    // Unblock stalled submit(): its atomic reservation check on payload#<runId> MUST fail!
    releaseTransact.resolve();
    await expect(stalledSubmit).rejects.toBeInstanceOf(ConditionFailedError);

    // No run, pending reservation, dedupe marker, or queued job may exist for the expired claim.
    expect((await f.docs.query(pk, { prefix: "run#" })).items).toHaveLength(0);
    expect((await f.docs.query(pk, { prefix: "pending#" })).items).toHaveLength(0);
    expect((await f.docs.query(pk, { prefix: "dedupe#" })).items).toHaveLength(0);
    expect(await f.queue.get("routines", parsed.runId)).toBeNull();

    // A fresh retry with the same dedupeKey succeeds cleanly and runs with the full payload.
    const retried = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:stalled-15m", payload });
    expect(retried.created).toBe(true);
    await f.queue.drain("routines");
    expect((await f.service.waitFor(routine.id, retried.run.id)).status).toBe("succeeded");
    expect(f.runner).toHaveBeenCalledTimes(1);
    expect(f.runner.mock.calls[0]![0].prompt).toBe(`Review ${payload.name}`);
    expect(await f.listKeys()).toEqual([]);
  });

  it("rejects an expired upload claim and cleans up its object even if sweep has not run yet", async () => {
    const f = await fixture();
    const routine = await f.create();
    const pk = keys.routineRuns(routine.id);

    const enteredTransact = deferred<void>();
    const releaseTransact = deferred<void>();
    const origTransact = f.docs.transact.bind(f.docs);
    vi.spyOn(f.docs, "transact").mockImplementationOnce(async (txPk, ops) => {
      enteredTransact.resolve();
      await releaseTransact.promise;
      return origTransact(txPk, ops);
    });

    const stalledSubmit = f.service.trigger(routine.id, {
      trigger: "webhook",
      dedupeKey: "dlv:expired-no-sweep",
      payload: largePayload("X"),
    });
    await enteredTransact.promise;

    // Advance past claim TTL WITHOUT running sweepPayloads().
    now += PAYLOAD_UPLOAD_CLAIM_TTL_MS + 1_000;
    releaseTransact.resolve();

    await expect(stalledSubmit).rejects.toBeInstanceOf(ConditionFailedError);
    expect((await f.docs.query(pk, { prefix: "run#" })).items).toHaveLength(0);
    expect((await f.docs.query(pk, { prefix: "pending#" })).items).toHaveLength(0);
    expect(await f.listKeys()).toEqual([]);
  });

  it("preserves dedupe when a stalled submit wakes up past claim TTL after a concurrent retry won", async () => {
    const f = await fixture();
    const routine = await f.create();
    const payload = largePayload("D");

    const enteredTransact = deferred<void>();
    const releaseTransact = deferred<void>();
    const origTransact = f.docs.transact.bind(f.docs);
    vi.spyOn(f.docs, "transact").mockImplementationOnce(async (txPk, ops) => {
      enteredTransact.resolve();
      await releaseTransact.promise;
      return origTransact(txPk, ops);
    });

    const stalled = f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:stalled-dedupe", payload });
    await enteredTransact.promise;
    const [stalledKey] = await f.listKeys();

    // Concurrent caller wins the same dedupeKey cleanly before stalled wakes up.
    now += 60_000;
    const winner = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:stalled-dedupe", payload });
    expect(winner.created).toBe(true);
    const winnerKey = payloadKey(routine.id, winner.run.id);
    expect(winnerKey).not.toBe(stalledKey);

    // Advance past stalled's upload claim TTL and sweep: stalled's orphan is deleted, winner's payload stays intact.
    now += PAYLOAD_UPLOAD_CLAIM_TTL_MS;
    expect(await sweepPayloads(f.ctx, { intervalMs: 0 })).toMatchObject({ scanned: 2, deleted: 1, kept: 1, errors: 0 });
    expect(await f.objects.head(stalledKey!)).toBeNull();
    expect(await f.objects.head(winnerKey)).not.toBeNull();

    // Stalled caller wakes up: recovers winner's run with created: false and never touches winner's payload.
    releaseTransact.resolve();
    const recovered = await stalled;
    expect(recovered).toMatchObject({ created: false, run: { id: winner.run.id } });

    await f.queue.drain("routines");
    expect((await f.service.waitFor(routine.id, winner.run.id)).status).toBe("succeeded");
    expect(f.runner).toHaveBeenCalledTimes(1);
    expect(f.runner.mock.calls[0]![0].prompt).toBe(`Review ${payload.name}`);
    expect(await f.listKeys()).toEqual([]);
  });

  it("reclaims orphans without scanning pending# even when a routine has >1000 live pending reservations", async () => {
    const f = await fixture();
    const routine = await f.create();
    const pk = keys.routineRuns(routine.id);

    const pendingCount = 1_200;
    const orphanCount = 5;
    const pendingKeys = new Set<string>();
    const orphanKeys = new Set<string>();

    // Seed 1,200 live unadmitted pending# reservations with per-run payload#<runId> ownership docs.
    for (let i = 0; i < pendingCount; i++) {
      const suffix = String(i).padStart(16, "0");
      const runId = runIdAt(now, suffix);
      const key = payloadKey(routine.id, runId);
      const reservationId = `pending#${String(i).padStart(64, "0")}`;
      pendingKeys.add(key);
      await f.objects.put(key, Buffer.from("{}"), {
        contentType: "application/json",
        metadata: PAYLOAD_OBJECT_METADATA,
      });
      await f.docs.put<StoredRun>(
        pk,
        reservationId,
        {
          id: runId,
          routineId: routine.id,
          botId: "bot",
          status: "queued",
          trigger: "webhook",
          dedupeKey: `pending:${i}`,
          queuedAt: now,
          name: routine.name,
          prompt: routine.prompt,
          payloadKey: key,
        },
        { expiresAt: now + RUN_RETENTION_MS },
      );
      await f.docs.put<PayloadOwnerDoc>(
        pk,
        payloadOwnerKey(runId),
        { state: "reserved", key, reservationId },
        { expiresAt: now + RUN_RETENTION_MS },
      );
    }

    // Seed 5 tracked orphaned uploads in the SAME routine partition whose upload claims have expired.
    for (let i = 0; i < orphanCount; i++) {
      const suffix = `z${String(i).padStart(15, "0")}`;
      const runId = runIdAt(now, suffix);
      const key = payloadKey(routine.id, runId);
      orphanKeys.add(key);
      await f.objects.put(key, Buffer.from("{}"), {
        contentType: "application/json",
        metadata: PAYLOAD_OBJECT_METADATA,
      });
      await f.docs.put<PayloadOwnerDoc>(
        pk,
        payloadOwnerKey(runId),
        { state: "uploading", key },
        { expiresAt: now + PAYLOAD_UPLOAD_CLAIM_TTL_MS },
      );
    }

    // Move past the upload claim TTL (still far under the 90-day reservation TTL).
    now += PAYLOAD_UPLOAD_CLAIM_TTL_MS + 60_000;

    // Sweep in bounded pages and verify docs.query() is NEVER called (no pending# partition scan).
    const querySpy = vi.spyOn(f.docs, "query");
    let totalScanned = 0;
    let totalDeleted = 0;
    let totalKept = 0;
    let totalErrors = 0;
    let passes = 0;
    for (;;) {
      const res = await sweepPayloads(f.ctx, { limit: 250, intervalMs: 0 });
      passes++;
      totalScanned += res.scanned;
      totalDeleted += res.deleted;
      totalKept += res.kept;
      totalErrors += res.errors;
      if (!res.hasMore) break;
      expect(passes).toBeLessThan(20);
    }

    expect(querySpy).not.toHaveBeenCalled();
    expect(totalScanned).toBe(pendingCount + orphanCount);
    expect(totalDeleted).toBe(orphanCount);
    expect(totalKept).toBe(pendingCount);
    expect(totalErrors).toBe(0);

    for (const key of orphanKeys) expect(await f.objects.head(key)).toBeNull();
    const remaining = await f.listKeys();
    expect(remaining).toHaveLength(pendingCount);
    for (const key of remaining) expect(pendingKeys.has(key)).toBe(true);
  });

  it("handles non-condition docs.transact failures safely whether the transaction aborted or committed ambiguously", async () => {
    const f = await fixture();
    const routine = await f.create();

    // Case 1: real abort -> submit releases upload claim at version 1 and eagerly deletes its payload.
    vi.spyOn(f.docs, "transact").mockRejectedValueOnce(new Error("Transient write failure"));
    await expect(
      f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:tx-abort", payload: largePayload("A") }),
    ).rejects.toThrow("Transient write failure");
    expect(await f.listKeys()).toEqual([]);

    // Case 2: real abort + claim release also fails (DB still down) -> object protected until 15m claim TTL, then reaped.
    vi.spyOn(f.docs, "transact").mockRejectedValueOnce(new Error("DB outage"));
    vi.spyOn(f.docs, "delete").mockRejectedValueOnce(new Error("DB outage on delete"));
    await expect(
      f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:tx-outage", payload: largePayload("B") }),
    ).rejects.toThrow("DB outage");
    const [outageKey] = await f.listKeys();
    expect(outageKey).toBeDefined();

    now += PAYLOAD_UPLOAD_CLAIM_TTL_MS - 1_000;
    expect(await sweepPayloads(f.ctx, { intervalMs: 0 })).toMatchObject({ scanned: 1, deleted: 0, kept: 1 });
    now += 2_000;
    expect(await sweepPayloads(f.ctx, { intervalMs: 0 })).toMatchObject({ scanned: 1, deleted: 1, kept: 0 });
    expect(await f.objects.head(outageKey!)).toBeNull();

    // Case 3: ambiguous timeout AFTER commit -> claim moved to version 2 (reserved), so submit MUST NOT delete payload.
    const ambiguousPayload = largePayload("C");
    const origTransact = f.docs.transact.bind(f.docs);
    vi.spyOn(f.docs, "transact").mockImplementationOnce(async (txPk, ops) => {
      await origTransact(txPk, ops);
      throw new Error("Network timeout after commit");
    });
    await expect(
      f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:tx-ambiguous", payload: ambiguousPayload }),
    ).rejects.toThrow("Network timeout after commit");
    const [committedKey] = await f.listKeys();
    expect(committedKey).toBeDefined();

    // Even well past 15m, the reserved ownership doc protects the committed payload.
    now += PAYLOAD_UPLOAD_CLAIM_TTL_MS + 3_600_000;
    expect(await sweepPayloads(f.ctx, { intervalMs: 0 })).toMatchObject({ scanned: 1, deleted: 0, kept: 1 });
    expect(await f.objects.head(committedKey!)).not.toBeNull();

    // Caller retry recovers the committed reservation and executes with the original payload.
    const retried = await f.service.trigger(routine.id, {
      trigger: "webhook",
      dedupeKey: "dlv:tx-ambiguous",
      payload: largePayload("REPLACEMENT"),
    });
    await f.queue.drain("routines");
    expect((await f.service.waitFor(routine.id, retried.run.id)).status).toBe("succeeded");
    expect(f.runner.mock.calls[0]![0].prompt).toBe(`Review ${ambiguousPayload.name}`);
    expect(await f.listKeys()).toEqual([]);
  });

  it("preserves a payload if admit() atomically commits pending# -> run# and deletes payload# mid-sweep", async () => {
    const f = await fixture();
    const routine = await f.create();

    vi.spyOn(f.queue, "enqueue").mockRejectedValueOnce(new Error("Queue down"));
    await expect(
      f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:admit-race", payload: largePayload("C") }),
    ).rejects.toThrow("Queue down");
    const [key] = await f.listKeys();
    const parsed = parsePayloadKey(key!)!;

    now += PAYLOAD_UPLOAD_CLAIM_TTL_MS + 60_000;

    // Right before sweep reads payload#<runId> (after it already saw run#<runId> === null),
    // admit the pending reservation so payload#<runId> is deleted and run#<runId> is created atomically.
    const origGet = f.docs.get.bind(f.docs);
    let triggeredAdmit = false;
    vi.spyOn(f.docs, "get").mockImplementation(async (pk, sk) => {
      if (!triggeredAdmit && pk === keys.routineRuns(routine.id) && sk === payloadOwnerKey(parsed.runId)) {
        triggeredAdmit = true;
        await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:admit-race", payload: largePayload("C") });
      }
      return origGet(pk, sk);
    });

    const res = await sweepPayloads(f.ctx, { intervalMs: 0 });
    expect(triggeredAdmit).toBe(true);
    expect(res).toMatchObject({ scanned: 1, deleted: 0, kept: 1, errors: 0 });
    expect(await f.objects.head(key!)).not.toBeNull();
  });

  it("falls back to objects.head() on S3-style list() responses without metadata and skips head() past 90d", async () => {
    const f = await fixture();
    const trackedOrphan = payloadKey("rtn_s3", runIdAt(now, "0000000000000001"));
    const legacyRecent = payloadKey("rtn_s3", runIdAt(now, "0000000000000002"));
    const legacyExpired = payloadKey("rtn_s3", runIdAt(now - RUN_RETENTION_MS - 60_000, "0000000000000003"));

    await f.objects.put(trackedOrphan, Buffer.from("{}"), {
      contentType: "application/json",
      metadata: PAYLOAD_OBJECT_METADATA,
    });
    await f.objects.put(legacyRecent, Buffer.from("{}"), { contentType: "application/json" });
    await f.objects.put(legacyExpired, Buffer.from("{}"), { contentType: "application/json" });

    // Strip metadata from list() results to simulate S3 ListObjectsV2.
    const origList = f.ctx.objects.list.bind(f.ctx.objects);
    vi.spyOn(f.ctx.objects, "list").mockImplementation(async (prefix, opts) => {
      const page = await origList(prefix, opts);
      return {
        ...page,
        items: page.items.map(({ key, size, etag, updatedAt }) => ({ key, size, etag, updatedAt })),
      };
    });
    const headSpy = vi.spyOn(f.ctx.objects, "head");

    const res = await sweepPayloads(f.ctx, { intervalMs: 0 });
    expect(res).toEqual({ scanned: 3, deleted: 2, kept: 1, errors: 0, hasMore: false });
    // head() called only for the two < 90d objects, not for legacyExpired which is already past 90d.
    expect(headSpy).toHaveBeenCalledTimes(2);
    expect(headSpy).not.toHaveBeenCalledWith(legacyExpired);
    expect(await f.objects.head(trackedOrphan)).toBeNull();
    expect(await f.objects.head(legacyExpired)).toBeNull();
    expect(await f.objects.head(legacyRecent)).not.toBeNull();
  });
});

describe("90-day TTL, pending reservations, dedupe, and untracked legacy objects", () => {
  it("reclaims payloads that outlive the 90-day run TTL while preserving live runs within TTL", async () => {
    const f = await fixture();
    const routine = await f.create();
    // Pause the background worker loop so queued runs stay live until inspected.
    vi.spyOn(f.queue, "process").mockReturnValue({ async stop() {} });
    const { run: oldRun } = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:old", payload: largePayload("O") });
    const oldKey = payloadKey(routine.id, oldRun.id);

    // Just before 90-day TTL: run doc is still live and queued, so sweep preserves its payload.
    now += RUN_RETENTION_MS - 1_000;
    const before = await sweepPayloads(f.ctx);
    expect(before).toMatchObject({ scanned: 1, deleted: 0, kept: 1 });
    expect(await f.objects.head(oldKey)).not.toBeNull();

    // Queue a fresh run right before the old one expires.
    const { run: freshRun } = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:fresh", payload: largePayload("N") });
    const freshKey = payloadKey(routine.id, freshRun.id);

    // Move past the 90-day TTL of oldRun (and past sweep cooldown).
    now += PAYLOAD_SWEEP_INTERVAL_MS + 1_000;
    expect(await f.docs.get(keys.routineRuns(routine.id), keys.routineRun(oldRun.id))).toBeNull();

    const after = await sweepPayloads(f.ctx);
    expect(after).toMatchObject({ scanned: 2, deleted: 1, kept: 1, errors: 0 });
    expect(await f.objects.head(oldKey)).toBeNull();
    expect(await f.objects.head(freshKey)).not.toBeNull();
  });

  it("preserves payloads referenced by unadmitted pending# reservations through 90-day TTL and reclaims after expiry", async () => {
    const f = await fixture();
    const routine = await f.create();
    const payload = largePayload("R");

    // Interrupt enqueue after reservation transaction commits.
    vi.spyOn(f.queue, "enqueue").mockRejectedValueOnce(new Error("Queue temporarily down"));
    await expect(
      f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:pending-retry", payload }),
    ).rejects.toThrow("Queue temporarily down");

    const [key] = await f.listKeys();
    expect(key).toBeDefined();

    // 2 hours later (well past upload claim TTL): reserved payload#<runId> protects it through 90-day TTL.
    now += 2 * 3_600_000;
    expect(await sweepPayloads(f.ctx, { intervalMs: 0 })).toMatchObject({ scanned: 1, deleted: 0, kept: 1 });
    expect(await f.objects.head(key!)).not.toBeNull();

    // Delayed caller retry recovers the original large payload and deletes it upon completion.
    const retried = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:pending-retry", payload: largePayload("X") });
    await f.queue.drain("routines");
    expect((await f.service.waitFor(routine.id, retried.run.id)).status).toBe("succeeded");
    expect(f.runner.mock.calls[0]![0].prompt).toBe(`Review ${payload.name}`);
    expect(await f.objects.head(key!)).toBeNull();

    // Abandoned pending# reservation that is never retried expires at 90 days along with its payload#<runId> doc.
    vi.spyOn(f.queue, "enqueue").mockRejectedValueOnce(new Error("Queue down forever"));
    await expect(
      f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:abandoned", payload: largePayload("U") }),
    ).rejects.toThrow("Queue down forever");
    const [abandonedKey] = await f.listKeys();
    expect(abandonedKey).toBeDefined();

    now += RUN_RETENTION_MS + 1_000;
    expect(await sweepPayloads(f.ctx, { intervalMs: 0 })).toMatchObject({ scanned: 1, deleted: 1, kept: 0 });
    expect(await f.objects.head(abandonedKey!)).toBeNull();
  });

  it("handles duplicate reservation delete failure without breaking dedupe recovery and sweeps leaked candidate immediately", async () => {
    const f = await fixture();
    const routine = await f.create();
    const first = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:dup", payload: largePayload("1") });

    // Force a race where `existing()` misses once so the second submit writes a candidate payload and hits ConditionFailedError.
    const origGet = f.docs.get.bind(f.docs);
    let hideDedupeOnce = true;
    vi.spyOn(f.docs, "get").mockImplementation(async (pk, sk) => {
      if (hideDedupeOnce && sk.startsWith("dedupe#")) {
        hideDedupeOnce = false;
        return null;
      }
      return origGet(pk, sk);
    });
    vi.spyOn(f.objects, "delete").mockRejectedValueOnce(new Error("Delete failed"));

    const second = await f.service.trigger(routine.id, { trigger: "webhook", dedupeKey: "dlv:dup", payload: largePayload("2") });
    expect(second).toMatchObject({ created: false, run: { id: first.run.id } });
    // Two payloads now exist: the live run's and the leaked duplicate candidate's.
    expect(await f.listKeys()).toHaveLength(2);

    // Because the duplicate's upload claim was released, the sweep removes the leaked candidate immediately while keeping first's payload.
    expect(await sweepPayloads(f.ctx, { intervalMs: 0 })).toMatchObject({ scanned: 2, deleted: 1, kept: 1 });
    expect(await f.listKeys()).toEqual([payloadKey(routine.id, first.run.id)]);
  });

  it("handles untracked legacy objects conservatively (90d age, bucket migration, clock step-back, legacy pending#, deleted routines)", async () => {
    const f = await fixture();
    const routine = await f.create();
    const pk = keys.routineRuns("rtn_legacy");
    const putLegacy = (key: string) => f.objects.put(key, Buffer.from('{"ok":true}'), { contentType: "application/json" });

    // 1. Legacy non-ULID run ids written at `now`:
    const legacyUnreferenced = payloadKey("rtn_legacy", "legacy-expired");
    const legacyLive = payloadKey("rtn_legacy", "legacy-live");
    const legacyDone = payloadKey("rtn_legacy", "legacy-done");
    const answerObj = `routines/${routine.id}/${newId("run", now)}/answer.json`;
    const strayObj = "routines/misc/notes.txt";
    const tooLongKey = `routines/${"x".repeat(520)}/run_1/payload.json`;

    await putLegacy(legacyUnreferenced);
    await putLegacy(legacyLive);
    await putLegacy(legacyDone);
    await putLegacy(answerObj);
    await putLegacy(strayObj);
    await putLegacy(tooLongKey);

    await f.docs.put<StoredRun>(pk, keys.routineRun("legacy-live"), {
      id: "legacy-live", routineId: "rtn_legacy", botId: "bot", status: "queued", trigger: "webhook",
      dedupeKey: "legacy:live", queuedAt: now, name: "Legacy", prompt: "Go", payloadKey: legacyLive,
    });
    await f.docs.put<StoredRun>(pk, keys.routineRun("legacy-done"), {
      id: "legacy-done", routineId: "rtn_legacy", botId: "bot", status: "succeeded", trigger: "webhook",
      dedupeKey: "legacy:done", queuedAt: now, finishedAt: now, name: "Legacy", prompt: "Go", payloadKey: legacyDone,
    });

    // 2. Legacy unadmitted pending# reservation (no payload#<runId> doc, no object metadata).
    const legacyPendingRunId = runIdAt(now, "0000000000000099");
    const legacyPendingKey = payloadKey(routine.id, legacyPendingRunId);
    const legacyPendingPayload = largePayload("L");
    await f.objects.put(legacyPendingKey, Buffer.from(JSON.stringify(legacyPendingPayload)), { contentType: "application/json" });
    const legacyDedupe = "dlv:legacy-pending";
    const { createHash } = await import("node:crypto");
    const legacyResId = `pending#${createHash("sha256").update(legacyDedupe).digest("hex")}`;
    await f.docs.put<StoredRun>(
      keys.routineRuns(routine.id),
      legacyResId,
      {
        id: legacyPendingRunId, routineId: routine.id, botId: "bot", status: "queued", trigger: "webhook",
        dedupeKey: legacyDedupe, queuedAt: now, name: routine.name, prompt: routine.prompt, payloadKey: legacyPendingKey,
      },
      { expiresAt: now + RUN_RETENTION_MS },
    );

    // 3. Deleted routine with a leftover terminal payload.
    const delRoutine = await f.create({ name: "To Delete" });
    const delRunId = newId("run", now);
    const delPayloadKey = payloadKey(delRoutine.id, delRunId);
    await putLegacy(delPayloadKey);
    await f.docs.put<StoredRun>(keys.routineRuns(delRoutine.id), keys.routineRun(delRunId), {
      id: delRunId, routineId: delRoutine.id, botId: "bot", status: "failed", trigger: "webhook",
      dedupeKey: "del:1", queuedAt: now, finishedAt: now, name: "To Delete", prompt: "Go", payloadKey: delPayloadKey,
    });
    expect((await f.app.app.request(`/api/routines/${delRoutine.id}`, { method: "DELETE" })).status).toBe(200);

    // 4. Bucket-migrated legacy ULID object (>90d runId time, fresh updatedAt = now).
    const migratedKey = payloadKey("rtn_migrated", runIdAt(now - RUN_RETENTION_MS - 60_000, "0000000000000007"));
    await putLegacy(migratedKey);

    // 5. Future-latched legacy ULID object (runId 200 days ahead of stepped-back clock).
    const futureLatchedKey = payloadKey("rtn_stepback", runIdAt(now + 200 * 86_400_000, "0000000000000008"));
    await putLegacy(futureLatchedKey);

    // Pass 1 (at T0): terminal legacyDone, terminal delPayloadKey, and >90d migratedKey are deleted immediately;
    // all <90d untracked legacy objects (including legacyPendingKey, legacyUnreferenced, futureLatchedKey) are kept.
    const pass1 = await sweepPayloads(f.ctx, { intervalMs: 0 });
    expect(pass1).toMatchObject({ deleted: 3, errors: 0 });
    expect(await f.objects.head(legacyDone)).toBeNull();
    expect(await f.objects.head(delPayloadKey)).toBeNull();
    expect(await f.objects.head(migratedKey)).toBeNull();
    expect(await f.objects.head(legacyUnreferenced)).not.toBeNull();
    expect(await f.objects.head(legacyPendingKey)).not.toBeNull();
    expect(await f.objects.head(futureLatchedKey)).not.toBeNull();
    expect(await f.objects.head(legacyLive)).not.toBeNull();

    // Still < 90d (89 days later): legacyPendingKey is still protected and admits cleanly on retry!
    now += RUN_RETENTION_MS - 86_400_000;
    expect(await sweepPayloads(f.ctx, { intervalMs: 0 })).toMatchObject({ deleted: 0, errors: 0 });
    expect(await f.objects.head(legacyPendingKey)).not.toBeNull();
    const admittedLegacy = await f.service.trigger(routine.id, {
      trigger: "webhook",
      dedupeKey: legacyDedupe,
      payload: largePayload("IGNORED"),
    });
    expect(admittedLegacy.run.id).toBe(legacyPendingRunId);
    await f.queue.drain("routines");
    expect((await f.service.waitFor(routine.id, legacyPendingRunId)).status).toBe("succeeded");
    expect(f.runner.mock.calls[0]![0].prompt).toBe(`Review ${legacyPendingPayload.name}`);
    expect(await f.objects.head(legacyPendingKey)).toBeNull();

    // Past 90d: legacyUnreferenced and futureLatchedKey (falling back to updatedAt) are reclaimed;
    // legacyLive (no expiresAt, still queued) and non-payload objects remain untouched.
    now += 86_400_000 + 1_000;
    const pass3 = await sweepPayloads(f.ctx, { intervalMs: 0 });
    expect(pass3).toMatchObject({ deleted: 2, errors: 0 });
    expect(await f.objects.head(legacyUnreferenced)).toBeNull();
    expect(await f.objects.head(futureLatchedKey)).toBeNull();
    expect(await f.objects.head(legacyLive)).not.toBeNull();
    expect(await f.objects.head(answerObj)).not.toBeNull();
    expect(await f.objects.head(strayObj)).not.toBeNull();
    expect(await f.objects.head(tooLongKey)).not.toBeNull();
  });
});

describe("bounded cleanup with forward progress, concurrency, and fault resilience", () => {
  it("makes bounded forward progress past live head objects, persists cursor across restarts, and wraps around", async () => {
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const f = await fixture(docs, objects);

    // 5 live objects sort alphabetically before 3 expired/orphaned tracked objects.
    const liveKeys: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const runId = newId("run", now);
      const key = payloadKey(`rtn_a${i}`, runId);
      liveKeys.push(key);
      await objects.put(key, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });
      await docs.put<StoredRun>(keys.routineRuns(`rtn_a${i}`), keys.routineRun(runId), {
        id: runId, routineId: `rtn_a${i}`, botId: "bot", status: "queued", trigger: "webhook",
        dedupeKey: `live:${i}`, queuedAt: now, name: "Live", prompt: "Go", payloadKey: key,
      });
    }
    for (let i = 1; i <= 3; i++) {
      const runId = newId("run", now);
      const key = payloadKey(`rtn_z${i}`, runId);
      await objects.put(key, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });
    }

    // Pass 1 (limit 2): scans only the first 2 live objects and persists cursor.
    const p1 = await sweepPayloads(f.ctx, { limit: 2 });
    expect(p1).toEqual({ scanned: 2, deleted: 0, kept: 2, errors: 0, hasMore: true });
    expect((await docs.get<{ cursor?: string }>(keys.workspace, PAYLOAD_SWEEP_KEY))?.data.cursor).toBeTruthy();

    // Pass 2 (limit 2): scans live #3 and #4.
    const p2 = await sweepPayloads(f.ctx, { limit: 2 });
    expect(p2).toEqual({ scanned: 2, deleted: 0, kept: 2, errors: 0, hasMore: true });

    // Simulate a server restart: a new process on the same stores resumes from the persisted cursor.
    await f.app.close();
    const restarted = await fixture(docs, objects);

    // Pass 3 (limit 2): scans live #5 and orphan #1.
    const p3 = await sweepPayloads(restarted.ctx, { limit: 2 });
    expect(p3).toEqual({ scanned: 2, deleted: 1, kept: 1, errors: 0, hasMore: true });

    // Pass 4 (limit 2): scans orphan #2 and #3, finishes full scan and clears cursor.
    const p4 = await sweepPayloads(restarted.ctx, { limit: 2 });
    expect(p4).toEqual({ scanned: 2, deleted: 2, kept: 0, errors: 0, hasMore: false });
    expect((await docs.get<{ cursor?: string }>(keys.workspace, PAYLOAD_SWEEP_KEY))?.data.cursor).toBeUndefined();

    expect(await restarted.listKeys()).toEqual(liveKeys);

    // Cooldown skips immediate re-scans until intervalMs passes.
    expect(await sweepPayloads(restarted.ctx, { limit: 2 })).toMatchObject({ skipped: true, scanned: 0 });
    now += PAYLOAD_SWEEP_INTERVAL_MS;
    expect(await sweepPayloads(restarted.ctx, { limit: 2 })).toEqual({ scanned: 2, deleted: 0, kept: 2, errors: 0, hasMore: true });
  });

  it("coordinates concurrent servers via lease and recovers from stale cursors, per-item errors, and clock step-back", async () => {
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const first = await fixture(docs, objects);
    const second = await fixture(docs, objects);

    const k1 = payloadKey("rtn_1", newId("run", now));
    const k2 = payloadKey("rtn_2", newId("run", now));
    await objects.put(k1, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });
    await objects.put(k2, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });

    // Concurrent sweeps: only one server claims the lease; the other skips.
    const [r1, r2] = await Promise.all([
      sweepPayloads(first.ctx, { limit: 1 }),
      sweepPayloads(second.ctx, { limit: 1 }),
    ]);
    expect([Boolean(r1.skipped), Boolean(r2.skipped)].sort()).toEqual([false, true]);
    expect(r1.deleted + r2.deleted).toBe(1);

    // Corrupt the saved cursor to simulate an expired S3/GCS/Azure continuation token.
    const state = (await docs.get<{ until: number; cursor?: string }>(keys.workspace, PAYLOAD_SWEEP_KEY))!;
    await docs.put(keys.workspace, PAYLOAD_SWEEP_KEY, { until: now, cursor: "not-a-valid-cursor!" }, { condition: { version: state.version } });

    // Sweep recovers from the front and deletes the remaining object.
    const recovered = await sweepPayloads(first.ctx, { limit: 10 });
    expect(recovered).toEqual({ scanned: 1, deleted: 1, kept: 0, errors: 0, hasMore: false });
    expect(await first.listKeys()).toEqual([]);

    // Clock steps backwards by a day: sweep does not stay stuck waiting a full day + 1 hour.
    now -= 86_400_000;
    const k3 = payloadKey("rtn_3", newId("run", now));
    const k4 = payloadKey("rtn_4", newId("run", now));
    await objects.put(k3, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });
    await objects.put(k4, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });

    // Single-object delete error does not stop the rest of the page or stall cursor advancement.
    const origDelete = objects.delete.bind(objects);
    vi.spyOn(objects, "delete").mockImplementationOnce(async () => {
      throw new Error("Transient object delete failure");
    }).mockImplementation(origDelete);
    const partial = await sweepPayloads(first.ctx, { limit: 10 });
    expect(partial).toEqual({ scanned: 2, deleted: 1, kept: 0, errors: 1, hasMore: false });
    expect(await first.listKeys()).toEqual([k3]);

    // Real list outage (fails even without cursor) surfaces as an error without corrupting state.
    now += PAYLOAD_SWEEP_INTERVAL_MS;
    vi.spyOn(objects, "list").mockRejectedValue(new StorageError("aws_error", "S3 unavailable"));
    await expect(sweepPayloads(first.ctx)).rejects.toThrow("S3 unavailable");
  });

  it("retains the pagination cursor on transient cloud list errors and resets only on invalid_cursor", async () => {
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    const f = await fixture(docs, objects);

    // 2 live objects at the head followed by 2 orphaned tracked objects at the tail.
    for (let i = 1; i <= 2; i++) {
      const runId = newId("run", now);
      const key = payloadKey(`rtn_a${i}`, runId);
      await objects.put(key, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });
      await docs.put<StoredRun>(keys.routineRuns(`rtn_a${i}`), keys.routineRun(runId), {
        id: runId, routineId: `rtn_a${i}`, botId: "bot", status: "queued", trigger: "webhook",
        dedupeKey: `live:${i}`, queuedAt: now, name: "Live", prompt: "Go", payloadKey: key,
      });
    }
    const orphanKeys: string[] = [];
    for (let i = 1; i <= 2; i++) {
      const runId = newId("run", now);
      const key = payloadKey(`rtn_z${i}`, runId);
      orphanKeys.push(key);
      await objects.put(key, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });
    }

    // Pass 1 scans the 2 live head objects and saves a cursor pointing to the tail page.
    expect(await sweepPayloads(f.ctx, { limit: 2 })).toEqual({ scanned: 2, deleted: 0, kept: 2, errors: 0, hasMore: true });
    const savedBefore = (await docs.get<{ until: number; cursor?: string }>(keys.workspace, PAYLOAD_SWEEP_KEY))!.data.cursor;
    expect(savedBefore).toBeTruthy();

    // Transient cloud list errors must NOT retry without cursor or reset the saved pagination position.
    const origList = objects.list.bind(objects);
    for (const err of [
      new StorageError("aws_error", "Could not list S3 objects (HTTP 503)."),
      new StorageError("storage_error", "The Cloud Storage listing operation failed."),
      new StorageError("azure_error", "Azure could not list the blobs (HTTP 503)."),
      new StorageError("throttled", "Azure could not list the blobs (HTTP 429)."),
    ]) {
      const listSpy = vi.spyOn(objects, "list").mockRejectedValueOnce(err).mockImplementation(origList);
      await expect(sweepPayloads(f.ctx, { limit: 2 })).rejects.toBe(err);
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(listSpy).toHaveBeenCalledWith("routines/", { limit: 2, cursor: savedBefore });
      expect((await docs.get<{ cursor?: string }>(keys.workspace, PAYLOAD_SWEEP_KEY))?.data.cursor).toBe(savedBefore);
      listSpy.mockRestore();
      now += PAYLOAD_SWEEP_LEASE_MS;
    }

    // Once the transient outage ends, the next pass resumes from savedBefore and cleans the tail page.
    expect(await sweepPayloads(f.ctx, { limit: 2 })).toEqual({ scanned: 2, deleted: 2, kept: 0, errors: 0, hasMore: false });
    for (const key of orphanKeys) expect(await objects.head(key)).toBeNull();

    // A positive invalid_cursor error from a cloud provider DOES reset to the front once and succeed.
    now += PAYLOAD_SWEEP_INTERVAL_MS;
    const orphanAfter = payloadKey("rtn_z3", newId("run", now));
    await objects.put(orphanAfter, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });
    const state = (await docs.get<{ until: number; cursor?: string }>(keys.workspace, PAYLOAD_SWEEP_KEY))!;
    await docs.put(keys.workspace, PAYLOAD_SWEEP_KEY, { until: now, cursor: "ZXhwaXJlZA" }, { condition: { version: state.version } });

    const invalidSpy = vi
      .spyOn(objects, "list")
      .mockRejectedValueOnce(new StorageError("invalid_cursor", "The S3 listing cursor is invalid or expired."))
      .mockImplementation(origList);
    expect(await sweepPayloads(f.ctx, { limit: 10 })).toEqual({ scanned: 3, deleted: 1, kept: 2, errors: 0, hasMore: false });
    expect(invalidSpy).toHaveBeenCalledTimes(2);
    expect(invalidSpy).toHaveBeenNthCalledWith(1, "routines/", { limit: 10, cursor: "ZXhwaXJlZA" });
    expect(invalidSpy).toHaveBeenNthCalledWith(2, "routines/", { limit: 10 });
    expect(await objects.head(orphanAfter)).toBeNull();
  });

  it("respects active leases and cooldowns across inter-server clock skew within margin while recovering from large step-backs", async () => {
    const docs = new MemoryDocumentStore({ now: () => now });
    const objects = new MemoryObjectStore({ now: () => now });
    let clockA = now + 30_000; // Server A is 30 seconds ahead of Server B.
    let clockB = now;

    const appA = await createTestApp({ modules: [queueModule, routines], now: () => clockA, docs, objects });
    const appB = await createTestApp({ modules: [queueModule, routines], now: () => clockB, docs, objects });
    apps.push(appA, appB);

    const k1 = payloadKey("rtn_skew_1", newId("run", now));
    await objects.put(k1, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });

    // Pause Server A mid-sweep (after claiming the lease with intervalMs=0 so until = clockA + leaseMs).
    const enteredList = deferred<void>();
    const releaseList = deferred<void>();
    const origList = objects.list.bind(objects);
    vi.spyOn(objects, "list").mockImplementationOnce(async (prefix, opts) => {
      enteredList.resolve();
      await releaseList.promise;
      return origList(prefix, opts);
    });

    const sweepA = sweepPayloads(appA.ctx, { limit: 10, intervalMs: 0, leaseMs: PAYLOAD_SWEEP_LEASE_MS });
    await enteredList.promise;

    // Server B (clock 30s behind Server A) MUST respect Server A's active lease instead of stealing it.
    expect(await sweepPayloads(appB.ctx, { limit: 10, intervalMs: 0, leaseMs: PAYLOAD_SWEEP_LEASE_MS })).toMatchObject({
      skipped: true,
      scanned: 0,
    });

    releaseList.resolve();
    expect(await sweepA).toMatchObject({ scanned: 1, deleted: 1, kept: 0, errors: 0 });

    // Server A completes a full scan with normal cooldown (until = clockA + intervalMs).
    const k2 = payloadKey("rtn_skew_2", newId("run", now));
    await objects.put(k2, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });
    clockA += 1_000;
    clockB += 1_000;
    expect(await sweepPayloads(appA.ctx, { limit: 10 })).toMatchObject({ scanned: 1, deleted: 1, hasMore: false });

    // Server B (30s behind, and even up to the full clock skew margin) MUST respect the cooldown.
    expect(await sweepPayloads(appB.ctx, { limit: 10 })).toMatchObject({ skipped: true, scanned: 0 });
    clockB = clockA - PAYLOAD_SWEEP_CLOCK_SKEW_MS;
    expect(await sweepPayloads(appB.ctx, { limit: 10 })).toMatchObject({ skipped: true, scanned: 0 });

    // A genuine clock step-back beyond the skew margin DOES allow recovery.
    const k3 = payloadKey("rtn_skew_3", newId("run", now));
    await objects.put(k3, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });
    clockB = clockA - PAYLOAD_SWEEP_CLOCK_SKEW_MS - 1_000;
    expect(await sweepPayloads(appB.ctx, { limit: 10 })).toMatchObject({ scanned: 1, deleted: 1, hasMore: false });
  });

  it("runs the background payload sweeper on its interval and stops cleanly on shutdown", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const f = await fixture();
    const expiredKey = payloadKey("rtn_bg", newId("run", now));
    await f.objects.put(expiredKey, Buffer.from("{}"), { contentType: "application/json", metadata: PAYLOAD_OBJECT_METADATA });

    await vi.advanceTimersByTimeAsync(PAYLOAD_SWEEP_LEASE_MS);
    expect(await f.objects.head(expiredKey)).toBeNull();

    await f.app.close();
  });
});
