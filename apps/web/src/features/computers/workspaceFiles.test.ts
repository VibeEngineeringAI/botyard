import { afterEach, expect, it, vi } from "vitest";
import { getFetch, setFetch } from "../../lib/api.ts";
import { downloadWorkspaceFile, uploadWorkspaceFile, InterruptedUpload } from "./workspaceFiles.ts";

const original = getFetch();
afterEach(() => setFetch(original));

it("sends binary chunks in order, including the final short block, before publishing", async () => {
  const calls: string[] = [];
  const size = 32768 + 65536 + 13;
  const progress = vi.fn();
  setFetch(async (url, init) => {
    if (init?.body instanceof Blob) {
      calls.push(String(url).split("/").pop() + "/" + init.body.size);
      return Response.json({ offset: Number(String(url).split("/").pop()) + init.body.size });
    }
    calls.push(JSON.parse(String(init?.body)).action);
    return Response.json({ id: "staged" });
  });
  await uploadWorkspaceFile("a", "/tmp", new File([new Uint8Array(size)], "a"), { onProgress: progress });
  expect(calls).toEqual(["upload", "0/32768", "32768/65536", "98304/13", "finish"]);
  expect(progress.mock.calls).toEqual([[32768, size], [98304, size], [size, size]]);
});

it("discards the staged object when an acknowledgement is incomplete", async () => {
  const actions: string[] = [];
  setFetch(async (_, init) => {
    if (typeof init?.body === "string") actions.push(JSON.parse(init.body).action);
    return Response.json({ id: "staged", offset: 10 });
  });
  await expect(uploadWorkspaceFile("a", "/tmp", new File([new Uint8Array(65536)], "a"), {})).rejects.toThrow("incomplete");
  expect(actions).toEqual(["upload", "close"]);
});

it("checks the byte count before saving a streamed download", async () => {
  const data = new Uint8Array(300000);
  const reply = (size: number) => new Response(data, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(size) } });
  setFetch(async () => reply(data.length));
  expect((await downloadWorkspaceFile("a", "/tmp/a", data.length, {})).size).toBe(data.length);
  setFetch(async () => reply(data.length + 1));
  await expect(downloadWorkspaceFile("a", "/tmp/a", data.length, {})).rejects.toThrow("interrupted");
});

it("reconciles a lost chunk reply and lost finish reply without sending either twice", async () => {
  const file = new File([new Uint8Array(81920)], "lost.bin");
  const offsets: number[] = [];
  const actions: string[] = [];
  let offset = 0;
  let complete = false;
  setFetch(async (url, init) => {
    if (init?.body instanceof Blob) {
      offsets.push(Number(String(url).split("/").pop()));
      offset += init.body.size;
      if (offsets.length === 1) throw new TypeError("Offline");
      return Response.json({ offset });
    }
    const { action } = JSON.parse(String(init?.body));
    actions.push(action);
    if (action === "finish") {
      complete = true;
      throw new TypeError("Reply lost");
    }
    if (action === "status") return Response.json({ path: "/tmp/lost.bin", size: file.size, offset, state: complete ? "complete" : "uploading" });
    return Response.json({ id: "staged" });
  });
  await uploadWorkspaceFile("a", "/tmp", file, {});
  expect(offsets).toEqual([0, 32768, 49152, 65536]);
  expect(actions).toEqual(["upload", "status", "finish", "status"]);
});

it("reselects identical content and resumes, but never joins different files with identical metadata", async () => {
  const data = new Uint8Array(96000);
  const file = () => new File([data.slice()], "resume.bin", { lastModified: 1234 });
  const ids: string[] = [];
  const chunks: string[] = [];
  setFetch(async (url, init) => {
    if (init?.body instanceof Blob) {
      const key = String(url).split("/").slice(-2).join("/");
      chunks.push(key);
      return Response.json({ offset: Number(key.split("/")[1]) + init.body.size });
    }
    const { action, id } = JSON.parse(String(init?.body));
    if (action === "status") {
      expect(id).toBe("first");
      return Response.json({ offset: 32768, size: data.length, path: "/tmp/resume.bin", state: "uploading" });
    }
    if (action === "upload") ids.push(ids.length ? "different" : "first");
    return Response.json({ id: ids.at(-1) });
  });
  const pause = new AbortController();
  await expect(uploadWorkspaceFile("a", "/tmp", file(), {
    signal: pause.signal, onProgress: () => pause.abort("pause"),
  })).rejects.toBeInstanceOf(InterruptedUpload);
  data[42000] = 1;
  await uploadWorkspaceFile("a", "/tmp", file(), {});
  data[42000] = 0;
  await uploadWorkspaceFile("a", "/tmp", file(), {});
  expect(ids).toEqual(["first", "different"]);
  expect(chunks).toEqual(["first/0", "different/0", "different/32768", "first/32768", "first/65536"]);
});

it("cancels pending retries and discards the upload exactly once", async () => {
  const abort = new AbortController();
  const actions: string[] = [];
  setFetch(async (_, init) => {
    if (init?.body instanceof Blob) return Response.json({}, { status: 503 });
    actions.push(JSON.parse(String(init?.body)).action);
    return Response.json({ id: "aborted" });
  });
  await expect(uploadWorkspaceFile("a", "/tmp", new File([new Uint8Array(90000)], "cancel.bin"), {
    signal: abort.signal,
    onPhase: phase => { if (phase === "retrying") abort.abort(); },
  })).rejects.toMatchObject({ name: "AbortError" });
  expect(actions).toEqual(["upload", "close"]);
});

it("restarts interrupted downloads from the beginning without mixing versions", async () => {
  const total = 240000;
  let attempts = 0;
  setFetch(async () => {
    const data = ++attempts === 1 ? new Uint8Array(100).fill(1) : new Uint8Array(total).fill(2);
    return new Response(data, { headers: { "Content-Length": String(total), "Content-Type": "application/octet-stream" } });
  });
  const blob = await downloadWorkspaceFile("a", "/tmp/file", total, {});
  expect(blob.size).toBe(total);
  expect(new Uint8Array(await blob.arrayBuffer()).every(byte => byte === 2)).toBe(true);
  expect(attempts).toBe(2);
});
