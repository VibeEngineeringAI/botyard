import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ComputerSpec } from "@botyard/core";
import { afterEach, expect, it } from "vitest";
import { UnkernelProvider } from "./unkernel.ts";

/** A stand-in for a file system tool that hangs, writing its pid to `pidFile` first. */
async function hangingTool(bin: string, name: string, pidFile: string) {
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, name), `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`);
  await chmod(join(bin, name), 0o755);
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

const path = process.env.PATH;
let folder: string | undefined;
afterEach(async () => {
  process.env.PATH = path;
  if (folder) await rm(folder, { recursive: true, force: true });
});

it("kills the file system tools of a boot it gives up, not only the VM host process", async () => {
  folder = await mkdtemp(join(tmpdir(), "botyard-unkernel-"));
  const pidFile = join(folder, "mkfs.pid");
  await hangingTool(join(folder, "bin"), "mkfs.ext4", pidFile);
  process.env.PATH = `${join(folder, "bin")}:${path}`;
  const provider = new UnkernelProvider(async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] }));
  const cancel = new AbortController();
  const boot = provider.boot(ComputerSpec.parse({ distro: "none", diskMiB: 64 }), join(folder, "data.img"), cancel.signal);
  boot.catch(() => {});
  for (let i = 0; i < 200 && !await stat(pidFile).catch(() => null); i++) await delay(50);
  const pid = Number(await readFile(pidFile, "utf8"));
  expect(alive(pid)).toBe(true);
  cancel.abort();
  await expect(boot).rejects.toThrow();
  for (let i = 0; i < 40 && alive(pid); i++) await delay(50);
  expect(alive(pid)).toBe(false);
}, 20_000);
