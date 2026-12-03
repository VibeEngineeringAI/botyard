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

it("maps S3 invalid continuation token errors to invalid_cursor without misclassifying transient or auth errors", async () => {
  const client = new S3Client({});
  const send = vi.fn();
  vi.spyOn(client, "send").mockImplementation(send);
  const store = new S3ObjectStore({ bucket: "objects", client });
  const cursor = encodeCursor("expired-token");

  // Positive provider invalid continuation-token signals map to invalid_cursor.
  send.mockRejectedValueOnce({
    name: "InvalidArgument",
    ArgumentName: "continuation-token",
    message: "The continuation token provided is incorrect",
    $metadata: { httpStatusCode: 400 },
  });
  await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "invalid_cursor" });

  send.mockRejectedValueOnce({
    name: "InvalidArgument",
    message: "The continuation token provided is incorrect",
    $metadata: { httpStatusCode: 400 },
  });
  await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "invalid_cursor" });

  send.mockRejectedValueOnce({
    name: "InvalidContinuationToken",
    message: "Expired token",
    $metadata: { httpStatusCode: 400 },
  });
  await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "invalid_cursor" });

  // Transient outages, auth/STS token errors, and unrelated 400s stay aws_error.
  for (const err of [
    { name: "ServiceUnavailable", message: "Slow down", $metadata: { httpStatusCode: 503 } },
    { name: "AccessDenied", message: "Forbidden", $metadata: { httpStatusCode: 403 } },
    { name: "InvalidToken", message: "The provided token is malformed or otherwise invalid", $metadata: { httpStatusCode: 400 } },
    { name: "ExpiredToken", message: "The provided token has expired", $metadata: { httpStatusCode: 400 } },
    { name: "InvalidArgument", ArgumentName: "encoding-type", message: "Invalid encoding type", $metadata: { httpStatusCode: 400 } },
  ]) {
    send.mockRejectedValueOnce(err);
    await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "aws_error" });
  }

  // Without a cursor, even an InvalidContinuationToken-like error is not mapped to invalid_cursor.
  send.mockRejectedValueOnce({
    name: "InvalidArgument",
    ArgumentName: "continuation-token",
    message: "The continuation token provided is incorrect",
    $metadata: { httpStatusCode: 400 },
  });
  await expect(store.list("routines/")).rejects.toMatchObject({ code: "aws_error" });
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

describe("S3 ranged reads", () => {
  const object = { LastModified: new Date(1000), ETag: '"e"', ContentType: "text/plain" };
  const part = (text: string, total: number, start = 0) => ({
    ...object, ContentLength: text.length, ContentRange: `bytes ${start}-${start + text.length - 1}/${total}`,
    Body: { transformToWebStream: () => new Blob([text]).stream() },
  });
  const unsatisfiable = { name: "InvalidRange", $metadata: { httpStatusCode: 416 } };
  function stub() {
    const client = new S3Client({});
    const send = vi.fn();
    vi.spyOn(client, "send").mockImplementation(send);
    const names = () => send.mock.calls.map(([cmd]) => cmd.constructor.name);
    return { send, names, store: new S3ObjectStore({ bucket: "objects", prefix: "root", client }) };
  }

  it("asks for the bytes alone and reports the size of the whole object", async () => {
    const { send, store } = stub();
    send.mockResolvedValueOnce(part("234", 10, 2)).mockResolvedValueOnce(part("789", 10, 7));
    const got = await store.get("a", { range: { start: 2, end: 4 } });
    expect(got).toMatchObject({ key: "a", size: 10, etag: '"e"', contentType: "text/plain" });
    expect(Buffer.from(await got!.bytes()).toString()).toBe("234");
    expect((await store.get("a", { range: { start: 7 } }))?.size).toBe(10);
    expect(send.mock.calls.map(([cmd]) => cmd.input)).toEqual([
      { Bucket: "objects", Key: "root/a", Range: "bytes=2-4" }, { Bucket: "objects", Key: "root/a", Range: "bytes=7-" },
    ]);
    await expect(store.get("a", { range: { start: 3, end: 2 } })).rejects.toMatchObject({ code: "invalid_range" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("describes the object with a HEAD when the range starts at or past its end", async () => {
    const { send, names, store } = stub();
    send.mockRejectedValueOnce(unsatisfiable).mockResolvedValueOnce({ ...object, ContentLength: 10 });
    const got = await store.get("a", { range: { start: 10 } });
    expect(got).toMatchObject({ key: "a", size: 10, etag: '"e"' });
    expect((await got!.bytes()).byteLength).toBe(0);
    expect(names()).toEqual(["GetObjectCommand", "HeadObjectCommand"]);
    // Deleted between the two requests.
    send.mockRejectedValueOnce(unsatisfiable).mockRejectedValueOnce({ name: "NotFound", $metadata: { httpStatusCode: 404 } });
    expect(await store.get("a", { range: { start: 10 } })).toBeNull();
  });

  it("repeats the read when an overwrite put bytes in the range, and gives up when that keeps happening", async () => {
    const { send, names, store } = stub();
    send.mockRejectedValueOnce(unsatisfiable).mockResolvedValueOnce({ ...object, ContentLength: 20 })
      .mockResolvedValueOnce(part("abc", 20, 10));
    const got = await store.get("a", { range: { start: 10, end: 12 } });
    expect(got?.size).toBe(20);
    expect(Buffer.from(await got!.bytes()).toString()).toBe("abc");
    expect(names()).toEqual(["GetObjectCommand", "HeadObjectCommand", "GetObjectCommand"]);
    send.mockReset().mockImplementation(async cmd => {
      if (cmd.constructor.name === "GetObjectCommand") throw unsatisfiable;
      return { ...object, ContentLength: 20 };
    });
    await expect(store.get("a", { range: { start: 10 } })).rejects.toMatchObject({ code: "aws_error" });
    expect(send).toHaveBeenCalledTimes(6);
  });

  it("refuses a whole object sent in place of a range", async () => {
    const { send, store } = stub();
    const cancel = vi.fn();
    const whole = (size: number) => ({
      ...object, ContentLength: size, Body: { transformToWebStream: () => new ReadableStream({ cancel }) },
    });
    send.mockResolvedValueOnce(whole(10));
    await expect(store.get("a", { range: { start: 2, end: 4 } })).rejects.toMatchObject({
      code: "aws_error", message: "The S3 endpoint ignored the requested range.",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    // An empty object sent whole is every range of it.
    send.mockResolvedValueOnce(whole(0));
    const empty = await store.get("a", { range: { start: 0 } });
    expect(empty?.size).toBe(0);
    expect((await empty!.bytes()).byteLength).toBe(0);
  });
});

describe("DynamoDB query paging over expired rows", () => {
  // A Query stub with DynamoDB's semantics: Limit counts rows before the filter,
  // ScannedCount reports them, and LastEvaluatedKey is the last row scanned.
  function table(rows: { sk: string; expiresAt?: number }[], maxScanned = Infinity) {
    const sorted = [...rows].sort((a, b) => a.sk < b.sk ? -1 : 1);
    const client = new DynamoDBClient({});
    const limits: number[] = [];
    vi.spyOn(client, "send").mockImplementation(async (command: any) => {
      const input = command.input;
      const v = input.ExpressionAttributeValues;
      const now = Number(v[":now"].N);
      let range = sorted.filter(r => (!v[":lo"] || r.sk >= v[":lo"].S) && (!v[":hi"] ||
        (input.KeyConditionExpression.includes("BETWEEN") ? r.sk <= v[":hi"].S : r.sk < v[":hi"].S)));
      if (!input.ScanIndexForward) range = range.reverse();
      const start = input.ExclusiveStartKey?.sk.S;
      if (start !== undefined) range = range.filter(r => input.ScanIndexForward ? r.sk > start : r.sk < start);
      limits.push(input.Limit);
      // maxScanned stands in for the 1 MB cap, which can end a page before Limit.
      const scanned = range.slice(0, Math.min(input.Limit, maxScanned));
      const Items = scanned.filter(r => r.expiresAt === undefined || r.expiresAt > now).map(r => ({
        pk: { S: "p" }, sk: { S: r.sk }, version: { N: "1" }, updatedAt: { N: "1" }, data: { S: "{}" },
        ...(r.expiresAt !== undefined && { expiresAt: { N: String(r.expiresAt) } }),
      }));
      const more = scanned.length < range.length;
      return { Items, Count: Items.length, ScannedCount: scanned.length,
        ...(more && { LastEvaluatedKey: { pk: { S: "p" }, sk: { S: scanned.at(-1)!.sk } } }) };
    });
    return { store: new DynamoDocumentStore({ tableName: "docs", client, now: () => 100 }), limits, client };
  }
  const sk = (i: number) => String(i).padStart(5, "0");
  const gap = (live: number, expired: number, tail: number) => Array.from({ length: live + expired + tail }, (_, i) =>
    ({ sk: sk(i), ...(i >= live && i < live + expired && { expiresAt: 50 }) }));

  it("crosses a long run of expired rows with geometrically growing requests", async () => {
    const { store, limits, client } = table(gap(100, 2000, 1));
    const first = await store.query("p");
    expect(first.items.map(d => d.sk)).toEqual(Array.from({ length: 100 }, (_, i) => sk(i)));
    expect(decodeCursor(first.cursor!)).toBe(sk(99));
    expect(limits).toEqual([101, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1000]);
    limits.length = 0;
    const second = await store.query("p", { cursor: first.cursor });
    expect(second.items.map(d => d.sk)).toEqual([sk(2100)]);
    expect(second.cursor).toBeUndefined();
    expect(limits.length).toBeLessThanOrEqual(12);
    client.destroy();
  });

  it("returns no cursor when only expired rows follow a full page", async () => {
    const { store, limits, client } = table(gap(100, 2000, 0));
    const page = await store.query("p");
    expect(page.items).toHaveLength(100);
    expect(page.cursor).toBeUndefined();
    expect(limits.length).toBeLessThanOrEqual(12);
    client.destroy();
  });

  it.each([1, 7, 1000])("pages through interleaved expired rows with limit %i, forwards and backwards", async limit => {
    const rows = Array.from({ length: 1500 }, (_, i) => ({ sk: String(i).padStart(4, "0"),
      ...((i % 5 !== 0 || (i > 300 && i < 1200)) && { expiresAt: 50 }) }));
    const expected = rows.filter(r => r.expiresAt === undefined).map(r => r.sk);
    const { store, limits, client } = table(rows);
    for (const reverse of [false, true]) {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await store.query("p", { limit, reverse, cursor });
        expect(page.items.length).toBeLessThanOrEqual(limit);
        if (page.cursor) expect(page.items).toHaveLength(limit);
        seen.push(...page.items.map(d => d.sk));
        cursor = page.cursor;
      } while (cursor);
      expect(seen).toEqual(reverse ? [...expected].reverse() : expected);
    }
    expect(Math.max(...limits)).toBeLessThanOrEqual(1001);
    client.destroy();
  });

  it("does not grow requests when the size cap, not expiry, shortens a page", async () => {
    const { store, limits, client } = table(gap(10, 0, 0), 3);
    const page = await store.query("p", { limit: 5 });
    expect(page.items.map(d => d.sk)).toEqual([0, 1, 2, 3, 4].map(sk));
    expect(limits).toEqual([6, 3]);
    client.destroy();
  });

  it("keeps the BETWEEN upper bound out of a prefix page", async () => {
    const { store, client } = table([{ sk: "a1" }, { sk: "a2", expiresAt: 50 }, { sk: "a3" }, { sk: "a\x7f" }, { sk: "b" }]);
    expect((await store.query("p", { prefix: "a", from: "a1" })).items.map(d => d.sk)).toEqual(["a1", "a3"]);
    client.destroy();
  });
});
