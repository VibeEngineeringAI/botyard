import { mkdtemp, readFile, readdir, rm, statfs, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KernelHandle } from "unkernel/node";
import { afterEach, beforeEach, expect, it } from "vitest";
import { basePackages, chromiumInstalledSha256 } from "./alpine-build-inputs.ts";
import { reconcileRevision, upgradeAlpineDisk } from "./chromium-upgrade.ts";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "botyard-upgrade-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

/** A guest whose package check answers `check`, and whose staged install writes `installed` into its disk. */
function fakeBoot(check: number, installed?: string) {
  const booted: { path: string; staged: boolean }[] = [];
  const boot = async (path: string, staged = false) => {
    booted.push({ path, staged });
    let exit!: (value: { code: number }) => void;
    const kernel = {
      exited: new Promise<{ code: number }>(resolve => { exit = resolve; }),
      write: () => exit({ code: 0 }),
      exec: async (_command: string, args: string[]) => {
        if (args.at(-1) === "check") return { exitCode: check, stdout: "", stderr: "" };
        if (installed !== undefined) await writeFile(path, installed);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    return kernel as unknown as KernelHandle;
  };
  return { boot, booted };
}

it("says when it replaced the disk with the upgraded copy", async () => {
  const disk = join(dir, "data.img");
  await writeFile(disk, "before");
  const { boot, booted } = fakeBoot(42, "after");
  const result = await upgradeAlpineDisk(disk, boot, () => {});
  expect(result.upgraded).toBe(true);
  expect(await readFile(disk, "utf8")).toBe("after");
  expect(booted.map(b => b.staged)).toEqual([false, true, false]);
  expect(await readdir(dir)).toEqual(["data.img"]);

  const current = fakeBoot(0);
  expect((await upgradeAlpineDisk(disk, current.boot, () => {})).upgraded).toBeUndefined();
});

it("keeps the original disk when the staged copy would eat into the room the server keeps free", async () => {
  const disk = join(dir, "data.img");
  await writeFile(disk, "before");
  const { boot, booted } = fakeBoot(42, "after");
  let started = false;
  const volume = await statfs(dir);
  const result = await upgradeAlpineDisk(disk, boot, () => { started = true; }, volume.bavail * volume.bsize);
  expect(result).toMatchObject({ warning: expect.stringContaining("more free space on the host") });
  expect(result.upgraded).toBeUndefined();
  expect(started).toBe(false);
  expect(booted).toHaveLength(1);
  expect(await readFile(disk, "utf8")).toBe("before");
});

it("leaves room in the staged copy for installing every base package, more than 1 GiB", async () => {
  // An empty sparse disk larger than the headroom: the copy itself costs nothing.
  const disk = join(dir, "data.img");
  await writeFile(disk, "");
  await truncate(disk, 4096 * 1024 * 1024);
  const { boot, booted } = fakeBoot(42, "after");
  const volume = await statfs(dir);
  const result = await upgradeAlpineDisk(disk, boot, () => {}, volume.bavail * volume.bsize - 1024 * 1024 * 1024);
  expect(result).toMatchObject({ warning: expect.stringContaining("more free space on the host") });
  expect(booted).toHaveLength(1);
});

it("includes both the installed package digest and basePackages in the reconcile revision", async () => {
  expect(reconcileRevision).toBe(`${chromiumInstalledSha256}+${basePackages.join(",")}`);
  const disk = join(dir, "data.img");
  await writeFile(disk, "before");
  const scripts: string[] = [];
  const boot = async () => ({
    exited: new Promise(() => {}),
    write: () => {},
    exec: async (_command: string, args: string[]) => {
      scripts.push(args[1] ?? "");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  }) as unknown as KernelHandle;
  await upgradeAlpineDisk(disk, boot, () => {});
  expect(scripts[0]).toContain(`revision="${reconcileRevision}"`);
});
