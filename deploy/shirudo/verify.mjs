// Run on a prepared node with the signed disk guard loaded. Uses only temporary test images.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, renameSync,
  rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { UnkernelProvider, shirudoLauncher } from "../../apps/server/src/modules/coordinator/unkernel.ts";

const launcher = shirudoLauncher("required");
const self = fileURLToPath(import.meta.url);
const [, , action, own, peer] = process.argv;

function checkAccess() {
  assert.match(readFileSync("/proc/self/status", "utf8"), /^NoNewPrivs:\s+1$/m);
  const foreign = join(peer, "secret");
  assert.equal(readFileSync(join(own, "secret"), "utf8"), "fixture");
  // A Chromium upgrade replaces a single-linked disk with a staged file in the same directory.
  const committed = join(own, "test-disk");
  const staged = committed + ".chromium-upgrade";
  writeFileSync(committed, "old");
  writeFileSync(staged, "upgraded");
  renameSync(staged, committed);
  assert.equal(readFileSync(committed, "utf8"), "upgraded");
  unlinkSync(committed);
  for (const operation of [
    () => readFileSync(foreign),
    () => openSync(foreign, "r+"),
    () => readFileSync(join(own, "peer-link")),
    () => writeFileSync(join(peer, "new"), "test"),
    () => symlinkSync(foreign, join(own, "new-symlink")),
    () => linkSync(foreign, join(own, "hard-link")),
    () => renameSync(foreign, join(own, "moved")),
    () => truncateSync(foreign),
    () => unlinkSync(foreign),
  ]) assert.throws(operation, { code: "EACCES" });
}

async function run(data, expectUnavailable) {
  const work = mkdtempSync(join(data, "shirudo-test-"));
  const directories = ["first", "second"].map(name => join(work, name));
  const guests = [];
  try {
    const net = async () => ({ allowHosts: [], allowRanges: [], selfAddresses: [] });
    const provider = new UnkernelProvider(net, launcher);
    const spec = { distro: "none", memoryMiB: 128, diskMiB: 64, network: false };
    if (expectUnavailable) {
      mkdirSync(directories[0]);
      await assert.rejects(async () => {
        guests.push(await provider.boot(spec, join(directories[0], "data.img"), new AbortController().signal));
      }, /Shirudo disk guard/);
      assert.throws(() => readFileSync(join(directories[0], "data.img")), { code: "ENOENT" });
      console.log("The required guard refused boot before disk creation.");
      return;
    }
    for (const dir of directories) {
      mkdirSync(dir);
      writeFileSync(join(dir, "secret"), "fixture");
      const guest = await provider.boot(spec,
        join(dir, "data.img"), new AbortController().signal);
      guests.push(guest);
    }
    for (const [index, dir] of directories.entries()) {
      const other = directories[1 - index];
      symlinkSync(join(other, "secret"), join(dir, "peer-link"));
      closeSync(openSync(join(other, "secret"), "r+")); // Positive control with the same Unix identity.
      execFileSync(launcher, [self, "probe", dir, other], { stdio: "inherit", env: {
        PATH: process.env.PATH, BOTYARD_WORKER_DIRECTORY: dir, BOTYARD_WORKER_NODE: process.execPath,
      } });
      const guest = guests[index];
      await guest.writeFile("/data/marker", dir);
      await guest.sync(join(dir, "data.img.snapshot"));
      assert.equal(Buffer.from(await guest.readFile("/data/marker")).toString(), dir);
    }
    for (const guest of guests) await guest.stop();
    const reopened = await provider.boot({ ...spec, diskMiB: 96 }, join(directories[0], "data.img"),
      new AbortController().signal);
    guests.push(reopened);
    assert.equal(reopened.disk.change, "grown");
    assert.equal(Buffer.from(await reopened.readFile("/data/marker")).toString(), directories[0]);
    await reopened.stop();
    console.log("Passed disk isolation, inheritance, live snapshots, clean shutdown and growth of an existing disk.");
  } finally {
    await Promise.all(guests.map(guest => guest.kill()));
    rmSync(work, { recursive: true, force: true });
  }
}

if (action === "probe") {
  checkAccess();
  execFileSync(process.execPath, [self, "descendant", own, peer], { stdio: "inherit" });
  const thread = new Worker(new URL(import.meta.url), { argv: ["descendant", own, peer] });
  assert.equal(await new Promise((resolve, reject) => thread.once("exit", resolve).once("error", reject)), 0);
} else if (action === "descendant") {
  checkAccess();
} else {
  if (!action) throw new Error("Supply a directory on the test data volume.");
  await run(action, own === "--expect-unavailable");
}
