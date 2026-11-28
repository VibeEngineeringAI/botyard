import { PassThrough, Readable } from "node:stream";
import { Storage } from "@google-cloud/storage";
import { expect, it, vi } from "vitest";
import { GcsObjectStore } from "./gcs.ts";

// Stub the authenticated transport, leaving the SDK's URL construction and
// download stream intact. The response is a readable with teeny-request headers.
function download(headers: Record<string, string>, code = 200) {
  const storage = new Storage({ projectId: "test" });
  const requests = vi.fn().mockImplementation(() => {
    const req = new PassThrough();
    queueMicrotask(() => {
      const response = Object.assign(Readable.from([Buffer.from("abc")]), {
        statusCode: code, request: {}, headers, toJSON: () => ({ headers }),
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
