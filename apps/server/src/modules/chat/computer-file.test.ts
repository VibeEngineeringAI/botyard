import { afterEach, expect, it } from "vitest";
import { ComputerSpec, keys, type Viewer } from "@botyard/core";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { requestedRange, sharedFileLimits, sharedFileName, sharedMediaType } from "./computer-file.ts";
import { fakeCoordinator, readChunks, scripted, startHarness, type Harness } from "./test-helpers.ts";
import type { LanguageModelV4 } from "./router.ts";

const video = new Uint8Array(50_000);
for (let i = 0; i < video.length; i++) video[i] = (i * 13 + 5) & 0xff;
const path = "videos/Blender – Spring [WhWc3b3KhnY].mp4";
let h: Harness;
afterEach(async () => h?.close());

async function setup(options: { file?: Uint8Array | null; input?: Record<string, unknown>; env?: Record<string, string>; calls?: number } = {}) {
  const input = options.input ?? { path };
  const model = scripted([...Array.from({ length: options.calls ?? 1 }, () => ({ tool: "computer_share_file", input })), { text: "Here it is." }]);
  h = await startHarness({ resolveModel: () => model as LanguageModelV4 }, options.env ?? {});
  const computer = fakeCoordinator();
  computer.objects = h.ctx.objects;
  if (options.file !== null) computer.files.set(path, options.file ?? video);
  h.ctx.services.coordinator = computer;
  const owner = await h.addUser("owner");
  const member = await h.addUser("member");
  const bot = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true }) });
  const second = await h.addBot("Juno");
  const { id } = await h.call("POST", "conversations", { kind: "group", botIds: [bot.id, second.id], memberIds: [member.userId], maxBotTurns: 1 }, 201, owner);
  const chunks = await readChunks(await h.send(id, "send me the video", { mentions: [bot.id] }, owner));
  await h.idle();
  expect(computer.leasesHeld).toBe(0);
  const outputs = chunks.filter(c => c.type === "tool-output-available").map(c => c.output);
  const errors = chunks.filter(c => c.type === "tool-output-error").map(c => c.errorText as string);
  const get = (viewer: Viewer, fileId: string, headers: Record<string, string> = {}) =>
    h.app.request(`/api/conversations/${id}/files/${fileId}`, { headers: { [TEST_VIEWER_HEADER]: JSON.stringify(viewer), ...headers } });
  return { id, owner, member, model, outputs, errors, get };
}

const same = (response: Response, start: number, end: number) =>
  response.arrayBuffer().then(body => Buffer.from(body).equals(Buffer.from(video.subarray(start, end + 1))));

it("stores the file with the conversation and serves it to its readers as an attachment", async () => {
  const { id, owner, member, model, outputs, get } = await setup();
  expect(outputs).toEqual([{ fileId: expect.stringMatching(/^file_[0-9a-hjkmnp-tv-z]{26}$/), name: "Blender – Spring [WhWc3b3KhnY].mp4", mediaType: "video/mp4", bytes: video.length }]);
  const { fileId } = outputs[0];
  // The model and the transcript hold the reference, never the bytes.
  expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt)).toContain(fileId);

  const served = await get(member, fileId);
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("video/mp4");
  expect(served.headers.get("content-length")).toBe(String(video.length));
  expect(served.headers.get("accept-ranges")).toBe("bytes");
  expect(served.headers.get("x-content-type-options")).toBe("nosniff");
  expect(served.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  expect(served.headers.get("cache-control")).toContain("no-store");
  expect(served.headers.get("content-disposition")).toBe(
    `attachment; filename="Blender _ Spring [WhWc3b3KhnY].mp4"; filename*=UTF-8''Blender%20%E2%80%93%20Spring%20%5BWhWc3b3KhnY%5D.mp4`,
  );
  expect(await same(served, 0, video.length - 1)).toBe(true);

  // Only people who can read the conversation, and only while they can.
  expect((await get(await h.addUser("other", "admin"), fileId)).status).toBe(404);
  expect((await h.app.request(`/api/conversations/${id}/files/${fileId}`, { headers: { authorization: "Bearer invalid" } })).status).toBe(401);
  await h.call("PATCH", `conversations/${id}`, { memberIds: [] }, 200, owner);
  expect((await get(member, fileId)).status).toBe(404);
  // An image id, or any other object of the conversation, is not a shared file.
  expect((await get(owner, "img_" + fileId.slice(5))).status).toBe(404);
  expect((await get(owner, "file_abc")).status).toBe(404);

  await h.call("DELETE", `conversations/${id}`, undefined, 200, owner);
  expect(await h.ctx.objects.head(keys.messageParts(id, fileId))).toBeNull();
});

it("serves the byte range a player asks for", async () => {
  const { owner, outputs, get } = await setup();
  const { fileId } = outputs[0];
  const range = (value: string) => get(owner, fileId, { range: value });

  const first = await range("bytes=0-1");
  expect(first.status).toBe(206);
  expect(first.headers.get("content-range")).toBe(`bytes 0-1/${video.length}`);
  expect(first.headers.get("content-length")).toBe("2");
  expect(await same(first, 0, 1)).toBe(true);

  const middle = await range("bytes=1000-20999");
  expect(middle.headers.get("content-range")).toBe(`bytes 1000-20999/${video.length}`);
  expect(await same(middle, 1000, 20_999)).toBe(true);

  const open = await range("bytes=49990-");
  expect(open.headers.get("content-range")).toBe(`bytes 49990-49999/${video.length}`);
  expect(await same(open, 49_990, 49_999)).toBe(true);

  const suffix = await range("bytes=-100");
  expect(suffix.headers.get("content-range")).toBe(`bytes 49900-49999/${video.length}`);
  expect(await same(suffix, 49_900, 49_999)).toBe(true);

  // An end past the file is cut to it; a start past the file cannot be served.
  expect((await range("bytes=49000-999999")).headers.get("content-range")).toBe(`bytes 49000-49999/${video.length}`);
  const past = await range("bytes=50000-");
  expect(past.status).toBe(416);
  expect(past.headers.get("content-range")).toBe(`bytes */${video.length}`);
  // Several ranges or another unit get the whole file, which the specification allows.
  for (const value of ["bytes=0-1,5-9", "items=0-1", "bytes=abc", "bytes=9-2"]) {
    const whole = await range(value);
    expect(whole.status, value).toBe(200);
    expect(whole.headers.get("content-length")).toBe(String(video.length));
    await whole.body?.cancel();
  }
});

it("reads the range header the way HTTP defines it", () => {
  expect(requestedRange(undefined, 100)).toBeUndefined();
  expect(requestedRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
  expect(requestedRange("bytes=-0", 100)).toBe("unsatisfiable");
  expect(requestedRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
  expect(requestedRange("bytes=0-", 0)).toBe("unsatisfiable");
  expect(requestedRange("bytes=-5", 0)).toBe("unsatisfiable");
  expect(requestedRange("bytes=-", 100)).toBeUndefined();
  expect(requestedRange("bytes=99999999999999999999-", 100)).toBeUndefined();
});

it("names and types files so that nothing is served as a page", () => {
  expect(sharedFileName("/home/user/videos/a.mp4")).toBe("a.mp4");
  expect(sharedFileName("/home/user/x.bin", "../../etc/passwd")).toBe("passwd");
  expect(sharedFileName("/tmp/evil‮gpj.exe")).toBe("evilgpj.exe");
  expect(sharedFileName("/tmp/line\r\nbreak.mp4")).toBe("linebreak.mp4");
  expect(sharedFileName("/")).toBe("file");
  expect(sharedFileName("..")).toBe("file");
  const long = sharedFileName("x".repeat(300) + "é.webm");
  expect([...long]).toHaveLength(120);
  expect(long.endsWith(".webm")).toBe(true);
  expect(sharedMediaType("clip.MP4")).toBe("video/mp4");
  expect(sharedMediaType("talk.m4a")).toBe("audio/mp4");
  expect(sharedMediaType("notes.srt")).toBe("text/plain");
  for (const name of ["page.html", "page.htm", "drawing.svg", "feed.xml", "app.js", "archive", "x.mp4.exe"]) {
    expect(sharedMediaType(name), name).toBe("application/octet-stream");
  }
});

it("uses the name the bot gives, and serves an unknown type as a plain download", async () => {
  const { owner, outputs, get } = await setup({ input: { path, name: "report.html" } });
  expect(outputs[0]).toMatchObject({ name: "report.html", mediaType: "application/octet-stream" });
  const served = await get(owner, outputs[0].fileId);
  expect(served.headers.get("content-type")).toBe("application/octet-stream");
  expect(served.headers.get("content-disposition")).toContain(`attachment; filename="report.html"`);
  await served.body?.cancel();
});

it("refuses a missing file and a file over the limit without storing anything", async () => {
  const missing = await setup({ file: null });
  expect(missing.errors[0]).toContain("Could not read the file");
  expect((await h.ctx.objects.list(keys.messagePartsPrefix(missing.id))).items).toHaveLength(0);
  await h.close();

  const large = await setup({ file: new Uint8Array(2 * 1024 * 1024 + 1), env: { BOTYARD_SHARED_FILE_MAX_MIB: "2" } });
  expect(large.errors[0]).toBe("The file is larger than the limit for one shared file.");
  expect((await h.ctx.objects.list(keys.messagePartsPrefix(large.id))).items).toHaveLength(0);
});

it("stops sharing once the conversation holds its limit of files", async () => {
  const file = new Uint8Array(1024 * 1024);
  const { id, outputs, errors } = await setup({ file, calls: 3, env: { BOTYARD_SHARED_FILE_MAX_MIB: "1", BOTYARD_SHARED_FILES_PER_CHAT_MIB: "2" } });
  expect(outputs).toHaveLength(2);
  expect(errors).toEqual([expect.stringContaining("already holds 2.0 MiB of shared files, which is its limit")]);
  expect((await h.ctx.objects.list(keys.messagePartsPrefix(id))).items).toHaveLength(2);
});

it("reads its limits from the environment", () => {
  expect(sharedFileLimits({})).toEqual({ maxFileBytes: 1024 ** 3, maxConversationBytes: 5 * 1024 ** 3 });
  // A conversation always has room for one file of the largest size.
  expect(sharedFileLimits({ BOTYARD_SHARED_FILE_MAX_MIB: "8192" }).maxConversationBytes).toBe(8192 * 1024 ** 2);
  expect(() => sharedFileLimits({ BOTYARD_SHARED_FILE_MAX_MIB: "0" })).toThrow("positive whole number");
  expect(() => sharedFileLimits({ BOTYARD_SHARED_FILES_PER_CHAT_MIB: "lots" })).toThrow("positive whole number");
});
