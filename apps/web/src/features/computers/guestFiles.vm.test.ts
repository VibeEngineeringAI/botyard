// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("manages files in an isolated Alpine guest", async () => {
  const { UnkernelProvider } = await import("../../../../server/src/modules/coordinator/unkernel.ts");
  const files = await import("./guestFiles.ts");
  const provider = new UnkernelProvider(async () => ({ allowRanges: [], allowHosts: [], selfAddresses: [] }));
  const work = await mkdtemp(join(tmpdir(), "botyard-files-"));
  try {
    const guest = await provider.boot(
      { enabled: true, autoStart: false, memoryMiB: 512, diskMiB: 2048, distro: "alpine", network: false },
      join(work, "data.img"),
      AbortSignal.timeout(120_000),
      { computerId: "cmp_files_test" },
    );
    try {
      const run = async (command: string) => files.answerOf(await guest.exec(command, { timeoutMs: 15_000 }));
      const folder = "/home/user/Team's notes";
      const moved = folder + "/renamed.txt";
      await run(files.createFolderCommand(folder));
      await guest.writeFile(folder + "/a b.txt", new TextEncoder().encode("hello"), {});
      const listing = files.parseListing(await run(files.listCommand(folder)));
      expect(listing.entries.map((entry) => entry.name)).toEqual(["a b.txt"]);
      await run(files.renameCommand(folder + "/a b.txt", moved));
      const chunk = files.parseChunk(await run(files.readCommand(moved, 0, 1024)));
      expect(new TextDecoder().decode(chunk.bytes)).toBe("hello");
      await run(files.deleteCommand(moved, "file"));
      await run(files.deleteCommand(folder, "folder"));
    } finally {
      await guest.stop().catch(() => guest.kill());
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}, 180_000);
