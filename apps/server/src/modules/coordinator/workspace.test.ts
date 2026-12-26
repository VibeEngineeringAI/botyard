import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerSpec, keys } from "@botyard/core";
import { expect, it, vi } from "vitest";
import { createTestApp } from "../../app.ts";
import { setSessionId, TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import coordinator from "./index.ts";

it("restricts workspace requests and staging to the owning admin and computer", async () => {
  const server = await createTestApp({ modules: [coordinator], config: { env: { BOTYARD_COMPUTERS: "mock" } } });
  const url = "/api/computers/a/workspace";
  const call = (body: object, userId = "alice", role = "admin", path = url) => server.app.request(path, {
    method: "POST", headers: { [TEST_VIEWER_HEADER]: JSON.stringify({ role, userId }), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    const upload = { action: "upload", size: 32, path: "/tmp/a" };
    expect((await call(upload, "alice", "member")).status).toBe(403);
    expect((await call(upload, "alice", "member", url + "/id/0")).status).toBe(403);
    expect((await call({ ...upload, size: 256 * 1024 * 1024 + 1 })).status).toBe(400);
    expect((await call({ ...upload, path: "/tmp/../etc/a" })).status).toBe(400);
    expect((await call({ ...upload, path: "/etc/a" })).status).toBe(403);
    const { id } = await (await call(upload)).json() as { id: string };
    const close = { action: "close", id };
    expect((await call({ action: "status", id }, "bob")).status).toBe(404);
    expect((await call({ action: "status", id }, "alice", "admin", "/api/computers/b/workspace")).status).toBe(404);
    expect((await call(close, "bob")).status).toBe(404);
    expect((await call(close, "alice", "admin", "/api/computers/b/workspace")).status).toBe(404);
    expect((await call(close)).status).toBe(200);
    expect((await call(close)).status).toBe(404);
  } finally { await server.close(); }
});

function checkpoint() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture() {
  let now = Date.now();
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-workspace-"));
  const server = await createTestApp({
    modules: [{
      name: "test-session",
      setup(app) {
        app.use("/api/*", async (c, next) => {
          setSessionId(c, c.req.header("test-session") ?? "first");
          return next();
        });
      },
    }, coordinator],
    now: () => now,
    config: { dataDir, env: { BOTYARD_COMPUTERS: "mock" } },
  });
  await server.ctx.docs.put(keys.workspace, keys.bot("qa"), { id: "qa", name: "QA", computer: ComputerSpec.parse({}) });
  const service = server.ctx.services.coordinator!;
  const vm = await service.start("qa");
  const url = "/api/computers/" + vm.id + "/workspace";
  const post = (body: object, signal?: AbortSignal, session = "first") => server.app.request(url, {
    method: "POST", headers: { "content-type": "application/json", "test-session": session }, body: JSON.stringify(body), signal,
  });
  const path = "/home/user/test.bin";
  const start = async (size: number, target = path) => {
    const res = await post({ action: "upload", size, path: target });
    expect(res.status).toBe(200);
    return (await res.json() as { id: string }).id;
  };
  const send = (id: string, offset: number, data: number[] | ReadableStream<Uint8Array>) => server.app.request(url + "/" + id + "/" + offset, {
    method: "POST", ...(Array.isArray(data) ? { body: new Uint8Array(data) } : { body: data, duplex: "half" }),
  });
  const contents = async () => {
    const res = await post({ action: "download", path });
    expect(res.status).toBe(200);
    return Array.from(new Uint8Array(await res.arrayBuffer()));
  };
  const close = async () => {
    await server.close();
    await rm(dataDir, { force: true, recursive: true });
  };
  function pauseImport() {
    const begun = checkpoint();
    const resume = checkpoint();
    const get = server.ctx.objects.get.bind(server.ctx.objects);
    const reads = vi.spyOn(server.ctx.objects, "get").mockImplementationOnce(async key => {
      begun.resolve();
      await resume.promise;
      return get(key);
    });
    return { begun, resume, reads };
  }
  return { post, start, send, contents, path, close, pauseImport, objects: server.ctx.objects, advance: (ms: number) => { now += ms; } };
}

it("resumes at the committed byte offset, rejects a stale retry and keeps only a short-lived completion receipt", async () => {
  const f = await fixture();
  try {
    const id = await f.start(5);
    const status = { action: "status", id };
    const finish = { action: "finish", id };
    expect(await (await f.post(status)).json()).toEqual({ path: f.path, offset: 0, size: 5, state: "uploading" });
    expect((await f.send(id, 0, [12, 13])).status).toBe(200);
    expect((await f.post(status, undefined, "other")).status).toBe(404);
    expect(await (await f.post(status)).json()).toMatchObject({ offset: 2 });
    expect((await f.send(id, 0, [14, 15, 16, 17])).status).toBe(409);
    expect((await f.send(id, 4, [16])).status).toBe(409);
    expect((await f.send(id, 2, [14, 15, 16])).status).toBe(200);
    expect((await f.post(finish)).status).toBe(200);
    expect((await f.post(finish)).status).toBe(200);
    expect(await f.contents()).toEqual([12, 13, 14, 15, 16]);
    expect(await f.objects.head("computer-transfers/" + id)).toBeNull();
    expect(await (await f.post(status)).json()).toEqual({ path: f.path, offset: 5, size: 5, state: "complete" });
    expect((await f.post(status, undefined, "other")).status).toBe(404);
    expect((await f.post(finish, undefined, "other")).status).toBe(404);
    const pending = await f.start(5);
    await f.send(pending, 0, [1]);
    f.advance(600_001);
    expect((await f.post(status)).status).toBe(404);
    expect((await f.post(finish)).status).toBe(404);
    expect((await f.post({ action: "status", id: pending })).status).toBe(404);
    expect((await f.send(pending, 1, [2])).status).toBe(404);
  } finally { await f.close(); }
});

it("accepts a smaller retry while the old body is stalled and discards the late bytes", async () => {
  const f = await fixture();
  const begun = checkpoint();
  const resume = checkpoint();
  try {
    const id = await f.start(3);
    const delayed = f.send(id, 0, new ReadableStream<Uint8Array>({
      async pull(controller) {
        begun.resolve();
        await resume.promise;
        controller.enqueue(Uint8Array.of(8, 9, 10));
        controller.close();
      },
    }, { highWaterMark: 0 }));
    await begun.promise;
    expect((await f.send(id, 0, [1])).status).toBe(200);
    resume.resolve();
    expect((await delayed).status).toBe(409);
    expect((await f.send(id, 1, [2, 3])).status).toBe(200);
    expect((await f.post({ action: "finish", id })).status).toBe(200);
    expect(await f.contents()).toEqual([1, 2, 3]);
  } finally { resume.resolve(); await f.close(); }
});

it("shares a single guest import across concurrent finishes even when the initiating HTTP client leaves", async () => {
  const f = await fixture();
  const { begun, resume, reads } = f.pauseImport();
  try {
    const id = await f.start(1);
    await f.send(id, 0, [45]);
    const client = new AbortController();
    const first = f.post({ action: "finish", id }, client.signal);
    await begun.promise;
    client.abort();
    expect(await (await f.post({ action: "status", id })).json()).toMatchObject({ state: "finishing", offset: 1 });
    const second = f.post({ action: "finish", id });
    expect((await f.send(id, 1, [99])).status).toBe(409);
    resume.resolve();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(await f.contents()).toEqual([45]);
  } finally { resume.resolve(); await f.close(); }
});

it("cancels a pending import before publication and never resurrects it on retry", async () => {
  const f = await fixture();
  const { begun, resume } = f.pauseImport();
  try {
    const id = await f.start(1);
    await f.send(id, 0, [45]);
    const finish = f.post({ action: "finish", id });
    await begun.promise;
    const close = f.post({ action: "close", id });
    expect((await f.post({ action: "status", id })).status).toBe(404);
    resume.resolve();
    expect((await finish).status).toBe(409);
    expect((await close).status).toBe(200);
    expect((await f.post({ action: "finish", id })).status).toBe(404);
    expect(await f.objects.head("computer-transfers/" + id)).toBeNull();
    expect((await f.post({ action: "download", path: f.path })).status).toBe(422);
  } finally { resume.resolve(); await f.close(); }
});
