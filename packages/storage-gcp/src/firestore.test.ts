import { ConditionFailedError, StorageError } from "@botyard/core";
import type { Firestore } from "@google-cloud/firestore";
import { expect, it } from "vitest";
import { FirestoreDocumentStore } from "./firestore.ts";

function failingFirestore(code: number) {
  const ref = { id: "row" };
  const node = { doc: () => ({ collection: () => ({ doc: () => ref }) }) };
  return {
    collection: () => node,
    runTransaction: async () => {
      throw Object.assign(new Error("transaction failed"), { code });
    },
  } as unknown as Firestore;
}

it("reports exhausted contention as a storage failure, not a failed condition", async () => {
  // ABORTED after the SDK's retries says nothing about the caller's condition.
  // Callers such as the job queue read ConditionFailedError as "already exists".
  const store = new FirestoreDocumentStore({ firestore: failingFirestore(10) });
  const put = store.put("p", "s", {});
  await expect(put).rejects.toBeInstanceOf(StorageError);
  await expect(store.transact("p", [{ type: "put", sk: "a", data: {}, condition: "absent" }]))
    .rejects.not.toBeInstanceOf(ConditionFailedError);
});
