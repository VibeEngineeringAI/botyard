import { ConditionFailedError } from "@botyard/core";
import { expect, it, vi } from "vitest";
import { CosmosDocumentStore } from "./cosmos.ts";

// A container where a competing writer creates every key between our read and our batch, once.
function racingContainer() {
  const rows = new Map<string, Record<string, unknown>>();
  let raced = false;
  return {
    rows,
    item: (id: string) => ({
      read: async () => {
        const row = rows.get(id);
        if (!row) throw Object.assign(new Error("missing"), { code: 404 });
        return { resource: row };
      },
    }),
    items: {
      query: () => ({ fetchAll: async () => ({ resources: [...rows.values()] }) }),
      batch: async (operations: { operationType: string; id?: string; resourceBody?: Record<string, unknown>; ifMatch?: string }[]) => {
        if (!raced) {
          raced = true;
          for (const op of operations) {
            const id = (op.resourceBody?.id ?? op.id) as string;
            rows.set(id, { ...op.resourceBody, id, json: "{}", version: 1, updatedAt: 0, _etag: "other" });
          }
          return { code: 207, result: operations.map((_, i) => ({ statusCode: i ? 424 : 409 })) };
        }
        for (const op of operations) {
          const id = (op.resourceBody?.id ?? op.id) as string;
          if (op.operationType === "Create" && rows.has(id)) return { code: 207, result: [{ statusCode: 409 }] };
          if (op.ifMatch && rows.get(id)?._etag !== op.ifMatch) return { code: 207, result: [{ statusCode: 412 }] };
          if (op.operationType === "Delete") rows.delete(id);
          else rows.set(id, { ...op.resourceBody, _etag: "mine" });
        }
        return { code: 200, result: operations.map(() => ({ statusCode: 200 })) };
      },
    },
  };
}

it("retries an unconditional transaction that lost a race instead of reporting a failed condition", async () => {
  const store = new CosmosDocumentStore({ endpoint: "https://localhost:1", key: "a2V5", databaseId: "d", containerId: "c" });
  const container = racingContainer();
  (store as unknown as { container: () => Promise<unknown> }).container = async () => container;
  await expect(store.transact("p", [{ type: "put", sk: "a", data: { mine: true } }])).resolves.toBeUndefined();
  expect(JSON.parse(container.rows.get(Buffer.from("a").toString("base64url"))!.json as string)).toEqual({ mine: true });
  // A conditional op that loses the same race still fails its condition.
  const other = racingContainer();
  (store as unknown as { container: () => Promise<unknown> }).container = async () => other;
  await expect(store.transact("p", [{ type: "put", sk: "b", data: {}, condition: "absent" }]))
    .rejects.toBeInstanceOf(ConditionFailedError);
  await store.close();
});

function testStore(container?: unknown) {
  const store = new CosmosDocumentStore({ endpoint: "https://localhost:1", key: "a2V5", databaseId: "d", containerId: "c", now: () => 100 });
  if (container) Object.assign(store, { container: async () => container });
  return store;
}

it("runs the real SDK partition query with one data request and no plan request", async () => {
  const store = testStore();
  try {
    const ctx = (store as unknown as { client: { clientContext: { getQueryPlan(): unknown; queryFeed(input: unknown): unknown } } }).client.clientContext;
    const plans = vi.spyOn(ctx, "getQueryPlan").mockResolvedValue({});
    const pages = vi.spyOn(ctx, "queryFeed").mockResolvedValue({ result: [], headers: {} });
    expect(await store.query("p", { limit: 200 })).toEqual({ items: [] });
    expect(pages).toHaveBeenCalledTimes(1);
    expect(pages.mock.calls[0]![0]).toMatchObject({ partitionKey: "p", options: { maxItemCount: 201 } });
    expect(plans).toHaveBeenCalledTimes(0);
  } finally { await store.close(); }
});

it("creates and updates with one call each and resets an expired version after a collision", async () => {
  const create = vi.fn().mockResolvedValue({});
  const patch = vi.fn().mockResolvedValue({ resource: { pk: "p", sk: "s", version: 2, json: "{}", updatedAt: 100 } });
  const read = vi.fn();
  const store = testStore({ item: () => ({ patch, read }), items: { create } });
  try {
    expect((await store.put("p", "s", {}, { condition: "absent" })).version).toBe(1);
    expect((await store.put("p", "s", {}, { condition: { version: 1 } })).version).toBe(2);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(patch.mock.calls[0]![0]).toMatchObject({
      condition: expect.stringContaining("c.version = 1"),
      operations: expect.arrayContaining([{ op: "incr", path: "/version", value: 1 }, { op: "remove", path: "/expiresAt" }]),
    });
    create.mockRejectedValueOnce({ code: 409 });
    expect((await store.put("p", "s", {}, { condition: "absent" })).version).toBe(1);
    expect(patch.mock.calls[1]![0]).toMatchObject({ condition: "FROM c WHERE c.expiresAt <= 100",
      operations: expect.arrayContaining([{ op: "set", path: "/version", value: 1 }]) });
    expect(read).toHaveBeenCalledTimes(0);
  } finally { await store.close(); }
});

it.each([412, 449])("bounds retries on HTTP %i and waits between write attempts", async code => {
  const patch = vi.fn().mockRejectedValue({ code });
  const store = testStore({ item: () => ({ patch }) });
  try {
    vi.useFakeTimers();
    const result = expect(store.put("p", "s", {})).rejects.toMatchObject({ code: "conflict" });
    await vi.advanceTimersByTimeAsync(0);
    expect(patch.mock.calls.length).toBeLessThan(8);
    await vi.runAllTimersAsync();
    await result;
    expect(patch).toHaveBeenCalledTimes(8);
  } finally { vi.useRealTimers(); await store.close(); }
});

it("checks live versions and TTL inside the deletion batch", async () => {
  const batch = vi.fn().mockResolvedValueOnce({ code: 200 })
    .mockResolvedValue({ code: 207, result: [{ statusCode: 412 }, { statusCode: 424 }] });
  const store = testStore({ items: { batch } });
  try {
    expect(await store.delete("p", "a", { condition: { version: 3 } })).toBe(true);
    expect(batch.mock.calls[0]![0]).toMatchObject([
      { operationType: "Patch", resourceBody: { condition: "FROM c WHERE (NOT IS_DEFINED(c.expiresAt) OR c.expiresAt > 100) AND c.version = 3" } },
      { operationType: "Delete" },
    ]);
    expect(await store.delete("p", "a")).toBe(false);
    await expect(store.delete("p", "a", { condition: "exists" })).rejects.toBeInstanceOf(ConditionFailedError);
    expect(batch).toHaveBeenCalledTimes(3);
  } finally { await store.close(); }
});

it("projects write versions in one request and checks live rows without sending their contents", async () => {
  const container = racingContainer();
  const preflight = vi.spyOn(container.items, "query");
  const batch = vi.spyOn(container.items, "batch").mockResolvedValue({ code: 200, result: [] });
  const store = testStore(container);
  try {
    await store.transact("p", [
      { type: "put", sk: "a", data: {} }, { type: "put", sk: "b", data: {} },
      { type: "check", sk: "c", condition: { version: 7 } },
    ]);
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledTimes(1);
    const check = batch.mock.calls[0]![0][2];
    expect(check).toMatchObject({ operationType: "Patch", resourceBody: {
      condition: expect.stringContaining("c.version = 7"), operations: [{ op: "set", path: "/sk", value: "c" }],
    } });
    expect(JSON.stringify(check).length).toBeLessThan(256);
  } finally { await store.close(); }
});

it("counts escaped JSON and check operation bodies before sending a 2 MiB batch", async () => {
  const container = racingContainer();
  const batch = vi.spyOn(container.items, "batch");
  const store = testStore(container);
  try {
    // Line separators occupy three UTF-8 bytes at rest and six in the SDK wire encoding.
    const data = { value: "\u2028".repeat(87340) };
    const puts = Array.from({ length: 4 }, (_, i) => ({ type: "put" as const, sk: String(i), data }));
    const checks = Array.from({ length: 20 }, (_, i) => ({ type: "check" as const, sk: "a".repeat(500) + i, condition: "exists" as const }));
    await expect(store.transact("p", [...puts, ...checks])).rejects.toMatchObject({ code: "too_large" });
    expect(batch).toHaveBeenCalledTimes(0);
    batch.mockResolvedValue({ code: 200, result: [] });
    await store.transact("p", puts);
    expect(batch).toHaveBeenCalledTimes(1);
  } finally { await store.close(); }
});

it("returns prior liveness from an unconditional read/delete in one batch", async () => {
  const batch = vi.fn();
  const store = testStore({ items: { batch } });
  try {
    for (const expiresAt of [100, 101]) {
      batch.mockResolvedValueOnce({ code: 200, result: [
        { statusCode: 200, resourceBody: { expiresAt } }, { statusCode: 204 },
      ] });
      expect(await store.delete("p", "s")).toBe(expiresAt > 100);
    }
    expect(batch).toHaveBeenCalledTimes(2);
    expect(batch.mock.calls[0]![0].map((op: { operationType: string }) => op.operationType)).toEqual(["Read", "Delete"]);
  } finally { await store.close(); }
});

it("applies a versioned put and a live check in one batch without a preflight", async () => {
  const batch = vi.fn().mockResolvedValue({ code: 200, result: [] });
  const query = vi.fn();
  const store = testStore({ items: { batch, query } });
  try {
    await store.transact("p", [{ type: "check", sk: "a", condition: "exists" },
      { type: "put", sk: "b", data: {}, condition: { version: 2 } }]);
    expect(query).not.toHaveBeenCalled();
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]![0][1]).toMatchObject({ operationType: "Patch", resourceBody: {
      condition: expect.stringContaining("c.version = 2"),
      operations: expect.arrayContaining([{ op: "incr", path: "/version", value: 1 }]),
    } });
  } finally { await store.close(); }
});

it("lets the SDK fetch a plan when the gateway requires one", async () => {
  const store = testStore();
  try {
    const ctx = (store as unknown as { client: { clientContext: { getQueryPlan(): unknown; queryFeed(input: unknown): unknown } } }).client.clientContext;
    const plans = vi.spyOn(ctx, "getQueryPlan").mockResolvedValue({});
    const pages = vi.spyOn(ctx, "queryFeed")
      .mockRejectedValueOnce(Object.assign(new Error("Cross partition query only supports a planned operation."), { code: 400 }))
      .mockResolvedValue({ result: [], headers: {} });
    expect(await store.query("p")).toEqual({ items: [] });
    expect(pages).toHaveBeenCalledTimes(2);
    expect(plans).toHaveBeenCalledTimes(1);
  } finally { await store.close(); }
});

it("evaluates a standalone version or expiry check in one point read", async () => {
  const read = vi.fn().mockResolvedValue({ resource: { version: 3, expiresAt: 101 } });
  const store = testStore({ item: () => ({ read }) });
  try {
    await store.transact("p", [{ type: "check", sk: "s", condition: { version: 3 } }]);
    read.mockResolvedValueOnce({ resource: { version: 3, expiresAt: 100 } });
    await store.transact("p", [{ type: "check", sk: "s", condition: "absent" }]);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { await store.close(); }
});
