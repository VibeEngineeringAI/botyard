import { authedFetch, request } from "../../lib/api.ts";
import { apiUrl } from "../../lib/connection.ts";
import { assertCurrentSession, withinSession } from "../../lib/session.ts";
import { CHUNK_BYTES, joinPath, nameProblem, readFile, type TransferOptions } from "./guestFiles.ts";
import { UPLOAD_CHUNK_BYTES, uploadFile } from "./guestUpload.ts";

export const TRANSFER_LIMIT = 256 * 1024 * 1024;
const block = 512 * 1024;
export const workspaceUrl = (computerId: string) => "/api/computers/" + encodeURIComponent(computerId) + "/workspace";

function check(options: TransferOptions) {
  options.signal?.throwIfAborted();
  if (options.mayRun && !options.mayRun()) throw new Error("The computer was stopped before this finished.");
}

export function uploadWorkspaceFile(computerId: string, folder: string, file: File, options: TransferOptions) {
  if (file.size <= UPLOAD_CHUNK_BYTES) return uploadFile(computerId, folder, file, options);
  return withinSession(async session => {
    const problem = nameProblem(file.name);
    if (problem) throw new Error(problem);
    if (file.size > TRANSFER_LIMIT) throw new Error("It is over 256 MiB, the most that can be uploaded here.");
    const url = workspaceUrl(computerId);
    const signal = AbortSignal.any([session.signal, ...(options.signal ? [options.signal] : [])]);
    check(options);
    const { id } = await request<{ id: string }>("POST", url, {
      body: { action: "upload", path: joinPath(folder, file.name), size: file.size }, signal,
    });
    try {
      for (let offset = 0; offset < file.size; offset += block) {
        assertCurrentSession(session);
        check(options);
        const end = Math.min(offset + block, file.size);
        const ack = await request<{ offset: number }>("POST", url + "/" + id + "/" + offset, {
          body: file.slice(offset, end, "application/octet-stream"), signal,
        });
        if (ack.offset !== end) throw new Error("The server received an incomplete file.");
        options.onProgress?.(end, file.size);
      }
      assertCurrentSession(session);
      check(options);
      await request("POST", url, { body: { action: "finish", id }, signal });
    } catch (error) {
      // Cancellation stops the transfer, but still allow the server to discard staged bytes.
      if (!session.signal.aborted) void request("POST", url, { body: { action: "close", id }, signal: session.signal }).catch(() => {
        // Disconnected uploads also expire on the server.
      });
      throw error;
    }
  });
}

export function downloadWorkspaceFile(computerId: string, path: string, size: number, options: TransferOptions) {
  if (size <= CHUNK_BYTES) return readFile(computerId, path, options);
  return withinSession(async session => {
    check(options);
    const signal = AbortSignal.any([session.signal, ...(options.signal ? [options.signal] : [])]);
    const response = await authedFetch(apiUrl(workspaceUrl(computerId)), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "download", path }), signal,
    });
    if (!response.ok && response.headers.get("Content-Type")?.includes("application/json")) {
      const result = await response.json() as { error?: { message?: string } };
      throw new Error(result.error?.message || "The computer couldn't send this file.");
    }
    const total = Number(response.headers.get("Content-Length"));
    if (!response.ok || !response.body || response.headers.get("Content-Type") !== "application/octet-stream" ||
      !Number.isSafeInteger(total) || total < 1 || total > TRANSFER_LIMIT) {
      await response.body?.cancel();
      throw new Error("Couldn't download this file. Refresh the folder and try again.");
    }
    const reader = response.body.getReader();
    const parts: BlobPart[] = [];
    let done = 0;
    try {
      while (done < total) {
        const chunk = await reader.read();
        assertCurrentSession(session);
        check(options);
        if (chunk.done || done + chunk.value.length > total) throw new Error("The download was interrupted.");
        parts.push(chunk.value);
        done += chunk.value.length;
        options.onProgress?.(done, total);
      }
      if (!(await reader.read()).done) throw new Error("The file size changed during download.");
      return new Blob(parts, { type: "application/octet-stream" });
    } finally {
      await reader.cancel();
    }
  });
}
