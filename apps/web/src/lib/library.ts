/**
 * Typed client, query keys, streaming upload helper and live-event invalidation
 * for the Library routes in packages/core/src/api.ts.
 *
 * Kept in its own file so shared exports in api.ts / queryKeys.ts / events.ts stay untouched.
 */
import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { LibraryFile, LibraryLink, LibraryPatch, LibrarySend, LibrarySendResult, LibraryUsage, PublicDestination } from "@botyard/core";
import { ApiError, authedFetch, getFetch, request, SESSION_ENDED_MESSAGE, type List, type Ok } from "./api.ts";
import { apiUrl, authHeaders, captureSession, credentialMode, fetchCredentials } from "./connection.ts";
import { subscribeEvents } from "./events.ts";
import { openInSystemBrowser } from "./native.ts";
import { endSession } from "./session.ts";

const enc = encodeURIComponent;
/** Captured at module load so tests that swap fetch via mockApi() work with uploads too. */
const defaultFetch = getFetch();

export interface UploadProgress {
  loaded: number;
  total: number;
}

export interface UploadOptions {
  /** Overrides `file.name` in `?name=`. */
  name?: string;
  onProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}

export type UploadTransport = (file: File, options: UploadOptions) => Promise<LibraryFile>;

let uploadTransportOverride: UploadTransport | null = null;

/** Swaps the upload transport in tests. Pass null to restore the default. */
export function setLibraryUploadTransport(transport: UploadTransport | null): void {
  uploadTransportOverride = transport;
}

function toUploadError(status: number, data: unknown): ApiError {
  const e = (data as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  if (e && typeof e.message === "string") {
    return new ApiError(status, typeof e.code === "string" ? e.code : "error", e.message);
  }
  if (status === 413) return new ApiError(status, "too_large", "This file is larger than the maximum allowed size.");
  if (status === 507) return new ApiError(status, "quota_exceeded", "Your Library does not have enough space left for this file.");
  if (status === 404) return new ApiError(status, "not_found", "This isn't available on the server yet.");
  if (status === 401) return new ApiError(status, "unauthorized", SESSION_ENDED_MESSAGE);
  if (status === 403) return new ApiError(status, "forbidden", "You do not have permission to upload this file.");
  if (status === 502 || status === 503 || status === 504) {
    return new ApiError(status, "unavailable", `Couldn't reach the Botyard server (${status}). Check that it is running.`);
  }
  return new ApiError(status, "http_error", `The server returned an error (${status}).`);
}

/**
 * Streams a `File` directly as the raw HTTP request body with upload progress events.
 * Uses XMLHttpRequest because fetch() does not expose upload progress in browsers.
 */
export function uploadWithXhr(file: File, options: UploadOptions = {}): Promise<LibraryFile> {
  const { name = file.name, onProgress, signal } = options;
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Upload cancelled.", "AbortError"));
  }
  const session = captureSession();
  const url = apiUrl(`/api/library?name=${enc(name)}`);

  return new Promise<LibraryFile>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.withCredentials = fetchCredentials() === "include";
    xhr.setRequestHeader("Accept", "application/json");
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    for (const [k, v] of Object.entries(authHeaders())) {
      xhr.setRequestHeader(k, v);
    }

    const onAbort = () => xhr.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => signal?.removeEventListener("abort", onAbort);

    if (xhr.upload) {
      xhr.upload.onprogress = (e) => {
        const total = e.lengthComputable && e.total > 0 ? e.total : file.size;
        onProgress?.({ loaded: e.loaded, total });
      };
    }

    xhr.onload = () => {
      cleanup();
      let data: unknown;
      if (xhr.responseText) {
        try {
          data = JSON.parse(xhr.responseText);
        } catch {
          if (xhr.status >= 200 && xhr.status < 300) {
            reject(new ApiError(xhr.status, "bad_response", "The server sent a response the app could not read."));
            return;
          }
        }
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        if (xhr.status === 401) endSession("expired", session);
        reject(toUploadError(xhr.status, data));
        return;
      }
      onProgress?.({ loaded: file.size, total: file.size });
      resolve(data as LibraryFile);
    };

    xhr.onerror = () => {
      cleanup();
      reject(new ApiError(0, "network", "Could not reach the Botyard server. Check that it is running and the API address is right."));
    };

    xhr.onabort = () => {
      cleanup();
      reject(new DOMException("Upload cancelled.", "AbortError"));
    };

    xhr.send(file);
  });
}

async function uploadFile(file: File, options: UploadOptions = {}): Promise<LibraryFile> {
  if (uploadTransportOverride) return uploadTransportOverride(file, options);
  // In tests using mockApi() (which swaps fetch via setFetch), route through request() so mocks work directly.
  if (getFetch() !== defaultFetch || typeof XMLHttpRequest === "undefined") {
    const name = options.name ?? file.name;
    options.onProgress?.({ loaded: 0, total: file.size });
    const created = await request<LibraryFile>("POST", "/api/library", {
      query: { name },
      body: file,
      headers: { "Content-Type": file.type || "application/octet-stream" },
      signal: options.signal,
    });
    options.onProgress?.({ loaded: file.size, total: file.size });
    return created;
  }
  return uploadWithXhr(file, options);
}

/** Query keys for the Library feature. */
export const libraryQk = {
  all: ["library"] as const,
  lists: ["library", "list"] as const,
  list: (q = "") => ["library", "list", q] as const,
  detail: (id: string) => ["library", "detail", id] as const,
  usage: ["library", "usage"] as const,
  destinations: ["library", "destinations"] as const,
} as const;

export const libraryApi = {
  list: (q?: { q?: string; cursor?: string }, signal?: AbortSignal) =>
    request<List<LibraryFile>>("GET", "/api/library", { query: q, signal }),
  usage: (signal?: AbortSignal) => request<LibraryUsage>("GET", "/api/library/usage", { signal }),
  get: (id: string, signal?: AbortSignal) => request<LibraryFile>("GET", `/api/library/${enc(id)}`, { signal }),
  upload: uploadFile,
  /** Direct download URL (works with session cookies; bearer clients should use `download()`). */
  contentUrl: (id: string) => apiUrl(`/api/library/${enc(id)}/content`),
  /**
   * Downloads a file without reading it into memory: with a session cookie, a plain link; in apps signed in
   * with a bearer token (desktop, mobile), a short-lived link from the server opened in the system browser.
   */
  async download(id: string, name: string): Promise<void> {
    if (credentialMode() === "cookie") {
      const a = document.createElement("a");
      a.href = apiUrl(`/api/library/${enc(id)}/content`);
      a.download = name;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    const link = await request<LibraryLink>("POST", `/api/library/${enc(id)}/link`);
    openInSystemBrowser(link.url);
  },
  update: (id: string, patch: LibraryPatch) => request<LibraryFile>("PATCH", `/api/library/${enc(id)}`, { body: patch }),
  remove: (id: string) => request<Ok>("DELETE", `/api/library/${enc(id)}`),
  send: (id: string, input: LibrarySend) => request<LibrarySendResult>("POST", `/api/library/${enc(id)}/send`, { body: input }),
  destinations: (signal?: AbortSignal) => request<List<PublicDestination>>("GET", "/api/destinations", { signal }),
} as const;

/** Refreshes Library queries whenever a `library.changed` live event arrives. */
export function useLibraryEvents(): void {
  const client = useQueryClient();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changedIds = new Set<string>();
    const off = subscribeEvents((e) => {
      if (e.type !== "library.changed") return;
      changedIds.add(e.fileId);
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        const ids = [...changedIds];
        changedIds.clear();
        void client.invalidateQueries({ queryKey: libraryQk.lists });
        void client.invalidateQueries({ queryKey: libraryQk.usage });
        for (const id of ids) {
          void client.invalidateQueries({ queryKey: libraryQk.detail(id) });
        }
      }, 100);
    });
    return () => {
      off();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [client]);
}
