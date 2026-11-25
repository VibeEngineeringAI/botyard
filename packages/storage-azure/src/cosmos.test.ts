import { ConditionFailedError } from "@botyard/core";
import { expect, it } from "vitest";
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
