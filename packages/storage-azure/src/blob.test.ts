import { Readable } from "node:stream";
import { AnonymousCredential, BlobClient, BlockBlobClient, ContainerClient } from "@azure/storage-blob";
import { encodeCursor } from "@botyard/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AzureBlobObjectStore } from "./blob.ts";

it.each(["bytes", "stream", "empty", "large"] as const)("counts SDK requests for a %s upload", async kind => {
  const store = new AzureBlobObjectStore({
    accountUrl: "https://account.blob.core.windows.net", container: "test", credential: new AnonymousCredential(),
  });
  const result = { _response: {} as Awaited<ReturnType<BlockBlobClient["upload"]>>["_response"], etag: '"etag"', lastModified: new Date(42) };
  const upload = vi.spyOn(BlockBlobClient.prototype, "upload").mockResolvedValue(result);
  const stage = vi.spyOn(BlockBlobClient.prototype, "stageBlock").mockResolvedValue(result);
  const commit = vi.spyOn(BlockBlobClient.prototype, "commitBlockList").mockResolvedValue(result);
  try {
    const data = new Uint8Array(kind === "large" ? 1024 * 1024 + 1 : 3);
    const chunks = kind === "empty" ? [] : [data.subarray(0, 1), data.subarray(1)];
    const body = kind === "bytes" ? data : new ReadableStream<Uint8Array>({ start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    } });
    const created = await store.put("k", body, { ifAbsent: true, metadata: { label: " v " } });
    expect(created).toMatchObject({ size: kind === "empty" ? 0 : data.length, etag: result.etag, metadata: { label: " v " } });
    expect(upload).toHaveBeenCalledTimes(kind === "large" ? 0 : 1);
    expect(stage).toHaveBeenCalledTimes(kind === "large" ? 1 : 0);
    expect(commit).toHaveBeenCalledTimes(kind === "large" ? 1 : 0);
    const options = kind === "large" ? commit.mock.calls[0]![1] : upload.mock.calls[0]![2];
    expect(options).toMatchObject({ conditions: { ifNoneMatch: "*" }, metadata: { mlabel: "IHYg" } });
  } finally { vi.restoreAllMocks(); }
});

describe("ranged reads", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const store = new AzureBlobObjectStore({
    accountUrl: "https://account.blob.core.windows.net", container: "test", credential: new AnonymousCredential(),
  });
  type Download = Awaited<ReturnType<BlobClient["download"]>>;
  type Props = Awaited<ReturnType<BlobClient["getProperties"]>>;
  const blob = { etag: '"e"', lastModified: new Date(42), contentType: "text/plain", metadata: {} };
  const part = (text: string, contentRange?: string) =>
    ({
      ...blob, contentLength: text.length, contentRange, readableStreamBody: Readable.from([Buffer.from(text)]),
    }) as unknown as Download;
  const props = (contentLength: number) => ({ ...blob, contentLength }) as unknown as Props;
  const unsatisfiable = Object.assign(new Error("InvalidRange"), { statusCode: 416 });
  const missing = Object.assign(new Error("BlobNotFound"), { statusCode: 404 });

  it("asks for the bytes alone and reports the size of the whole blob", async () => {
    const download = vi.spyOn(BlobClient.prototype, "download")
      .mockResolvedValueOnce(part("234", "bytes 2-4/10")).mockResolvedValueOnce(part("789", "bytes 7-9/10"))
      .mockResolvedValueOnce(part("0123456789"));
    const got = await store.get("k", { range: { start: 2, end: 4 } });
    expect(got).toMatchObject({ key: "k", size: 10, etag: '"e"', contentType: "text/plain" });
    expect(Buffer.from(await got!.bytes()).toString()).toBe("234");
    expect((await store.get("k", { range: { start: 7 } }))?.size).toBe(10);
    expect((await store.get("k"))?.size).toBe(10);
    expect(download.mock.calls).toEqual([[2, 3], [7, undefined], [undefined, undefined]]);
    await expect(store.get("k", { range: { start: 3, end: 2 } })).rejects.toMatchObject({ code: "invalid_range" });
    expect(download).toHaveBeenCalledTimes(3);
  });

  it("describes the blob from its properties when the range starts at or past its end", async () => {
    const download = vi.spyOn(BlobClient.prototype, "download").mockRejectedValue(unsatisfiable);
    const getProperties = vi.spyOn(BlobClient.prototype, "getProperties").mockResolvedValueOnce(props(10));
    const got = await store.get("k", { range: { start: 10 } });
    expect(got).toMatchObject({ key: "k", size: 10, etag: '"e"' });
    expect((await got!.bytes()).byteLength).toBe(0);
    expect(download).toHaveBeenCalledTimes(1);
    // Deleted between the two requests.
    getProperties.mockRejectedValueOnce(missing);
    expect(await store.get("k", { range: { start: 10 } })).toBeNull();
  });

  it("repeats the read when an overwrite put bytes in the range, and gives up when that keeps happening", async () => {
    const download = vi.spyOn(BlobClient.prototype, "download")
      .mockRejectedValueOnce(unsatisfiable).mockResolvedValueOnce(part("abc", "bytes 10-12/20"));
    const getProperties = vi.spyOn(BlobClient.prototype, "getProperties").mockResolvedValue(props(20));
    const got = await store.get("k", { range: { start: 10, end: 12 } });
    expect(got?.size).toBe(20);
    expect(Buffer.from(await got!.bytes()).toString()).toBe("abc");
    expect(download).toHaveBeenCalledTimes(2);
    download.mockReset().mockRejectedValue(unsatisfiable);
    getProperties.mockClear();
    await expect(store.get("k", { range: { start: 10 } })).rejects.toMatchObject({ code: "azure_error" });
    expect(download).toHaveBeenCalledTimes(3);
    expect(getProperties).toHaveBeenCalledTimes(3);
  });
});

describe("listing cursor error mapping", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const store = new AzureBlobObjectStore({
    accountUrl: "https://account.blob.core.windows.net", container: "test", credential: new AnonymousCredential(),
  });
  const cursor = encodeCursor("expired-marker");

  function mockNextError(err: unknown) {
    return vi.spyOn(ContainerClient.prototype, "listBlobsFlat").mockReturnValue({
      byPage: () => ({
        next: () => Promise.reject(err),
      }),
    } as unknown as ReturnType<ContainerClient["listBlobsFlat"]>);
  }

  it("maps Azure invalid marker errors to invalid_cursor", async () => {
    for (const err of [
      Object.assign(new Error("InvalidMarker"), { statusCode: 400, details: { errorCode: "InvalidMarker" } }),
      Object.assign(new Error("The continuation token is out of range."), { statusCode: 400, details: { errorCode: "OutOfRangeInput" } }),
      Object.assign(new Error("Value for one of the query parameters specified in the request URI is invalid."), {
        statusCode: 400,
        details: { errorCode: "InvalidQueryParameterValue", QueryParameterName: "marker" },
      }),
      Object.assign(new Error("Invalid marker value"), { statusCode: 400, code: "InvalidQueryParameterValue" }),
    ]) {
      mockNextError(err);
      await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    }
  });

  it("keeps transient, throttled, auth, and unrelated 400 errors distinct from invalid_cursor", async () => {
    mockNextError(Object.assign(new Error("ServerBusy"), { statusCode: 503, details: { errorCode: "ServerBusy" } }));
    await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "azure_error" });

    mockNextError(Object.assign(new Error("TooManyRequests"), { statusCode: 429 }));
    await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "throttled" });

    mockNextError(Object.assign(new Error("AuthorizationFailure"), { statusCode: 403 }));
    await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "azure_error" });

    mockNextError(Object.assign(new Error("Invalid prefix"), {
      statusCode: 400,
      details: { errorCode: "InvalidQueryParameterValue", QueryParameterName: "prefix" },
    }));
    await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "azure_error" });

    // A generic 400 can describe another input, even when a cursor was sent.
    mockNextError(Object.assign(new Error("Out of range"), { statusCode: 400, details: { errorCode: "OutOfRangeInput" } }));
    await expect(store.list("routines/", { cursor })).rejects.toMatchObject({ code: "azure_error" });

    mockNextError(Object.assign(new Error("Out of range"), { statusCode: 400, details: { errorCode: "OutOfRangeInput" } }));
    await expect(store.list("routines/")).rejects.toMatchObject({ code: "azure_error" });
  });
});
