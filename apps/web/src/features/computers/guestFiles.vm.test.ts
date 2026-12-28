// @vitest-environment node
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("manages files in an isolated Alpine guest", async () => {
  const { UnkernelProvider } = await import("../../../../server/src/modules/coordinator/unkernel.ts");
  const files = await import("./guestFiles.ts");
  const { MAX_UPLOAD_BYTES, uploadFile } = await import("./guestUpload.ts");
  const { setFetch } = await import("../../lib/api.ts");
  const provider = new UnkernelProvider(async () => ({ allowRanges: [], allowHosts: [], selfAddresses: [] }));
  // As the coordinator does while it hosts a computer: without it the guest is stopped after a while.
  const renew = setInterval(() => provider.renewHostLease(30_000), 5_000);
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

      // The largest upload and download, through the same functions the page uses.
      let commands = 0;
      setFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
        commands++;
        const { command } = JSON.parse(String(init?.body)) as { command: string };
        return Response.json(
          await guest.exec(command, { timeoutMs: 15_000 }).catch((error: unknown) => {
            console.error(`Command ${commands} failed`, error); // The API client only says that the server can't be reached.
            throw error;
          }),
        );
      }) as typeof fetch);
      const data = randomBytes(MAX_UPLOAD_BYTES);
      const large = "/home/user/large.bin";
      const name = "it's $(big) é.bin";
      const started = performance.now();
      await uploadFile("c", folder, new File([data], name));
      const uploaded = performance.now();
      const back = Buffer.from(await (await files.readFile("c", `${folder}/${name}`)).arrayBuffer());
      console.info(`${data.length} bytes up in ${Math.round(uploaded - started)} ms, down in ${Math.round(performance.now() - uploaded)} ms, ${commands} commands`);
      expect(back.equals(data)).toBe(true);

      await run(`head -c ${files.MAX_DOWNLOAD_BYTES} /dev/urandom > ${large}`);
      const sum = (await run(`printf '%s' botyard-files:; sha256sum ${large}`)).slice(0, 64);
      const downloaded = Buffer.from(await (await files.readFile("c", large)).arrayBuffer());
      expect(createHash("sha256").update(downloaded).digest("hex")).toBe(sum);
      await run(files.deleteCommand(large, "file"));

      await expect(uploadFile("c", folder, new File(["other"], "renamed.txt"))).rejects.toThrow("already exists");
      expect((await files.previewFile("c", moved)).text).toBe("hello");
      await expect(uploadFile("c", "/etc", new File(["x"], "x"))).rejects.toThrow("isn't allowed to add files");
      const cancel = new AbortController();
      await expect(uploadFile("c", folder, new File([data], "cancelled"), { signal: cancel.signal, onProgress: () => cancel.abort() })).rejects.toThrow();
      expect((await files.listFolder("c", folder)).entries.map((entry) => entry.name)).toEqual([name, "renamed.txt"]);
      const full = new File([data], "too much");
      // Reserved, not written, so the disk image on this machine stays small. What is free includes blocks `df` calls unavailable.
      await run(`fallocate -l "$(df -Pk "$HOME" | awk 'NR==2 { print $2 - $3 - 1024 }')k" "$HOME/fill"
! dd if=/dev/zero of="$HOME/rest" bs=64k count=1024 2>/dev/null`);
      await expect(uploadFile("c", folder, full)).rejects.toThrow("disk may be full");
      expect((await files.listFolder("c", folder)).total).toBe(2);
      await run('rm "$HOME/fill" "$HOME/rest"');
      await run(files.deleteCommand(`${folder}/${name}`, "file"));
      await run(files.deleteCommand(moved, "file"));
      await run(files.deleteCommand(folder, "folder"));
    } finally {
      setFetch((...a) => globalThis.fetch(...a));
      await guest.stop().catch(() => guest.kill());
    }
  } finally {
    clearInterval(renew);
    await rm(work, { recursive: true, force: true });
  }
}, 180_000);
