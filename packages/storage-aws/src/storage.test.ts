import { describe, expect, it, vi } from "vitest";
import { ConditionFailedError, decodeCursor, encodeCursor } from "@botyard/core";
import { DynamoDBClient, type TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import plugin, { DynamoDocumentStore, S3ObjectStore } from "./index.ts";
import { openS3 } from "./s3.ts";
import { aws } from "./aws.ts";
import { guard } from "./dynamodb.ts";

describe("DynamoDB conditions", () => {
  it("checks expiry at the supplied millisecond in absent and version guards", () => {
    expect(guard("absent", 123)).toEqual({
      ConditionExpression: "attribute_not_exists(pk) OR expiresAt <= :now",
      ExpressionAttributeValues: { ":now": { N: "123" } },
    });
    expect(guard({ version: 7 }, 42)).toMatchObject({
      ConditionExpression: expect.stringContaining("expiresAt > :now"),
      ExpressionAttributeNames: { "#v": "version" },
      ExpressionAttributeValues: { ":version": { N: "7" }, ":now": { N: "42" } },
    });
  });

  it.each(["TransactionConflict", "ThrottlingError"])("retries a canceled transaction after %s", async Code => {
    const client = new DynamoDBClient({});
    const send = vi.fn().mockRejectedValueOnce({
      name: "TransactionCanceledException", CancellationReasons: [{ Code }],
    }).mockResolvedValueOnce({});
    vi.spyOn(client, "send").mockImplementation(send);
    const store = new DynamoDocumentStore({ tableName: "docs", client, now: () => 100 });
    await store.transact("p", [{ type: "put", sk: "a", data: {}, expiresAt: 1234 }]);
    expect(send).toHaveBeenCalledTimes(2);
    const command = send.mock.calls[1]![0] as TransactWriteItemsCommand;
    expect(command.input.TransactItems![0]!.Update!.ExpressionAttributeValues).toMatchObject({
      ":expires": { N: "1234" }, ":ttl": { N: "2" },
    });
    client.destroy();
  });

  it("maps failed transaction checks without retrying", async () => {
    const client = new DynamoDBClient({});
    const send = vi.spyOn(client, "send").mockRejectedValue({
      name: "TransactionCanceledException", CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
    });
    const store = new DynamoDocumentStore({ tableName: "docs", client });
    await expect(store.transact("p", [{ type: "check", sk: "x", condition: "exists" }])).rejects.toBeInstanceOf(ConditionFailedError);
    expect(send).toHaveBeenCalledTimes(1);
    client.destroy();
  });
});

it("round-trips opaque S3 continuation tokens and rejects malformed cursors locally", async () => {
  const client = new S3Client({});
  const send = vi.fn().mockResolvedValue({ NextContinuationToken: "next+/=" });
  vi.spyOn(client, "send").mockImplementation(send);
  const store = new S3ObjectStore({ bucket: "objects", prefix: "root/", client });
  const page = await store.list("x", { cursor: encodeCursor("prior+/="), limit: 8 });
  expect(send.mock.calls[0]?.[0].input).toMatchObject({ Prefix: "root/x", ContinuationToken: "prior+/=", MaxKeys: 8 });
  expect(decodeCursor(page.cursor!)).toBe("next+/=");
  await expect(store.list("", { cursor: "!!!" })).rejects.toMatchObject({ code: "invalid_cursor" });
  expect(send).toHaveBeenCalledTimes(1);
  client.destroy();
});

it("maps HTTP preconditions and discards sensitive SDK messages", async () => {
  await expect(aws("write", () => Promise.reject({ $metadata: { httpStatusCode: 412 } }))).rejects.toBeInstanceOf(ConditionFailedError);
  await expect(aws("connect", () => Promise.reject(new Error("credential value")))).rejects.toMatchObject({
    code: "aws_error", message: "Could not connect.",
  });
});

it("requires the configured table or bucket", async () => {
  await expect(plugin.documentStores.dynamodb({})).rejects.toThrow("BOTYARD_DYNAMODB_TABLE");
  await expect(plugin.objectStores.s3({})).rejects.toThrow("BOTYARD_S3_BUCKET");
});

it("lists a populated S3 page in one request", async () => {
  const client = new S3Client({});
  const send = vi.fn().mockResolvedValue({ Contents: ["a", "b"].map(k => ({
    Key: "root/" + k, Size: 9, LastModified: new Date(1000), ETag: k,
  })) });
  vi.spyOn(client, "send").mockImplementation(send);
  const store = new S3ObjectStore({ bucket: "objects", prefix: "root", client });
  expect((await store.list("")).items).toEqual(["a", "b"].map(key => ({ key, size: 9, updatedAt: 1000, etag: key })));
  expect(send).toHaveBeenCalledTimes(1);
  client.destroy();
});

it.each([false, true])("counts delete requests and preserves missing-key results (custom endpoint %s)", async custom => {
  const client = new S3Client(custom ? { endpoint: "https://example.invalid" } : {});
  const send = vi.fn().mockResolvedValue({});
  if (custom) send.mockResolvedValueOnce({ LastModified: new Date(), ContentLength: 1, ETag: "e" });
  vi.spyOn(client, "send").mockImplementation(send);
  const store = new S3ObjectStore({ bucket: "objects", client });
  expect(await store.delete("a")).toBe(true);
  expect(send.mock.calls.map(([cmd]) => cmd.constructor.name)).toEqual(custom
    ? ["HeadObjectCommand", "DeleteObjectCommand"] : ["DeleteObjectCommand"]);
  expect(send.mock.calls.at(-1)![0].input.IfMatch).toBe("*");
  send.mockClear().mockRejectedValue({ $metadata: { httpStatusCode: custom ? 404 : 412 } });
  expect(await store.delete("a")).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  client.destroy();
});

it("uploads an unknown-length stream with snapshot-sized parts", async () => {
  const client = new S3Client({ region: "us-east-1" });
  const sizes: number[] = [];
  let inFlight = 0;
  let peak = 0;
  const send = vi.fn().mockImplementation(async cmd => {
    if (cmd.constructor.name === "UploadPartCommand") {
      sizes.push(cmd.input.Body.byteLength);
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setImmediate(resolve));
      inFlight--;
    }
    return { UploadId: "upload", ETag: "etag" };
  });
  vi.spyOn(client, "send").mockImplementation(send);
  const store = new S3ObjectStore({ bucket: "objects", client });
  const mib = 1024 * 1024;
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(33 * mib)); c.close(); } });
  expect((await store.put("snapshot", body)).size).toBe(33 * mib);
  expect(sizes.sort((a, b) => a - b)).toEqual([mib, 16 * mib, 16 * mib]);
  expect(send).toHaveBeenCalledTimes(5);
  expect(peak).toBeLessThanOrEqual(2);
  client.destroy();
});

it("aborts an in-flight S3 multipart upload when options.signal aborts", async () => {
  const client = new S3Client({ region: "us-east-1" });
  const commands: string[] = [];
  const send = vi.fn().mockImplementation(async (cmd, opts?: { abortSignal?: AbortSignal }) => {
    commands.push(cmd.constructor.name);
    if (cmd.constructor.name === "UploadPartCommand") {
      return await new Promise((_, reject) => {
        const onAbort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
        if (opts?.abortSignal?.aborted) onAbort();
        else opts?.abortSignal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return { UploadId: "upload-1", ETag: "etag" };
  });
  vi.spyOn(client, "send").mockImplementation(send);
  const store = new S3ObjectStore({ bucket: "objects", client });
  const controller = new AbortController();
  const mib = 1024 * 1024;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(17 * mib));
      c.close();
    },
  });
  const pending = store.put("snapshot", body, { signal: controller.signal });
  await vi.waitFor(() => expect(commands).toContain("UploadPartCommand"));
  controller.abort(new Error("Snapshot timed out"));
  await expect(pending).rejects.toThrow("Snapshot timed out");
  await vi.waitFor(() => expect(commands).toContain("AbortMultipartUploadCommand"));
  client.destroy();
});

it("skips bucket creation and rejects mutations when S3ObjectStore is readOnly or skipBucketEnsure", async () => {
  const client = new S3Client({ region: "us-east-1" });
  const commands: string[] = [];
  vi.spyOn(client, "send").mockImplementation(async cmd => {
    commands.push(cmd.constructor.name);
    if (cmd.constructor.name === "ListObjectsV2Command") return { Contents: [] };
    return {};
  });

  const store = new S3ObjectStore({ bucket: "objects", client, createBucket: true, readOnly: true });
  expect((await store.list("")).items).toEqual([]);
  await store.ping();
  expect(commands).toEqual(["ListObjectsV2Command", "HeadBucketCommand"]);
  await expect(store.put("a", new Uint8Array([1]))).rejects.toMatchObject({ code: "read_only" });
  await expect(store.delete("a")).rejects.toMatchObject({ code: "read_only" });
  await expect(store.signedUrl("a", { method: "PUT", expiresInSeconds: 60 })).rejects.toMatchObject({ code: "read_only" });
  expect(commands).toEqual(["ListObjectsV2Command", "HeadBucketCommand"]);

  const noEnsure = new S3ObjectStore({ bucket: "objects", client, createBucket: true, skipBucketEnsure: true });
  await noEnsure.list("");
  expect(commands).toEqual(["ListObjectsV2Command", "HeadBucketCommand", "ListObjectsV2Command"]);
  client.destroy();

  expect(() => openS3({})).toThrow("BOTYARD_S3_BUCKET");
  const roFromEnv = openS3({ BOTYARD_S3_BUCKET: "objects", BOTYARD_S3_CREATE_BUCKET: "1", AWS_REGION: "us-east-1" }, { readOnly: true });
  await expect(roFromEnv.put("a", new Uint8Array([1]))).rejects.toMatchObject({ code: "read_only" });
  await roFromEnv.close();
});
