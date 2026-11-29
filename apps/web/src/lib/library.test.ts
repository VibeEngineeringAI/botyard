import { afterEach, describe, expect, it, vi } from "vitest";
import type { LibraryFile, LibrarySendResult, LibraryUsage, PublicDestination } from "@botyard/core";
import { ApiError } from "./api.ts";
import { libraryApi, setLibraryUploadTransport, uploadWithXhr } from "./library.ts";
import { setApiBaseUrl } from "./connection.ts";
import { apiError, mockApi, resetFetch } from "../test/mockApi.ts";

afterEach(() => {
  resetFetch();
  setLibraryUploadTransport(null);
  vi.unstubAllGlobals();
});

const sampleFile: LibraryFile = {
  id: "lib_01",
  ownerId: "u_1",
  name: "episode.mp4",
  contentType: "video/mp4",
  bytes: 1024,
  sha256: "abc",
  source: { type: "upload" },
  pinned: false,
  expiresAt: Date.now() + 12 * 86_400_000,
  createdAt: Date.now() - 3600_000,
  updatedAt: Date.now() - 3600_000,
};

describe("libraryApi", () => {
  it("calls list, usage, update, remove, send and destinations with the contract routes", async () => {
    const usage: LibraryUsage = { bytes: 1024, files: 1, quotaBytes: 10_000, maxFileBytes: 5_000, retentionDays: 30 };
    const dest: PublicDestination = {
      id: "ferrofin",
      name: "Ferrofin media",
      description: "Media server folders",
      kind: "folder",
      folders: ["shows", "movies"],
      subfolders: true,
      access: "everyone",
      requireApproval: true,
      maxFileMiB: 20_480,
    };
    const sendResult: LibrarySendResult = {
      destination: "ferrofin",
      destinationName: "Ferrofin media",
      path: "shows/Season 01/episode.mp4",
      bytes: 1024,
      next: "Scan the Shows library.",
    };

    const api = mockApi({
      "GET /api/library": (_b, url) => ({
        items: [sampleFile],
        cursor: url.searchParams.get("q") ? undefined : "next_1",
      }),
      "GET /api/library/usage": () => usage,
      "PATCH /api/library/:id": (body) => ({ ...sampleFile, ...(body as object) }),
      "DELETE /api/library/:id": () => ({ ok: true }),
      "POST /api/library/:id/send": () => sendResult,
      "GET /api/destinations": () => ({ items: [dest] }),
    });

    const listed = await libraryApi.list({ q: "ep", cursor: "c1" });
    expect(listed.items).toHaveLength(1);
    expect(api.calls[0]?.path).toBe("/api/library");

    expect(await libraryApi.usage()).toEqual(usage);
    expect((await libraryApi.update("lib_01", { name: "renamed.mp4", pinned: true })).pinned).toBe(true);
    expect(await libraryApi.send("lib_01", { destination: "ferrofin", folder: "shows/Season 01", name: "episode.mp4" })).toEqual(sendResult);
    expect((await libraryApi.destinations()).items).toEqual([dest]);
    expect(await libraryApi.remove("lib_01")).toEqual({ ok: true });
    expect(libraryApi.contentUrl("lib_01")).toBe("/api/library/lib_01/content");
  });

  it("propagates 413 and 507 server errors on upload", async () => {
    mockApi({
      "POST /api/library": () => apiError(413, "too_large", "File exceeds the 500 MiB upload limit."),
    });
    const file = new File(["hello"], "big.bin", { type: "application/octet-stream" });
    await expect(libraryApi.upload(file)).rejects.toMatchObject({
      status: 413,
      code: "too_large",
      message: "File exceeds the 500 MiB upload limit.",
    });

    mockApi({
      "POST /api/library": () => apiError(507, "quota_exceeded", "Your Library is full. Delete files to free up space."),
    });
    await expect(libraryApi.upload(file)).rejects.toMatchObject({
      status: 507,
      code: "quota_exceeded",
      message: "Your Library is full. Delete files to free up space.",
    });
  });
});

describe("uploadWithXhr", () => {
  class FakeXhr {
    static last: FakeXhr | null = null;
    method = "";
    url = "";
    withCredentials = false;
    headers = new Map<string, string>();
    body: unknown = null;
    status = 201;
    responseText = "";
    aborted = false;
    upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;

    constructor() {
      FakeXhr.last = this;
    }
    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(k: string, v: string) {
      this.headers.set(k, v);
    }
    send(body: unknown) {
      this.body = body;
    }
    abort() {
      this.aborted = true;
      this.onabort?.();
    }
  }

  it("streams the raw File, reports upload progress, and resolves the created LibraryFile", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const file = new File(["0123456789"], "clip one.mp4", { type: "video/mp4" });
    const progress: { loaded: number; total: number }[] = [];

    const promise = uploadWithXhr(file, { onProgress: (p) => progress.push(p) });
    const xhr = FakeXhr.last!;
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("/api/library?name=clip%20one.mp4");
    expect(xhr.headers.get("Content-Type")).toBe("video/mp4");
    expect(xhr.body).toBe(file);

    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 });
    xhr.status = 201;
    xhr.responseText = JSON.stringify(sampleFile);
    xhr.onload?.();

    const created = await promise;
    expect(created.id).toBe("lib_01");
    expect(progress).toEqual([
      { loaded: 5, total: 10 },
      { loaded: 10, total: 10 },
    ]);
  });

  it("surfaces server 507 error message and supports abort", async () => {
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const file = new File(["abc"], "clip.mp4", { type: "video/mp4" });

    const p1 = uploadWithXhr(file);
    const xhr1 = FakeXhr.last!;
    xhr1.status = 507;
    xhr1.responseText = JSON.stringify({ error: { code: "quota_exceeded", message: "Not enough quota left." } });
    xhr1.onload?.();
    await expect(p1).rejects.toEqual(new ApiError(507, "quota_exceeded", "Not enough quota left."));

    const ac = new AbortController();
    const p2 = uploadWithXhr(file, { signal: ac.signal });
    const xhr2 = FakeXhr.last!;
    ac.abort();
    expect(xhr2.aborted).toBe(true);
    await expect(p2).rejects.toThrow("Upload cancelled.");
  });
});

describe("libraryApi.download", () => {
  afterEach(() => {
    setApiBaseUrl(null);
    delete (globalThis as { botyardDesktop?: unknown }).botyardDesktop;
  });

  it("asks for a short-lived link and opens it outside the app when signed in with a token, never reading the file", async () => {
    setApiBaseUrl("https://botyard.example.com");
    const openExternal = vi.fn(async () => {});
    (globalThis as { botyardDesktop?: unknown }).botyardDesktop = { openExternal };
    const calls: string[] = [];
    mockApi({
      "POST /api/library/lib_01/link": () => {
        calls.push("link");
        return { url: "https://botyard.example.com/api/library/download/tok", expiresAt: Date.now() + 300_000 };
      },
      "GET /api/library/lib_01/content": () => {
        calls.push("content");
        return {};
      },
    });
    await libraryApi.download("lib_01", "episode.mp4");
    expect(calls).toEqual(["link"]);
    expect(openExternal).toHaveBeenCalledWith("https://botyard.example.com/api/library/download/tok");
  });
});
