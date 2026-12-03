import { PassThrough, Readable } from "node:stream";
import { File, Storage } from "@google-cloud/storage";
import { encodeCursor } from "@botyard/core";
import { expect, it, vi } from "vitest";
import { GcsObjectStore } from "./gcs.ts";

// These tests stub the transport of the public endpoint. An emulator address left in the
// environment (the emulator suite runs with one) would send the store down its other read path.
delete process.env.STORAGE_EMULATOR_HOST;

// Stub the authenticated transport, leaving the SDK's URL construction and
// download stream intact. The response is a readable with teeny-request headers.
// Several codes answer successive requests, the last one every request after those.
function download(headers: Record<string, string>, ...codes: number[]) {
  const storage = new Storage({ projectId: "test" });
  let sent = 0;
  const requests = vi.fn().mockImplementation(() => {
    const req = new PassThrough();
    const statusCode = codes[Math.min(sent++, codes.length - 1)] ?? 200;
    queueMicrotask(() => {
      const response = Object.assign(Readable.from([Buffer.from("abc")]), {
        statusCode, request: {}, headers, toJSON: () => ({ headers }),
      });
      req.emit("response", response);
      req.end();
    });
    return req;
  });
  Object.assign(storage, { makeAuthenticatedRequest: requests });
  return { storage, requests };
}

const headers = {
  "content-length": "3", "content-type": "text/plain", "last-modified": "Thu, 01 Jan 2026 00:00:00 GMT",
  "x-goog-generation": "7", "x-goog-metageneration": "1",
};

it("streams cold object bytes and metadata from a single authenticated XML GET", async () => {
  const { storage, requests } = download(headers);
  const store = new GcsObjectStore({ storage, bucket: "test-bucket", prefix: "prefix" });
  const object = await store.get("dir/key");
  expect(object).toMatchObject({ size: 3, contentType: "text/plain", etag: "7", metadata: {}, updatedAt: Date.parse(headers["last-modified"]) });
  expect(Buffer.from(await object!.bytes()).toString()).toBe("abc");
  expect(requests).toHaveBeenCalledTimes(1);
  expect(requests.mock.calls[0]![0]).toMatchObject({
    uri: "https://storage.googleapis.com/test-bucket/prefix%2Fdir%2Fkey", gzip: false,
  });
});

it("returns null for a missing object using one GET", async () => {
  const { storage, requests } = download({}, 404);
  const store = new GcsObjectStore({ storage, bucket: "test-bucket" });
  expect(await store.get("missing")).toBeNull();
  expect(requests).toHaveBeenCalledTimes(1);
});

it("checks generation and metageneration before reusing exact JSON metadata", async () => {
  const wire = { ...headers, "x-goog-meta-x": "header" };
  const { storage, requests } = download(wire);
  const bucket = storage.bucket("test-bucket");
  vi.spyOn(storage, "bucket").mockReturnValue(bucket);
  const metadata = { size: "3", generation: "7", metageneration: "1", updated: "2026-01-01T00:00:00.321Z", metadata: { x: " header " } };
  const file = bucket.file("k", { generation: "7" });
  const getMetadata = vi.fn().mockResolvedValue([metadata]);
  Object.assign(file, { getMetadata });
  const createFile = bucket.file.bind(bucket);
  vi.spyOn(bucket, "file").mockImplementation((name, opts) => opts?.generation === "7" ? file : createFile(name, opts));
  const store = new GcsObjectStore({ storage, bucket: "test-bucket" });
  for (const metageneration of ["1", "1", "2"]) {
    wire["x-goog-metageneration"] = metageneration;
    metadata.metageneration = metageneration;
    const obj = await store.get("k");
    expect(obj?.metadata.x).toBe(" header ");
    expect(obj?.updatedAt).toBe(Date.parse(metadata.updated));
    await obj!.bytes();
  }
  expect(requests).toHaveBeenCalledTimes(3);
  expect(getMetadata).toHaveBeenCalledTimes(2);
});

it("reads a range with one XML GET and reports the size of the whole object", async () => {
  const { storage, requests } = download({ ...headers, "content-range": "bytes 4-6/10" }, 206);
  const store = new GcsObjectStore({ storage, bucket: "test-bucket" });
  const object = await store.get("k", { range: { start: 4, end: 6 } });
  expect(object).toMatchObject({ key: "k", size: 10, etag: "7", contentType: "text/plain" });
  expect(Buffer.from(await object!.bytes()).toString()).toBe("abc");
  expect((await store.get("k", { range: { start: 4 } }))?.size).toBe(10);
  expect(requests.mock.calls.map(([opts]) => [opts.uri, opts.headers.Range])).toEqual([
    ["https://storage.googleapis.com/test-bucket/k", "bytes=4-6"],
    ["https://storage.googleapis.com/test-bucket/k", "bytes=4-"],
  ]);
  await expect(store.get("k", { range: { start: 3, end: 2 } })).rejects.toMatchObject({ code: "invalid_range" });
  expect(requests).toHaveBeenCalledTimes(2);
});

it("reads a range the XML GET refuses against the object's metadata", async () => {
  const { storage, requests } = download({}, 416, 416, 206, 416);
  const metadata = {
    size: "10", generation: "7", metageneration: "1", updated: "2026-01-01T00:00:00.000Z", contentType: "text/plain",
  };
  const getMetadata = vi.spyOn(File.prototype, "getMetadata").mockImplementation(async () => [metadata, {}]);
  try {
    const store = new GcsObjectStore({ storage, bucket: "test-bucket" });
    const past = await store.get("k", { range: { start: 10 } });
    expect(past).toMatchObject({ key: "k", size: 10, etag: "7", contentType: "text/plain" });
    expect((await past!.bytes()).byteLength).toBe(0);
    expect(requests).toHaveBeenCalledTimes(1);
    // An overwrite after the refusal put bytes in the range: they are read from the generation described.
    metadata.size = "20";
    const grown = await store.get("k", { range: { start: 10 } });
    expect(grown?.size).toBe(20);
    await grown!.bytes();
    expect(requests).toHaveBeenCalledTimes(3);
    expect(requests.mock.calls[2]![0]).toMatchObject({ qs: { alt: "media", generation: 7 }, headers: { Range: "bytes=10-19" } });
    getMetadata.mockRejectedValueOnce(Object.assign(new Error("Not Found"), { code: 404 }));
    expect(await store.get("k", { range: { start: 10 } })).toBeNull();
  } finally { getMetadata.mockRestore(); }
});

it("maps GCS invalid pageToken errors to invalid_cursor without misclassifying transient or unrelated errors", async () => {
  const storage = new Storage({ projectId: "test" });
  const bucket = storage.bucket("test-bucket");
  const getFiles = vi.fn();
  Object.assign(bucket, { getFiles });
  vi.spyOn(storage, "bucket").mockReturnValue(bucket);
  const store = new GcsObjectStore({ storage, bucket: "test-bucket" });
  const cursor = encodeCursor("expired-page-token");

  getFiles.mockRejectedValueOnce(Object.assign(new Error("Invalid Value"), {
    code: 400,
    errors: [{ reason: "invalid", location: "pageToken", message: "Invalid Value" }],
  }));
  await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "invalid_cursor" });

  getFiles.mockRejectedValueOnce(Object.assign(new Error("Invalid page token"), { code: 400 }));
  await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "invalid_cursor" });

  for (const err of [
    Object.assign(new Error("Backend Error"), { code: 503 }),
    Object.assign(new Error("Rate Limit Exceeded"), { code: 429 }),
    Object.assign(new Error("Forbidden"), { code: 403 }),
    Object.assign(new Error("Invalid bucket parameter"), { code: 400, errors: [{ reason: "invalid", location: "bucket" }] }),
  ]) {
    getFiles.mockRejectedValueOnce(err);
    await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "storage_error" });
  }

  // Without a cursor, a 400 error is never mapped to invalid_cursor.
  getFiles.mockRejectedValueOnce(Object.assign(new Error("Invalid page token"), { code: 400 }));
  await expect(store.list("routines/")).rejects.toMatchObject({ code: "storage_error" });
});
