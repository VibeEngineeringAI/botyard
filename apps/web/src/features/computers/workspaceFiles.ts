import { ApiError, authedFetch, request } from "../../lib/api.ts";
import { apiUrl } from "../../lib/connection.ts";
import { assertCurrentSession, isCurrentSession, withinSession } from "../../lib/session.ts";
import { CHUNK_BYTES, joinPath, nameProblem, readFile, type TransferOptions } from "./guestFiles.ts";
import { checkpoint, forgetUpload, rememberUpload, resumeKey } from "./uploadResume.ts";
import { UPLOAD_CHUNK_BYTES, uploadFile } from "./guestUpload.ts";

export const TRANSFER_LIMIT = 256 * 1024 * 1024;
export const workspaceUrl = (computerId: string) => "/api/computers/" + encodeURIComponent(computerId) + "/workspace";

function check(options: TransferOptions) {
  options.signal?.throwIfAborted();
  if (options.mayRun && !options.mayRun()) throw new Error("The computer was stopped before this finished.");
}

export type TransferPhase = "checking" | "uploading" | "retrying" | "saving" | "downloading";
export interface WorkspaceTransferOptions extends TransferOptions {
  onPhase?: (phase: TransferPhase) => void;
}

export class InterruptedUpload extends Error {
  readonly discard: () => void;
  readonly offset: number;
  constructor(message: string, offset: number, discard: () => void) {
    super(message);
    this.offset = offset;
    this.discard = discard;
  }
}

const initialBlock = 32 * 1024;
const minBlock = 8 * 1024;
const maxBlock = 512 * 1024;
const maxRetries = 4;
interface Status {
  path: string;
  size: number;
  offset: number;
  state: "uploading" | "finishing" | "complete";
}

function retryable(error: unknown) {
  return error instanceof ApiError && (error.isNetwork || [408, 429, 500, 502, 503, 504].includes(error.status))
    || error instanceof DOMException && error.name === "TimeoutError";
}

function backoff(attempt: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    function stop() {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      window.removeEventListener("online", stop);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    }
    const timer = setTimeout(stop, 500 * 2 ** attempt);
    signal.addEventListener("abort", stop, { once: true });
    window.addEventListener("online", stop, { once: true });
  });
}

export function uploadWorkspaceFile(computerId: string, folder: string, file: File, options: WorkspaceTransferOptions) {
  if (file.size <= UPLOAD_CHUNK_BYTES) return uploadFile(computerId, folder, file, options);
  return withinSession(async session => {
    const problem = nameProblem(file.name);
    if (problem) throw new Error(problem);
    if (file.size > TRANSFER_LIMIT) throw new Error("It is over 256 MiB, the most that can be uploaded here.");
    const url = workspaceUrl(computerId);
    const path = joinPath(folder, file.name);
    const signal = AbortSignal.any([session.signal, ...(options.signal ? [options.signal] : [])]);
    check(options);
    options.onPhase?.("checking");
    const key = await resumeKey(url, path, file, signal);
    let id = checkpoint(key);
    let offset = 0;
    let block = initialBlock;
    let ceiling = maxBlock;
    let retries = 0;
    let reconcile = !!id;
    let finishing = false;
    const discard = () => {
      if (!id) return;
      forgetUpload(key, id);
      if (isCurrentSession(session)) {
        void request("POST", url, { body: { action: "close", id }, signal: session.signal }).catch(() => {
          // An unreachable server will discard abandoned uploads on expiry.
        });
      }
    };
    const send = <T,>(body: object | Blob, endpoint = url, timeout = 12000) => {
      assertCurrentSession(session);
      check(options);
      return request<T>("POST", endpoint, { body, signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
    };

    try {
      for (;;) {
        try {
          if (reconcile && id) {
            // A timeout may mean the acknowledgement was lost after a successful write.
            let status: Status;
            try {
              status = await send<Status>({ action: "status", id });
            } catch (error) {
              if (!(error instanceof ApiError && error.isNotFound)) throw error;
              forgetUpload(key, id);
              if (finishing) throw new Error("Couldn't confirm the upload. Refresh the folder before trying again.");
              id = undefined;
              offset = 0;
              reconcile = false;
              continue;
            }
            if (status.path !== path || status.size !== file.size || !Number.isSafeInteger(status.offset)
              || status.offset < 0 || status.offset > file.size || !["uploading", "finishing", "complete"].includes(status.state)
              || (status.state !== "uploading" && status.offset !== file.size)) {
              throw new Error("The server returned an invalid upload position.");
            }
            if (status.offset > offset) retries = 0;
            offset = status.offset;
            options.onProgress?.(offset, file.size);
            if (status.state === "complete") {
              forgetUpload(key, id);
              return;
            }
            reconcile = false;
          }
          if (!id) {
            const created = await send<{ id: string }>({ action: "upload", path, size: file.size });
            id = created.id;
            rememberUpload(key, id);
          }
          if (offset === file.size) {
            finishing = true;
            options.onPhase?.("saving");
            await send({ action: "finish", id }, url, 350000);
            forgetUpload(key, id);
            return;
          }

          options.onPhase?.("uploading");
          const end = Math.min(offset + block, file.size);
          const started = performance.now();
          const ack = await send<{ offset: number }>(file.slice(offset, end, "application/octet-stream"),
            url + "/" + encodeURIComponent(id) + "/" + offset, 7000);
          if (ack.offset !== end) throw new Error("The server received an incomplete file.");
          offset = end;
          retries = 0;
          options.onProgress?.(offset, file.size);
          const elapsed = performance.now() - started;
          if (elapsed > 1200) ceiling = Math.max(minBlock, block / 2);
          block = Math.min(ceiling, elapsed < 300 ? block * 2 : block);
        } catch (error) {
          signal.throwIfAborted();
          const conflict = !finishing && error instanceof ApiError && error.status === 409 && error.code === "offset";
          if (!retryable(error) && !conflict) throw error;
          if (retries >= maxRetries) {
            throw new InterruptedUpload("Connection interrupted. Resume when you're back online.", offset, discard);
          }
          reconcile = !!id;
          block = ceiling = Math.max(minBlock, block / 2);
          options.onPhase?.("retrying");
          await backoff(retries++, signal);
        }
      }
    } catch (error) {
      if (isCurrentSession(session) && signal.aborted && options.signal?.reason === "pause" && !finishing) {
        throw new InterruptedUpload("Upload paused.", offset, discard);
      }
      if (!(error instanceof InterruptedUpload)) discard();
      throw error;
    }
  });
}

export function downloadWorkspaceFile(computerId: string, path: string, size: number, options: WorkspaceTransferOptions) {
  if (size <= CHUNK_BYTES) return readFile(computerId, path, options);
  return withinSession(async session => {
    check(options);
    const signal = AbortSignal.any([session.signal, ...(options.signal ? [options.signal] : [])]);
    for (let attempt = 0; ; attempt++) {
      try {
        options.onPhase?.("downloading");
        return await downloadAttempt();
      } catch (error) {
        signal.throwIfAborted();
        if (attempt >= 2 || (!retryable(error) && !(error instanceof TypeError))) throw error;
        // Get a new export. Combining a partial file with a newer export could silently corrupt it.
        options.onPhase?.("retrying");
        await backoff(attempt, signal);
        assertCurrentSession(session);
        check(options);
        options.onProgress?.(0, size);
      }
    }

    async function downloadAttempt() {
      const response = await authedFetch(apiUrl(workspaceUrl(computerId)), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "download", path }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(360000)]),
      });
      if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
        await response.body?.cancel();
        throw new ApiError(response.status, "download", "The download was interrupted. Try again.");
      }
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
          if (chunk.done) throw new ApiError(0, "truncated", "The download was interrupted.");
          if (done + chunk.value.length > total) throw new Error("The file size changed during download.");
          parts.push(chunk.value);
          done += chunk.value.length;
          options.onProgress?.(done, total);
        }
        if (!(await reader.read()).done) throw new Error("The file size changed during download.");
        return new Blob(parts, { type: "application/octet-stream" });
      } finally {
        await reader.cancel().catch(() => { /* An errored stream is already closed. */ });
      }
    }
  });
}
