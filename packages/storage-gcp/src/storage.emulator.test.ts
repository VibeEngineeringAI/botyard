import { describe, expect, it, vi } from "vitest";
import { describeDocumentStore, describeObjectStore } from "@botyard/core/testing";
import { FirestoreDocumentStore, GcsObjectStore } from "./index.ts";

describe.skipIf(process.env.BOTYARD_TEST_GCP !== "1")("GCP emulators", () => {
  // The emulator can hold contended locks for tens of seconds.
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 30_000 });
  const docs = (now: () => number) => {
    if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Set FIRESTORE_EMULATOR_HOST.");
    return new FirestoreDocumentStore({ projectId: process.env.GOOGLE_CLOUD_PROJECT ?? "botyard-test", now });
  };
  describeDocumentStore("Firestore", async ({ now }) => docs(now));
  describeObjectStore("GCS", async ({ now }) => {
    if (!process.env.STORAGE_EMULATOR_HOST) throw new Error("Set STORAGE_EMULATOR_HOST.");
    return new GcsObjectStore({
      bucket: process.env.BOTYARD_GCS_BUCKET ?? "botyard-test",
      prefix: "tests",
      projectId: process.env.GOOGLE_CLOUD_PROJECT ?? "botyard-test",
      now,
    });
  });

  it("fills pages across expired rows in either direction", async () => {
    const store = docs(() => 100);
    const pk = crypto.randomUUID();
    try {
      for (const sk of ["a", "b", "c", "d", "e"]) {
        await store.put(pk, sk, { nested: [[{}], []] }, "bd".includes(sk) ? { expiresAt: 100 } : {});
      }
      for (const reverse of [false, true]) {
        const first = await store.query(pk, { limit: 2, reverse });
        const last = await store.query(pk, { limit: 2, reverse, cursor: first.cursor });
        expect([...first.items, ...last.items].map((d) => d.sk)).toEqual(reverse ? ["e", "c", "a"] : ["a", "c", "e"]);
        expect(last.cursor).toBeUndefined();
        expect(last.items[0]?.data).toEqual({ nested: [[{}], []] });
      }
    } finally {
      await store.close();
    }
  });
});
