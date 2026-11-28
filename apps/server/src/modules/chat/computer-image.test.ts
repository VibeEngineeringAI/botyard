import { afterEach, expect, it } from "vitest";
import { crc32, deflateSync } from "node:zlib";
import sharp from "sharp";
import { PNG } from "pngjs";
import { ComputerSpec, CoordinatorError, keys, type ComputerHandle, type Viewer } from "@botyard/core";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { fakeCoordinator, readChunks, scripted, startHarness, type Harness } from "./test-helpers.ts";
import { computerImageTool, ImageQueue, normalizePng, pngWorkerUrl } from "./computer-image.ts";
import type { LanguageModelV4 } from "./router.ts";
import { LeaseManager } from "./tools.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAADAAAAAgAQMAAABuGmlfAAAAA1BMVEW0PCgja7oTAAAADElEQVQI12NgGN4AAADgAAGGIOGuAAAAAElFTkSuQmCC", "base64");
const input = { path: "results/plot.png", alt: "Run times by day" };
let h: Harness;
afterEach(async () => h?.close());

async function setup(file: Uint8Array) {
  const model = scripted([{ tool: "computer_show_image", input }, { text: "Done." }]);
  h = await startHarness({ resolveModel: () => model as LanguageModelV4 });
  const computer = fakeCoordinator();
  computer.files.set(input.path, file);
  h.ctx.services.coordinator = computer;
  const owner = await h.addUser("owner");
  const member = await h.addUser("member");
  const bot = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true }) });
  const second = await h.addBot("Juno");
  const { id } = await h.call("POST", "conversations", { kind: "group", botIds: [bot.id, second.id], memberIds: [member.userId], maxBotTurns: 1 }, 201, owner);
  const chunks = await readChunks(await h.send(id, "show the plot", { mentions: [bot.id] }, owner));
  await h.idle();
  expect(computer.leasesHeld).toBe(0);
  return { id, owner, member, model, chunks };
}

it("publishes pixels to current chat readers and keeps only the reference in chat and model history", async () => {
  const { id, owner, member, model, chunks } = await setup(png);
  const { output } = chunks.find(c => c.type === "tool-output-available");
  expect(output).toEqual({ imageId: expect.stringMatching(/^img_/), width: 48, height: 32, alt: input.alt, bytes: expect.any(Number) });
  expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt)).toContain(output.imageId);
  expect(JSON.stringify(await h.messages(id, owner))).not.toContain("iVBOR");
  const route = `/api/conversations/${id}/images/${output.imageId}`;
  const get = (viewer: Viewer) => h.app.request(route, { headers: { [TEST_VIEWER_HEADER]: JSON.stringify(viewer) } });
  const served = await get(member);
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("image/png");
  expect(served.headers.get("cache-control")).toContain("no-store");
  expect(served.headers.get("x-content-type-options")).toBe("nosniff");
  const stored = Buffer.from(await served.arrayBuffer());
  expect(stored.byteLength).toBe(output.bytes);
  expect(stored).not.toEqual(png);
  expect(PNG.sync.read(stored).data).toEqual(PNG.sync.read(png).data);
  expect((await get(await h.addUser("other", "admin"))).status).toBe(404);
  expect((await h.app.request(route, { headers: { authorization: "Bearer invalid" } })).status).toBe(401);
  await h.call("PATCH", `conversations/${id}`, { memberIds: [] }, 200, owner);
  expect((await get(member)).status).toBe(404);
  expect((await get(owner)).status).toBe(200);
  await h.call("GET", `conversations/${id}/images/parts_abc`, undefined, 404, owner);
  await h.call("DELETE", `conversations/${id}`, undefined, 200, owner);
  expect(await h.ctx.objects.head(keys.messageParts(id, output.imageId))).toBeNull();
});

it.each(["invalid", "too wide", "truncated", "duplicate header", "bad checksum"])("refuses a %s PNG without publishing any object", async (kind) => {
  let file = Buffer.from(png);
  if (kind === "invalid") file.fill(0);
  if (kind === "too wide") file.writeUInt32BE(16_000, 16);
  if (kind === "bad checksum") file[file.length - 1] = 0;
  if (kind === "truncated") file = file.subarray(0, 40);
  if (kind === "duplicate header") file = Buffer.concat([file.subarray(0, 33), file.subarray(8)]);
  const { chunks, id } = await setup(file);
  expect(chunks.find(c => c.type === "tool-output-error")?.errorText).toContain("PNG");
  expect((await h.ctx.objects.list(keys.messagePartsPrefix(id))).items).toHaveLength(0);
});

function chunk(type: string, data: Buffer) {
  const buf = Buffer.alloc(data.length + 12);
  buf.writeUInt32BE(data.length);
  buf.write(type, 4);
  data.copy(buf, 8);
  buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4);
  return buf;
}

function withChunks(file: Buffer, ...chunks: Buffer[]) {
  return Buffer.concat([file.subarray(0, 33), ...chunks, file.subarray(33)]);
}

async function published(file: Buffer) {
  const { id, chunks } = await setup(file);
  const result = chunks.find(c => c.type === "tool-output-available")?.output;
  expect(result, chunks.find(c => c.type === "tool-output-error")?.errorText).toBeDefined();
  const object = await h.ctx.objects.get(keys.messageParts(id, result.imageId));
  return { file: Buffer.from(await object!.bytes()), result };
}

async function rejected(file: Buffer, message: RegExp) {
  const { id, chunks } = await setup(file);
  expect(chunks.find(c => c.type === "tool-output-error")?.errorText).toMatch(message);
  expect((await h.ctx.objects.list(keys.messagePartsPrefix(id))).items).toHaveLength(0);
}

const linearGamma = chunk("gAMA", Buffer.from("000186a0", "hex"));
const primaries = Buffer.alloc(32);
// Display P3 primaries, D65 white point.
[31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000].forEach((v, i) => primaries.writeUInt32BE(v, i * 4));

it("preserves numeric gamma and primaries while discarding private text", async () => {
  const original = withChunks(png, linearGamma, chunk("cHRM", primaries), chunk("tEXt", Buffer.from("Author\0PRIVATE_AUTHOR")));
  const { file } = await published(original);
  expect(file.includes(linearGamma)).toBe(true);
  expect(file.includes(chunk("cHRM", primaries))).toBe(true);
  expect(file.includes("PRIVATE_AUTHOR")).toBe(false);
  expect(PNG.sync.read(file).data).toEqual(PNG.sync.read(png).data);
});

it("uses an embedded Display P3 profile ahead of legacy gamma and strips the profile", async () => {
  const rgb = Buffer.from([96, 178, 64]);
  const profiled = await sharp(rgb, { raw: { width: 1, height: 1, channels: 3 } }).withIccProfile("p3").png().toBuffer();
  expect(profiled.includes("iCCP")).toBe(true);
  expect(PNG.sync.read(profiled).data.subarray(0, 3)).not.toEqual(rgb);
  const { file } = await published(withChunks(profiled, linearGamma));
  expect(file.includes("iCCP")).toBe(false);
  expect(file.includes("sRGB")).toBe(true);
  expect(file.includes(linearGamma)).toBe(false);
  const actual = PNG.sync.read(file).data;
  rgb.forEach((value, index) => expect(Math.abs(actual[index]! - value)).toBeLessThanOrEqual(2));
});

it.each([chunk("sRGB", Buffer.from([0])), chunk("cICP", Buffer.from([1, 13, 0, 1]))])(
  "ignores legacy gamma when a higher-priority tag declares sRGB", async tag => {
    const { file } = await published(withChunks(png, tag, linearGamma));
    expect(file.includes(linearGamma)).toBe(false);
    expect(PNG.sync.read(file).data).toEqual(PNG.sync.read(png).data);
  },
);

it("requests an SDR export for a PQ image", async () => {
  await rejected(withChunks(png, chunk("cICP", Buffer.from([9, 16, 0, 1]))), /standard dynamic range sRGB/);
});

it.each([
  [1, [1, 2, 3, 4, 5, 6]], [2, [3, 2, 1, 6, 5, 4]],
  [3, [6, 5, 4, 3, 2, 1]], [4, [4, 5, 6, 1, 2, 3]],
  [5, [1, 4, 2, 5, 3, 6]], [6, [4, 1, 5, 2, 6, 3]],
  [7, [6, 3, 5, 2, 4, 1]], [8, [3, 6, 2, 5, 1, 4]],
] as const)("bakes EXIF orientation %d into the published pixels and dimensions", async (orientation, expected) => {
  const original = new PNG({ width: 3, height: 2, fill: true });
  for (let i = 0; i < 6; i++) original.data.set([i + 1, 0, 0, 255], i * 4);
  const exif = Buffer.from("49492a0008000000010012010300010000000100000000000000", "hex");
  exif.writeUInt16LE(orientation, 18);
  const { file, result } = await published(withChunks(PNG.sync.write(original), chunk("eXIf", exif)));
  expect(file.includes("eXIf")).toBe(false);
  const pixels = PNG.sync.read(file);
  expect([...pixels.data.filter((_, i) => i % 4 === 0)]).toEqual(expected);
  expect([pixels.width, pixels.height]).toEqual(orientation >= 5 ? [2, 3] : [3, 2]);
  expect([result.width, result.height]).toEqual([pixels.width, pixels.height]);
});

it("asks for a single frame when presented with an animation", async () => {
  const first = new PNG({ width: 1, height: 1, fill: true });
  first.data.set([255, 0, 0, 255]);
  const frame = PNG.sync.write(first);
  const control = Buffer.alloc(26);
  control.writeUInt32BE(1, 4);
  control.writeUInt32BE(1, 8);
  control.writeUInt16BE(1, 20);
  control.writeUInt16BE(1, 22);
  const second = Buffer.from(control);
  second.writeUInt32BE(1);
  const blue = deflateSync(Buffer.from([0, 0, 0, 255, 255]));
  const animation = Buffer.concat([frame.subarray(0, 33), chunk("acTL", Buffer.from("0000000200000000", "hex")),
    chunk("fcTL", control), frame.subarray(33, -12), chunk("fcTL", second),
    chunk("fdAT", Buffer.concat([Buffer.from([0, 0, 0, 2]), blue])), frame.subarray(-12)]);
  await rejected(animation, /animated PNG.*frame/i);
});

function noisePlot(colors: 256 | 512) {
  // A repeatable, high-detail chart with a known palette. The RGB form compresses
  // differently under adaptive row filtering than the source PNG's unfiltered rows.
  const width = colors === 256 ? 2048 : 1400;
  const height = colors === 256 ? 1536 : 1330;
  let seed = 13491;
  function sample() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 16;
  }
  const palette = Buffer.alloc(colors * 3);
  for (let i = 0; i < palette.length; i++) palette[i] = sample();
  const rows = Buffer.alloc((width + 1) * height);
  const image = new PNG({ width, height, fill: true });
  for (let y = 0, pos = 0; y < height; y++) {
    for (let x = 0; x < width; x++, pos += 4) {
      const index = sample() % colors;
      palette.copy(image.data, pos, index * 3, index * 3 + 3);
      image.data[pos + 3] = colors === 256 && index % 3 === 0 ? 128 : 255;
      rows[y * (width + 1) + 1 + x] = index;
    }
  }
  if (colors === 512) return { file: PNG.sync.write(image, { colorType: 2, filterType: 0, deflateStrategy: 0 }), pixels: image.data };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 3], 8);
  const alpha = Buffer.from(Array.from({ length: 256 }, (_, i) => i % 3 === 0 ? 128 : 255));
  const file = Buffer.concat([png.subarray(0, 8), chunk("IHDR", header), chunk("PLTE", palette), chunk("tRNS", alpha),
    chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
  return { file, pixels: image.data };
}

it("fits an indexed plot into the chat limit with exactly the same colors and alpha", async () => {
  const source = noisePlot(256);
  const { file } = await published(source.file);
  expect(file[25]).toBe(3);
  expect(file.length).toBeLessThanOrEqual(5 * 1024 ** 2);
  expect(PNG.sync.read(file).data.equals(source.pixels)).toBe(true);
});

it("explains how a small input exceeded the limit after re-encoding", async () => {
  const { file } = noisePlot(512);
  expect(file.length).toBeLessThan(5 * 1024 ** 2);
  await rejected(file, /1400 × 1330 PNG is [\d.]+ MiB \(\d+ bytes\) after encoding.*5 MiB.*Reduce/);
});

it("queues screenshot work in bounded FIFO order and supports abort and queue timeout", async () => {
  const queue = new ImageQueue({ maxActive: 2, maxQueued: 2, queueTimeoutMs: 60 });
  const r1 = await queue.acquire();
  const r2 = await queue.acquire();
  expect([queue.activeCount, queue.queuedCount]).toEqual([2, 0]);

  const order: number[] = [];
  const abortController = new AbortController();
  const q1 = queue.acquire().then((rel) => { order.push(1); return rel; });
  const q2 = queue.acquire(abortController.signal).then((rel) => { order.push(2); return rel; });
  expect(queue.queuedCount).toBe(2);

  // Queue is now full (2 active + 2 queued): additional waiter rejects immediately.
  await expect(queue.acquire()).rejects.toThrow(/busy/i);

  // Aborting a queued waiter rejects it immediately and frees queue capacity.
  abortController.abort(new Error("cancelled while queued"));
  await expect(q2).rejects.toThrow("cancelled while queued");
  expect(queue.queuedCount).toBe(1);

  // A new waiter now fits and is served strictly after q1 (FIFO).
  const q3 = queue.acquire().then((rel) => { order.push(3); return rel; });
  expect(queue.queuedCount).toBe(2);

  r1();
  const rel1 = await q1;
  r2();
  const rel3 = await q3;
  expect(order).toEqual([1, 3]);
  expect([queue.activeCount, queue.queuedCount]).toEqual([2, 0]);

  // Timeout while queued rejects cleanly and removes the waiter.
  const timedOut = queue.acquire();
  await expect(timedOut).rejects.toThrow(/busy/i);
  expect(queue.queuedCount).toBe(0);

  rel1();
  rel3();
  expect([queue.activeCount, queue.queuedCount]).toEqual([0, 0]);
});

it("resolves png-worker URL cleanly for both TypeScript source and compiled JS output", () => {
  expect(pngWorkerUrl("file:///app/dist/chat/computer-image.js").pathname).toBe("/app/dist/chat/png-worker.js");
  expect(pngWorkerUrl("file:///app/dist/chat/computer-image.mjs?v=1").pathname).toBe("/app/dist/chat/png-worker.mjs");
  expect(pngWorkerUrl("file:///app/src/chat/computer-image.ts").pathname).toBe("/app/src/chat/png-worker.ts");
});

it("aborts an in-flight normalizePng worker immediately without waiting for the timeout", async () => {
  const controller = new AbortController();
  const started = performance.now();
  // Use a larger plot so the child process is actively running when aborted.
  const { file } = noisePlot(256);
  const pending = normalizePng(file, { signal: controller.signal, timeoutMs: 10_000 });
  controller.abort(new Error("turn aborted"));
  await expect(pending).rejects.toThrow("turn aborted");
  expect(performance.now() - started).toBeLessThan(2000);
});

it("rejects immediately when normalizePng is called with an already-aborted signal", async () => {
  const controller = new AbortController();
  controller.abort(new Error("already aborted"));
  await expect(normalizePng(png, { signal: controller.signal })).rejects.toThrow("already aborted");
});

it("recovers from a mid-turn lost lease in computer_show_image without holding a PNG queue slot during readFile", async () => {
  h = await startHarness();
  const coordinator = fakeCoordinator();
  let acquired = 0;
  let released = 0;
  const seenSignals: (AbortSignal | undefined)[] = [];
  const queue = new ImageQueue({ maxActive: 1, maxQueued: 1 });
  coordinator.acquire = async () => {
    const attempt = ++acquired;
    let done = false;
    return {
      computerId: "cmp_1",
      leaseId: `lease_${attempt}`,
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
      writeFile: async () => {},
      readFile: async (_path, options = {}) => {
        // Guest file I/O must run before acquiring an ImageQueue decoder slot.
        expect(queue.activeCount).toBe(0);
        seenSignals.push(options.signal);
        if (attempt === 1) throw new CoordinatorError("not_running", "The computer is not running on this server.");
        return png;
      },
      storeFile: async () => { throw new Error("Not implemented."); },
      heartbeat: async () => {},
      release: async () => {
        if (done) return;
        done = true;
        released++;
      },
    } satisfies ComputerHandle;
  };
  const lease = new LeaseManager(h.ctx, coordinator, "bot_atlas", "chat:conv_recover", 60_000);
  const tools = computerImageTool(h.ctx, lease, "conv_recover", queue);
  const controller = new AbortController();
  try {
    const output = await tools.computer_show_image!.execute!(
      input as never,
      { toolCallId: "t1", messages: [], abortSignal: controller.signal } as never,
    );
    expect(acquired).toBe(2);
    expect(released).toBe(1);
    expect(seenSignals).toEqual([controller.signal, controller.signal]);
    expect(queue.activeCount).toBe(0);
    expect(output).toEqual({
      imageId: expect.stringMatching(/^img_/),
      alt: input.alt,
      width: 48,
      height: 32,
      bytes: expect.any(Number),
    });
    const stored = await h.ctx.objects.get(keys.messageParts("conv_recover", (output as { imageId: string }).imageId));
    expect(stored).not.toBeNull();
    expect(PNG.sync.read(Buffer.from(await stored!.bytes())).data).toEqual(PNG.sync.read(png).data);
  } finally {
    await lease.release();
  }
  expect(released).toBe(2);
});

it("aborts computer_show_image promptly during readFile without publishing an object", async () => {
  h = await startHarness();
  const coordinator = fakeCoordinator();
  let acquired = 0;
  let startedRead!: () => void;
  const reading = new Promise<void>((resolve) => { startedRead = resolve; });
  const queue = new ImageQueue({ maxActive: 1, maxQueued: 1 });
  coordinator.acquire = async () => {
    acquired++;
    return {
      computerId: "cmp_1",
      leaseId: `lease_${acquired}`,
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
      writeFile: async () => {},
      readFile: async (_path, options = {}) => {
        expect(queue.activeCount).toBe(0);
        const signal = options.signal;
        expect(signal).toBeDefined();
        startedRead();
        return new Promise<Uint8Array>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
      storeFile: async () => { throw new Error("Not implemented."); },
      heartbeat: async () => {},
      release: async () => {},
    } satisfies ComputerHandle;
  };
  const lease = new LeaseManager(h.ctx, coordinator, "bot_atlas", "chat:conv_abort", 60_000);
  const tools = computerImageTool(h.ctx, lease, "conv_abort", queue);
  const controller = new AbortController();
  const started = performance.now();
  try {
    const pending = tools.computer_show_image!.execute!(
      input as never,
      { toolCallId: "t2", messages: [], abortSignal: controller.signal } as never,
    );
    await reading;
    expect(queue.activeCount).toBe(0);
    controller.abort(new Error("cancelled during readFile"));
    await expect(pending).rejects.toThrow("cancelled during readFile");
    expect(performance.now() - started).toBeLessThan(2000);
    expect(acquired).toBe(1);
    expect(queue.activeCount).toBe(0);
    expect((await h.ctx.objects.list(keys.messagePartsPrefix("conv_abort"))).items).toHaveLength(0);
  } finally {
    await lease.release();
  }
});
