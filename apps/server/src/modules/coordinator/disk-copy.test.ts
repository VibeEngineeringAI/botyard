import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";

/** Which copy copyImageSync gets to use: no reflink in every mode, then cp, a cp that fails after writing, or none. */
const copyMode = vi.hoisted(() => ({ mode: "cp" as "cp" | "cp-fails" | "js", cpCalls: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    copyFileSync: (...args: Parameters<typeof fs.copyFileSync>) => {
      if (args[2] === fs.constants.COPYFILE_FICLONE_FORCE) throw Object.assign(new Error("no reflink here"), { code: "ENOTSUP" });
      return fs.copyFileSync(...args);
    },
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const cp = await importOriginal<typeof import("node:child_process")>();
  const fs = await import("node:fs");
  return {
    ...cp,
    execFileSync: ((file: string, args: string[], options: object) => {
      if (file !== "cp") return cp.execFileSync(file, args, options);
      copyMode.cpCalls++;
      if (copyMode.mode === "js") throw Object.assign(new Error("spawnSync cp ENOENT"), { code: "ENOENT" });
      const out = cp.execFileSync(file, args, options);
      if (copyMode.mode === "cp-fails") {
        // As if cp was killed by its timeout after writing part of the target, and garbage at that.
        fs.writeFileSync(args.at(-1)!, "partial");
        throw Object.assign(new Error("spawnSync cp ETIMEDOUT"), { code: "ETIMEDOUT" });
      }
      return out;
    }) as typeof cp.execFileSync,
  };
});

const { copyImageSync, dataRuns, MiB } = await import("./disk.ts");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "botyard-copy-"));
  copyMode.mode = "cp";
  copyMode.cpCalls = 0;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const KiB = 1024;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const linux = process.platform === "linux";

const zeroPiece = Buffer.alloc(64 * KiB);
/** How many bytes a sparse copy may take on the host: every 64 KiB piece that holds data. */
function dataPieceBytes(image: Buffer) {
  let bytes = 0;
  for (let at = 0; at < image.length; at += 64 * KiB) {
    const end = Math.min(image.length, at + 64 * KiB);
    if (zeroPiece.compare(image, at, end, 0, end - at) !== 0) bytes += 64 * KiB;
  }
  return bytes;
}

it.skipIf(!linux)("copies with cp where there is no reflink, leaving the copy sparse and private", async () => {
  const source = join(dir, "data.img");
  const file = await open(source, "w", 0o644);
  await file.write(Buffer.alloc(MiB, 9), 0, MiB, 5 * MiB + 3);
  await file.truncate(32 * MiB);
  await file.close();
  copyImageSync(source, join(dir, "copy.img"));
  expect(copyMode.cpCalls).toBe(1);
  const copy = await stat(join(dir, "copy.img"));
  expect(copy.size).toBe(32 * MiB);
  expect(copy.mode & 0o777).toBe(0o600);
  expect(copy.blocks * 512).toBeLessThanOrEqual(MiB + 128 * KiB);
  expect(sha256(await readFile(join(dir, "copy.img")))).toBe(sha256(await readFile(source)));
});

it("copies by hand when cp is missing or fails, replacing what a failed cp left", async () => {
  const source = join(dir, "data.img");
  await writeFile(source, Buffer.concat([Buffer.alloc(3 * MiB), Buffer.from("tail")]));
  for (const mode of ["js", "cp-fails"] as const) {
    copyMode.mode = mode;
    const target = join(dir, `${mode}.img`);
    copyImageSync(source, target);
    expect(sha256(await readFile(target)), mode).toBe(sha256(await readFile(source)));
    expect((await stat(target)).mode & 0o777, mode).toBe(0o600);
  }
  expect(copyMode.cpCalls).toBe(linux ? 2 : 0);
});

// Random sparse images (random extents and fills, borders straddled, empty and full images, odd
// tails) copy byte for byte, private and no less sparse than their data, through cp, through the
// copy by hand, and through the copy by hand after cp failed half-way.
// BOTYARD_VMGUEST_COPY_SEED, _RUNS and _STEPS replay or widen it.
it("copies random sparse images byte for byte and sparse through cp and the fallback", async () => {
  const params = simulationParams("BOTYARD_VMGUEST_COPY", { runs: 6, steps: 6 });
  await forEachSeed("BOTYARD_VMGUEST_COPY", params, async (seed, random) => {
    for (let step = 0; step < params.steps; step++) {
      const tag = `${seed}-${step}`;
      const shape = pickOne(random, ["empty", "full", "extents", "extents", "extents"] as const);
      const size = shape === "empty" ? pickOne(random, [0, 1, 3 * MiB + 1]) : pickInt(random, 5 * MiB) + pickOne(random, [0, 1, 4095, 65_537]);
      const image = Buffer.alloc(size);
      const source = join(dir, `${tag}.img`);
      const file = await open(source, "w");
      const place = async (offset: number, length: number) => {
        length = Math.min(length, size - offset);
        if (length <= 0) return;
        const kind = pickOne(random, ["byte", "lone", "zeros", "pattern"] as const);
        const bytes = Buffer.alloc(length);
        if (kind === "byte") bytes.fill(1 + pickInt(random, 255));
        if (kind === "lone") bytes[pickInt(random, length)] = 1 + pickInt(random, 255);
        if (kind === "pattern") for (let i = 0; i < length; i++) bytes[i] = (i * 131 + seed) & 0xff;
        bytes.copy(image, offset);
        await file.write(bytes, 0, length, offset);
      };
      if (shape === "full") await place(0, size);
      if (shape === "extents") {
        for (let n = pickInt(random, 10); n > 0; n--) {
          const border = pickOne(random, [64 * KiB, MiB]) * pickInt(random, Math.max(1, Math.floor(size / (64 * KiB))));
          const offset = random() < 0.5 ? Math.max(0, border - pickInt(random, 3000)) : pickInt(random, Math.max(1, size));
          await place(offset, 1 + pickInt(random, pickOne(random, [10, 5000, 200 * KiB, 1.5 * MiB])));
        }
      }
      await file.truncate(size);
      await file.close();
      for (const mode of ["cp", "js", "cp-fails"] as const) {
        copyMode.mode = mode;
        const before = copyMode.cpCalls;
        const target = join(dir, `${tag}-${mode}.img`);
        copyImageSync(source, target);
        expect(copyMode.cpCalls - before, `${tag} ${mode}`).toBe(linux ? 1 : 0);
        const info = await stat(target);
        expect(info.size, `${tag} ${mode}`).toBe(size);
        expect(info.mode & 0o777, `${tag} ${mode}`).toBe(0o600);
        expect(sha256(await readFile(target)), `${tag} ${mode}`).toBe(sha256(image));
        if (linux) expect(info.blocks * 512, `${tag} ${mode}`).toBeLessThanOrEqual(dataPieceBytes(image) + 64 * KiB);
        await rm(target);
      }
      await rm(source);
    }
  });
}, 120_000);

// dataRuns, now one pass with no whole-chunk check first, finds exactly the 64 KiB pieces of the
// image (cut at the chunk's ends) that hold a non-zero byte, merged where they touch, for random
// chunks at random positions. BOTYARD_VMGUEST_RUNS_SEED, _RUNS and _STEPS replay or widen it.
it("finds the same data runs as a byte-by-byte reference on random chunks", async () => {
  const params = simulationParams("BOTYARD_VMGUEST_RUNS", { runs: 20, steps: 20 });
  await forEachSeed("BOTYARD_VMGUEST_RUNS", params, (seed, random) => {
    for (let step = 0; step < params.steps; step++) {
      const length = pickOne(random, [0, 1, 4096, 64 * KiB, 64 * KiB + 1, 300 * KiB, MiB, MiB + 7]);
      const position = pickOne(random, [0, 1, 64 * KiB - 1, 64 * KiB, pickInt(random, 8 * MiB)]);
      const chunk = new Uint8Array(length);
      for (let n = pickInt(random, 6); n > 0 && length; n--) {
        const at = pickInt(random, length);
        chunk.fill(1 + pickInt(random, 255), at, Math.min(length, at + pickOne(random, [1, 100, 70 * KiB])));
      }
      const expected: [number, number][] = [];
      for (let offset = 0; offset < length;) {
        const end = Math.min(length, offset + 64 * KiB - (position + offset) % (64 * KiB));
        if (chunk.subarray(offset, end).some(b => b !== 0)) {
          const last = expected.at(-1);
          if (last && last[1] === offset) last[1] = end;
          else expected.push([offset, end]);
        }
        offset = end;
      }
      expect([...dataRuns(chunk, position)], `${seed}-${step}`).toEqual(expected);
    }
  });
});
