import { AnonymousCredential, BlockBlobClient } from "@azure/storage-blob";
import { expect, it, vi } from "vitest";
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
