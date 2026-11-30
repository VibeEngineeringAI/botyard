import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ComputerSpec, keys, type Computer, type ComputerHandle } from "@botyard/core";
import { createTestApp } from "../../app.ts";
import { MiB } from "./disk.ts";
import coordinator from "./index.ts";

const vm = process.env.BOTYARD_TEST_VM === "1";
const timed = async <T>(label: string, work: () => Promise<T>) => {
  const start = performance.now();
  const value = await work();
  console.info(`${label}: ${Math.round(performance.now() - start)} ms`);
  return value;
};
const run = async (lease: ComputerHandle, command: string) => {
  const result = await lease.exec(command, { timeoutMs: 120_000 });
  expect(result, command).toMatchObject({ exitCode: 0, timedOut: false });
  return result.stdout.trim();
};
/** Megabytes of /data as the guest sees them. */
const guestDiskMiB = async (lease: ComputerHandle) => Number((await run(lease, "df -m /data | tail -1")).split(/\s+/)[1]);

it.skipIf(!vm)("grows a local disk in place on the next boot and refuses to shrink it", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-disk-vm-"));
  const server = await createTestApp({ modules: [coordinator], config: { dataDir, env: { BOTYARD_COMPUTERS: "unkernel" } } });
  const service = server.ctx.services.coordinator!;
  const setDisk = (diskMiB: number) => server.ctx.docs.put(keys.workspace, keys.bot("grow"), { id: "grow", name: "Grow", computer: ComputerSpec.parse({ diskMiB }) });
  try {
    await setDisk(64);
    let lease = await service.acquire("grow", { holder: "test" });
    const image = join(dataDir, "computers", lease.computerId, "data.img");
    expect(await service.get(lease.computerId)).toMatchObject({ diskMiB: 64 });
    expect(await guestDiskMiB(lease)).toBeLessThan(64);
    // In the home folder (the root overlay, which lives on the data disk) and on the disk itself.
    const sums = await run(lease, "head -c 20000000 /dev/urandom > ~/blob && sudo sh -c 'echo kept > /data/note' && sha256sum ~/blob /data/note");
    // More than the disk holds.
    expect((await lease.exec("head -c 80000000 /dev/urandom > ~/too-big", { timeoutMs: 60_000 })).exitCode).not.toBe(0);
    await run(lease, "rm -f ~/too-big");
    await lease.release();
    await service.stop(lease.computerId, { snapshot: false });

    await setDisk(512);
    lease = await timed("boot with a grow from 64 to 512 MiB", () => service.acquire("grow", { holder: "test" }));
    expect(await service.get(lease.computerId)).toMatchObject({ state: "busy", diskMiB: 512 });
    expect((await stat(image)).size).toBe(512 * MiB);
    expect(await guestDiskMiB(lease)).toBeGreaterThan(450);
    expect(await run(lease, "sha256sum ~/blob /data/note")).toBe(sums);
    // The new space is real: this did not fit before.
    const big = await run(lease, "head -c 200000000 /dev/urandom > ~/big && sha256sum < ~/big");
    expect((await service.events({ computerId: lease.computerId })).some(e => e.type === "booted" && e.detail === "Disk grown to 512 MiB.")).toBe(true);
    await lease.release();
    await service.stop(lease.computerId, { snapshot: false });

    await setDisk(256);
    await expect(service.acquire("grow", { holder: "test" })).rejects.toMatchObject({
      code: "boot_failed",
      message: "The computer failed to boot: Its disk is 512 MiB and a disk cannot be made smaller. Set the bot's disk size to 512 MiB or more.",
    });
    expect(await service.get(lease.computerId)).toMatchObject({ state: "failed", diskMiB: 512, error: expect.stringContaining("cannot be made smaller") });
    expect((await stat(image)).size).toBe(512 * MiB);

    await setDisk(512);
    lease = await service.acquire("grow", { holder: "test" });
    expect(await run(lease, "sha256sum ~/blob /data/note; sha256sum < ~/big")).toBe(sums + "\n" + big);
    await lease.release();
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 240_000);

it.skipIf(!vm)("restores a 64 MiB image saved before disks had a size, grows it to the default, and snapshots and restores it at that size", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "botyard-disk-vm-"));
  const server = await createTestApp({ modules: [coordinator], config: { dataDir, env: { BOTYARD_COMPUTERS: "unkernel" } } });
  const { docs, objects } = server.ctx;
  const service = server.ctx.services.coordinator!;
  try {
    await docs.put(keys.workspace, keys.bot("old"), { id: "old", name: "Old", computer: ComputerSpec.parse({ diskMiB: 64 }) });
    let lease = await service.acquire("old", { holder: "test" });
    const id = lease.computerId;
    const folder = join(dataDir, "computers", id);
    const image = join(folder, "data.img");
    const sums = await run(lease, "head -c 20000000 /dev/urandom > ~/blob && sha256sum ~/blob");
    await lease.release();
    await service.stop(id, { snapshot: false });

    // What an install from before this change holds: the bot has no disk size, the record
    // none either (nor a disk writer), and the snapshot is the plain 64 MiB image with its
    // checksum, saved powered off and so current.
    const plain = await readFile(image);
    expect(plain.length).toBe(64 * MiB);
    const key = `computers/${id}/disk.img`;
    await objects.put(key, plain, { metadata: { sha256: createHash("sha256").update(plain).digest("hex") } });
    const record = (await docs.get<Computer & { diskWriter?: unknown }>(keys.workspace, keys.computer(id)))!;
    const { diskMiB: _unset, diskWriter: _writer, ...before } = record.data;
    await docs.put(keys.workspace, record.sk, { ...before, lastSnapshot: { key, bytes: plain.length, at: Date.now() }, snapshotCurrent: true });
    const { diskMiB: _none, ...spec } = ComputerSpec.parse({});
    await docs.put(keys.workspace, keys.bot("old"), { id: "old", name: "Old", computer: spec });
    await rm(folder, { recursive: true });

    lease = await timed("restore a plain 64 MiB image and grow it to 2048 MiB", () => service.acquire("old", { holder: "test" }));
    expect(await service.get(id)).toMatchObject({ diskMiB: 2048 });
    expect((await stat(image)).size).toBe(2048 * MiB);
    expect(await guestDiskMiB(lease)).toBeGreaterThan(1900);
    expect(await run(lease, "sha256sum ~/blob")).toBe(sums);
    const types = (await service.events({ computerId: id })).map(e => e.type);
    expect(types).toContain("restored");

    // A snapshot of the running computer: the whole 2 GiB image, stored as little more than its data.
    const big = await run(lease, "head -c 300000000 /dev/urandom > ~/big && sha256sum < ~/big");
    const live = await timed("snapshot of a running computer, 2048 MiB disk holding about 320 MB", () => service.snapshot(id));
    expect(live.lastSnapshot!.bytes).toBe(2048 * MiB);
    expect(live.lastSnapshot!.storedBytes).toBeGreaterThan(300_000_000);
    expect(live.lastSnapshot!.storedBytes).toBeLessThan(420_000_000);
    expect((await objects.head(live.lastSnapshot!.key))!).toMatchObject({ size: live.lastSnapshot!.storedBytes, metadata: { encoding: "zstd" } });
    // Each snapshot is a new object; the one it replaced (here the plain image from before) is gone.
    expect(await objects.head(key)).toBeNull();
    await lease.release();
    const stopped = await timed("stop with a snapshot", () => service.stop(id, { snapshot: true }));
    expect(stopped.lastSnapshot!.bytes).toBe(2048 * MiB);

    await rm(folder, { recursive: true });
    lease = await timed("restore the 2048 MiB disk and boot", () => service.acquire("old", { holder: "test" }));
    expect((await stat(image)).size).toBe(2048 * MiB);
    // Restored sparse: what the host stores is close to what the guest holds, not 2 GiB.
    const hostMiB = (await stat(image)).blocks * 512 / MiB;
    console.info(`host space of the restored image: ${Math.round(hostMiB)} MiB`);
    expect(hostMiB).toBeLessThan(700);
    expect(await run(lease, "sha256sum ~/blob; sha256sum < ~/big")).toBe(sums + "\n" + big);
    await lease.release();
    await service.stop(id, { snapshot: false });
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 300_000);
