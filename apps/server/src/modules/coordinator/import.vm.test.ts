import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ComputerSpec, keys } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import coordinator from "./index.ts";

it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("loads an object larger than a guest write into a real Alpine guest, never over a file", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-import-vm-"));
  const server = await createTestApp({ modules: [coordinator], config: { dataDir, env: { BOTYARD_COMPUTERS: "unkernel" } } });
  try {
    await server.ctx.docs.put(keys.workspace, keys.bot("real"), { id: "real", name: "Alpine", computer: ComputerSpec.parse({ network: false, diskMiB: 256 }) });
    const lease = await server.ctx.services.coordinator!.acquire("real", { holder: "test" });
    // 24 MiB and a few bytes: far more than one write, and not a multiple of any buffer size.
    const data = randomBytes(24 * 1024 * 1024 + 5);
    const expected = createHash("sha256").update(data).digest("hex");
    await server.ctx.objects.put("library/ann/lib_a", data);
    const leftovers = async () => (await readdir(join(dataDir, "computers", lease.computerId))).filter(name => name.includes(".import-") || name.includes(".export-"));

    const started = performance.now();
    expect(await lease.loadFile!("library/ann/lib_a", "/home/user/new folder/clip.mp4", { maxBytes: data.length })).toEqual({ bytes: data.length });
    console.info(`Imported ${data.length} bytes in ${Math.round(performance.now() - started)} ms`);
    const check = await lease.exec("cd '/home/user/new folder' && sha256sum clip.mp4 && stat -c '%U %s' clip.mp4 && ls -A");
    expect(check.exitCode, check.stderr).toBe(0);
    expect(check.stdout).toBe(`${expected}  clip.mp4\nuser ${data.length}\nclip.mp4\n`);

    // Never over a file, a link, or anywhere the guest's user cannot write.
    expect((await lease.exec("cd /home/user && ln -s /etc/passwd link && sudo sh -c 'mkdir -p /root/x'")).exitCode).toBe(0);
    await expect(lease.loadFile!("library/ann/lib_a", "/home/user/new folder/clip.mp4", { maxBytes: data.length })).rejects.toThrow("already exists");
    await expect(lease.loadFile!("library/ann/lib_a", "/home/user/link", { maxBytes: data.length })).rejects.toThrow("already exists");
    await expect(lease.loadFile!("library/ann/lib_a", "/root/x/clip.mp4", { maxBytes: data.length })).rejects.toThrow("Could not write the file");
    const after = await lease.exec("ls -A '/home/user/new folder' && sha256sum '/home/user/new folder/clip.mp4' && find /home/user /tmp -name '.botyard-load-*' | wc -l");
    expect(after.stdout).toBe(`clip.mp4\n${expected}  /home/user/new folder/clip.mp4\n0\n`);

    // And back out: the stored object carries the copy's checksum.
    const info = await lease.storeFile("/home/user/new folder/clip.mp4", "library/ann/lib_b", { maxBytes: data.length });
    expect(info).toMatchObject({ size: data.length, metadata: { sha256: expected } });
    expect(await leftovers()).toEqual([]);
    expect((await lease.exec("echo ok")).stdout).toBe("ok\n");
    await lease.release();
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 300_000);
