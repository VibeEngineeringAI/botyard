import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerSpec } from "@botyard/core";
import { expect, it } from "vitest";
import { shirudoLauncher, UnkernelProvider } from "./unkernel.ts";

it("requires an explicit disk guard mode", () => {
  expect(shirudoLauncher(undefined)).toBeUndefined();
  expect(shirudoLauncher("off")).toBeUndefined();
  expect(shirudoLauncher("required")).toBe("/usr/local/libexec/botyard-shirudo-worker");
  expect(() => shirudoLauncher("require")).toThrow("off or required");
});

it("fails boot before disk creation when the required launcher is unavailable", async () => {
  const folder = await mkdtemp(join(tmpdir(), "botyard-shirudo-"));
  try {
    const provider = new UnkernelProvider(async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] }),
      join(folder, "missing-launcher"));
    await expect(provider.boot(ComputerSpec.parse({ distro: "none", diskMiB: 64 }), join(folder, "data.img"),
      new AbortController().signal)).rejects.toThrow("The Shirudo disk guard could not enroll the worker");
    expect(await readdir(folder)).toEqual([]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
