import { afterEach, expect, it, vi } from "vitest";
import { getFetch, setFetch } from "../../lib/api.ts";
import { downloadWorkspaceFile, uploadWorkspaceFile } from "./workspaceFiles.ts";

const original = getFetch();
afterEach(() => setFetch(original));

it("sends binary chunks in order, including the final short block, before publishing", async () => {
  const calls: string[] = [];
  const size = 524288 + 13;
  const progress = vi.fn();
  setFetch(async (url, init) => {
    if (init?.body instanceof Blob) {
      calls.push(String(url).split("/").pop() + "/" + init.body.size);
      return Response.json({ offset: calls.length === 2 ? 524288 : size });
    }
    calls.push(JSON.parse(String(init?.body)).action);
    return Response.json({ id: "staged" });
  });
  await uploadWorkspaceFile("a", "/tmp", new File([new Uint8Array(size)], "a"), { onProgress: progress });
  expect(calls).toEqual(["upload", "0/524288", "524288/13", "finish"]);
  expect(progress.mock.calls).toEqual([[524288, size], [size, size]]);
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
