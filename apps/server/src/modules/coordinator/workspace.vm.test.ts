import { FsObjectStore } from "@botyard/storage-local";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ComputerSpec, keys } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import coordinator from "./index.ts";

it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("retains an interactive PTY and transfers binary files in Alpine", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-workspace-vm-"));
  const server = await createTestApp({ modules: [coordinator], objects: new FsObjectStore({ root: join(dataDir, "objects") }), config: { dataDir, env: { BOTYARD_COMPUTERS: "unkernel" } } });
  try {
    await server.ctx.docs.put(keys.workspace, keys.bot("real"), { id: "real", name: "Alpine", computer: ComputerSpec.parse({ network: false, diskMiB: 768 }) });
    const lease = await server.ctx.services.coordinator!.acquire("real", { holder: "test" });
    const url = "/api/computers/" + lease.computerId + "/workspace";
    const post = (body: object) => server.app.request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const ok = async (body: object) => {
      const res = await post(body);
      if (!res.ok) throw new Error(res.status + " " + await res.text());
      return res.json() as Promise<{ id: string; cursor: number; data: string; ended: boolean }>;
    };
    const { id } = await ok({ action: "open", cols: 80, rows: 24 });
    let cursor = 0;
    const output = async (target: string) => {
      let text = "";
      for (let i = 0; i < 100; i++) {
        const chunk = await ok({ action: "read", id, cursor });
        cursor = chunk.cursor;
        text += Buffer.from(chunk.data, "base64").toString();
        if (text.includes(target) || chunk.ended || !chunk.data) break;
      }
      expect(text).toContain(target);
    };
    const input = (data: string) => ok({ action: "input", id, data });
    await input("cd /tmp && export CHECK=hello && test -t 0 && echo $CHECK-tty\r");
    await output("hello-tty");
    await ok({ action: "resize", id, cols: 92, rows: 32 });
    await input("stty size; echo $CHECK:$PWD\r");
    await output("hello:/tmp");
    const replay = await ok({ action: "read", id, cursor: 0 });
    expect(Buffer.from(replay.data, "base64").toString()).toContain("32 92");
    await input("PS1=ready; echo $CHECK-start; sleep 60\r");
    await output("hello-start");
    await input("\x03");
    await output("ready");
    await input("echo $CHECK-interrupt\r");
    await output("hello-interrupt");
    await input("head -c 160000 /dev/zero; echo $CHECK-finished\r");
    await output("hello-finished");
    const bounded = await ok({ action: "read", id, cursor: 0 });
    expect(bounded).toMatchObject({ truncated: true });
    expect(Buffer.from(bounded.data, "base64")).toHaveLength(128 * 1024);
    await ok({ action: "close", id });
    expect((await post({ action: "read", id, cursor })).status).toBe(404);

    const path = "/home/user/large binary.bin";
    const size = 256 * 1024 * 1024;
    const data = randomBytes(524288);
    const expected = createHash("sha256");
    const begin = () => ok({ action: "upload", path, size });
    const send = (token: string, offset: number) => server.app.request(url + "/" + token + "/" + offset, {
      method: "POST", body: new Uint8Array(data),
    });
    const cancelled = await begin();
    expect((await send(cancelled.id, 0)).status).toBe(200);
    expect((await send(cancelled.id, 0)).status).toBe(409);
    expect((await post({ action: "finish", id: cancelled.id })).status).toBe(409);
    await ok({ action: "close", id: cancelled.id });
    expect((await lease.exec("test ! -e '/home/user/large binary.bin'")).exitCode).toBe(0);
    const upload = await begin();
    for (let n = 0; n < size; n += data.length) {
      data.writeUInt32LE(n, 0);
      expected.update(data);
      expect((await send(upload.id, n)).status).toBe(200);
      if (n === 0) {
        expect(await ok({ action: "status", id: upload.id })).toEqual({ path, size, offset: data.length, state: "uploading" });
        expect((await send(upload.id, 0)).status).toBe(409);
      }
    }
    await ok({ action: "finish", id: upload.id });
    expect(await ok({ action: "status", id: upload.id })).toEqual({ path, size, offset: size, state: "complete" });
    await ok({ action: "finish", id: upload.id });
    expect(await server.ctx.objects.head("computer-transfers/" + upload.id)).toBeNull();
    const duplicate = await ok({ action: "upload", path, size: data.length });
    expect((await send(duplicate.id, 0)).status).toBe(200);
    expect((await post({ action: "finish", id: duplicate.id })).status).toBe(409);
    const download = await post({ action: "download", path });
    expect(download.status).toBe(200);
    const received = createHash("sha256");
    await download.body!.pipeTo(new WritableStream({ write(bytes) { received.update(bytes); } }));
    expect(received.digest("hex")).toBe(expected.digest("hex"));
    await lease.release();
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 300_000);
