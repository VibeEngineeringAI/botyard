import { describe, it, expect } from "vitest";
import { describeDocumentStore, describeObjectStore } from "@botyard/core/testing";
import { ConditionFailedError } from "@botyard/core";
import { DynamoDocumentStore, S3ObjectStore } from "./index.ts";

const region = "us-east-1";
// scripts/emulators.sh serves these ports; the variables point the suite at emulators started elsewhere.
const dynamoEndpoint = process.env.BOTYARD_TEST_AWS_DYNAMODB_ENDPOINT ?? "http://127.0.0.1:18000";
const s3Endpoint = process.env.BOTYARD_TEST_AWS_S3_ENDPOINT ?? "http://127.0.0.1:18001";
const dynamo = (now = Date.now) => new DynamoDocumentStore({
  now, region, endpoint: dynamoEndpoint, tableName: "botyard", createTable: true,
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
});
const minio = () => new S3ObjectStore({
  region, endpoint: s3Endpoint, bucket: "botyard", createBucket: true,
  prefix: "integration", forcePathStyle: true, credentials: { accessKeyId: "minioadmin", secretAccessKey: "minioadmin" },
});

describe.skipIf(process.env.BOTYARD_TEST_AWS !== "1")("AWS emulators", { timeout: 30_000 }, () => {
  describeDocumentStore("DynamoDB Local", async ({ now }) => dynamo(now));
  describeObjectStore("MinIO", async () => minio());

  it("pages past entire batches of expired documents in either direction", async () => {
    const store = dynamo();
    const pk = crypto.randomUUID();
    try {
      for (const sk of ["a", "b", "c"]) await store.put(pk, sk, {});
      await Promise.all(Array.from({ length: 40 }, (_, i) => store.put(pk, `b-${i}`, {}, { expiresAt: Date.now() - 1000 })));
      for (const reverse of [false, true]) {
        const first = await store.query(pk, { limit: 2, reverse });
        expect(first.items.map(doc => doc.sk)).toEqual(reverse ? ["c", "b"] : ["a", "b"]);
        const last = await store.query(pk, { limit: 2, reverse, cursor: first.cursor });
        expect(last.items.map(doc => doc.sk)).toEqual([reverse ? "a" : "c"]);
        expect(last.cursor).toBeUndefined();
      }
    } finally { await store.close(); }
  });

  it("assigns consecutive versions to competing writers and resets expired transaction puts", async () => {
    let clock = Date.now();
    const store = dynamo(() => clock);
    const pk = crypto.randomUUID();
    try {
      const writers = Array.from({ length: 12 }, () => store.put(pk, "counter", {}, { expiresAt: clock + 1 }));
      const versions = (await Promise.all(writers)).map(row => row.version).sort((a, b) => a - b);
      expect(versions).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
      clock++;
      await store.transact(pk, [
        { type: "put", sk: "counter", data: {} },
        { type: "put", sk: "new", data: {} },
      ]);
      expect((await store.get(pk, "counter"))?.version).toBe(1);
      expect((await store.get(pk, "new"))?.version).toBe(1);
    } finally { await store.close(); }
  });

  it("preserves metadata whitespace through head and get", async () => {
    const store = minio();
    const key = crypto.randomUUID();
    const metadata = { padded: " a b ", marker: "~abc~", empty: "" };
    try {
      await store.put(key, new Uint8Array(), { metadata });
      expect((await store.head(key))?.metadata).toEqual(metadata);
      expect((await store.list(key)).items[0]).not.toHaveProperty("metadata");
      const got = await store.get(key);
      expect(got?.metadata).toEqual(metadata);
      await got?.body.cancel();
    } finally { await store.close(); }
  });

  it("uploads and downloads through signed URLs", async () => {
    const store = minio();
    const key = crypto.randomUUID();
    try {
      const upload = await store.signedUrl(key, { method: "PUT", expiresInSeconds: 30 });
      expect(new URL(upload).searchParams.has("x-amz-checksum-crc32")).toBe(false);
      expect((await fetch(upload, { method: "PUT", body: "signed payload" })).status).toBe(200);
      const download = await store.signedUrl(key, { method: "GET", expiresInSeconds: 30 });
      expect(await (await fetch(download)).text()).toBe("signed payload");
    } finally { await store.close(); }
  });

  it("enforces ifAbsent when completing multipart uploads", async () => {
    const store = minio();
    const key = crypto.randomUUID();
    const blob = new Blob([new Uint8Array(6 * 1024 * 1024)]);
    try {
      expect((await store.put(key, blob.stream(), { ifAbsent: true })).size).toBe(blob.size);
      await expect(store.put(key, blob.stream(), { ifAbsent: true })).rejects.toBeInstanceOf(ConditionFailedError);
    } finally { await store.close(); }
  });
});
