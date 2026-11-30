import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ComputerSpec, keys } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import coordinator from "./index.ts";

it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("copies a file larger than a guest read out of a real Alpine guest, byte for byte", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-export-vm-"));
  const server = await createTestApp({ modules: [coordinator], config: { dataDir, env: { BOTYARD_COMPUTERS: "unkernel" } } });
  try {
    await server.ctx.docs.put(keys.workspace, keys.bot("real"), { id: "real", name: "Alpine", computer: ComputerSpec.parse({ network: false, diskMiB: 256 }) });
    const lease = await server.ctx.services.coordinator!.acquire("real", { holder: "test" });
    // 24 MiB: several times what readFile returns, and not a multiple of any buffer size.
    const made = await lease.exec(
      "cd /home/user && dd if=/dev/urandom of=clip.mp4 bs=1M count=24 2>/dev/null && printf tail >> clip.mp4 && sha256sum clip.mp4 && " +
      "mkfifo pipe && ln -s clip.mp4 link.mp4 && : > empty && mkdir folder && sudo sh -c 'echo secret > /root/secret && chmod 600 /root/secret'",
    );
    expect(made.exitCode, made.stderr).toBe(0);
    const expected = made.stdout.slice(0, 64);
    const size = 24 * 1024 * 1024 + 4;
    const digest = async (key: string) => createHash("sha256").update(await (await server.ctx.objects.get(key))!.bytes()).digest("hex");
    const leftovers = async () => (await readdir(join(dataDir, "computers", lease.computerId))).filter(name => name.includes(".export-"));

    const started = performance.now();
    const info = await lease.storeFile("/home/user/clip.mp4", "chat/c/parts/file_a", { maxBytes: size, contentType: "video/mp4", metadata: { name: "clip.mp4" } });
    console.info(`Exported ${size} bytes in ${Math.round(performance.now() - started)} ms`);
    expect(info).toMatchObject({ size, contentType: "video/mp4", metadata: { name: "clip.mp4" } });
    expect(await digest("chat/c/parts/file_a")).toBe(expected);
    // A link to a regular file is the file; an empty file is a file.
    expect((await lease.storeFile("/home/user/link.mp4", "chat/c/parts/file_b", { maxBytes: size })).size).toBe(size);
    expect(await digest("chat/c/parts/file_b")).toBe(expected);
    expect((await lease.storeFile("/home/user/empty", "chat/c/parts/file_c", { maxBytes: size })).size).toBe(0);

    await expect(lease.storeFile("/home/user/clip.mp4", "chat/c/parts/file_d", { maxBytes: size - 1 })).rejects.toThrow("larger than the limit");
    // Nothing that is not a regular file the guest's own user can read: no pipe to hang on, no device, no root file.
    for (const refused of ["/home/user/pipe", "/home/user/folder", "/dev/zero", "/root/secret", "/home/user/missing"]) {
      await expect(lease.storeFile(refused, "chat/c/parts/file_d", { maxBytes: size }), refused).rejects.toThrow("Could not read the file");
    }
    expect(await server.ctx.objects.head("chat/c/parts/file_d")).toBeNull();
    expect(await leftovers()).toEqual([]);
    // The guest still answers after the refused copies.
    expect((await lease.exec("echo ok")).stdout).toBe("ok\n");
    await lease.release();
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 300_000);
