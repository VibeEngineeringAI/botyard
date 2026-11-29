/**
 * The Library tools in real turns, on the coordinator's mock computers and the library module: a file goes
 * from a bot's computer into its person's Library, to a destination folder (with approval where the
 * destination asks for it) and back onto the computer.
 */
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ComputerSpec, keys, type LibraryFile, type Message, type Viewer } from "@botyard/core";
import { coordinatorModule } from "../coordinator/index.ts";
import { MockProvider } from "../coordinator/mock.ts";
import { createLibraryModule } from "../library/index.ts";
import { UNATTENDED_DENIAL } from "./engine.ts";
import { readChunks, scripted, startHarness, type Harness, type Step } from "./test-helpers.ts";

const repoTmp = fileURLToPath(new URL("../../../../../.tmp/", import.meta.url));
let scratch: string;
beforeAll(async () => {
  await mkdir(repoTmp, { recursive: true });
  scratch = await mkdtemp(join(repoTmp, "library-tools-test-"));
});
afterAll(() => rm(scratch, { recursive: true, force: true }));

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const video = new Uint8Array(120_000).map((_, i) => (i * 17 + 3) & 0xff);
const toolNames = (model: ReturnType<typeof scripted>, call = 0) => (model.doStreamCalls[call]?.tools ?? []).map((t) => t.name);
const systemText = (model: ReturnType<typeof scripted>) => JSON.stringify(model.doStreamCalls[0]?.prompt[0]);
const toolParts = (parts: Record<string, unknown>[]) => parts.filter((p) => typeof p.type === "string" && p.type.startsWith("tool-"));

async function setup(steps: Step[]) {
  const dataDir = await mkdtemp(join(scratch, "data-"));
  const media = await mkdtemp(join(scratch, "media-"));
  const drop = await mkdtemp(join(scratch, "drop-"));
  const destinations = [
    { id: "ferrofin-media", name: "Ferrofin media", kind: "folder", folders: ["shows", "movies"], subfolders: true, access: "everyone", folder: { path: media }, connection: "ferrofin-mcp", afterSend: "Call scan_library so the files appear." },
    { id: "drop", name: "Drop box", kind: "folder", access: "everyone", requireApproval: false, folder: { path: drop } },
  ];
  const model = scripted(steps);
  h = await startHarness({ resolveModel: () => model }, {
    BOTYARD_COMPUTERS: "mock", BOTYARD_DATA_DIR: dataDir, BOTYARD_COMPUTER_MIN_FREE_MIB: "0", BOTYARD_DESTINATIONS: JSON.stringify(destinations),
  }, undefined, [coordinatorModule(new MockProvider()), createLibraryModule()]);
  const ann = await h.addUser("ann");
  const bob = await h.addUser("bob");
  const bot = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true }) });
  const coordinator = h.ctx.services.coordinator!;
  const lease = await coordinator.acquire(bot.id, { holder: "setup" });
  await lease.writeFile("/home/user/clip.mp4", video);
  await lease.release();
  const guestFile = async (path: string) => {
    const handle = await coordinator.acquire(bot.id, { holder: "check" });
    try {
      return await handle.readFile(path);
    } finally {
      await handle.release();
    }
  };
  const library = async (viewer: Viewer): Promise<LibraryFile[]> => (await h!.call("GET", "library", undefined, 200, viewer)).items;
  return { model, ann, bob, bot, media, drop, guestFile, library };
}

const direct = async (botId: string, viewer: Viewer) => (await h!.call("POST", "conversations", { kind: "direct", botIds: [botId] }, 201, viewer)).id as string;

it("saves a file from the computer, sends it after approval and loads it back", async () => {
  const { model, ann, bot, media, guestFile, library } = await setup([
    { tool: "library_save", input: { path: "/home/user/clip.mp4", name: "Episode 01.mp4" } },
    { tool: "library_send", input: { file: "Episode 01.mp4", destination: "ferrofin-media", folder: "shows/Danny Go!/Season 01" } },
    { tool: "library_load", input: { file: "Episode 01.mp4", path: "/home/user/back/copy.mp4" } },
    { tool: "library_list", input: {} },
    { text: "Done." },
  ]);
  const id = await direct(bot.id, ann);
  const chunks = await readChunks(await h!.send(id, "put the clip on Ferrofin", {}, ann));
  expect(toolNames(model)).toEqual(expect.arrayContaining(["library_save", "library_load", "library_list", "library_send"]));
  expect(systemText(model)).toContain("Ferrofin media (id: ferrofin-media)");
  expect(systemText(model)).toContain("Folders: shows, movies");

  const saved = chunks.find((c) => c.type === "tool-output-available")?.output;
  expect(saved).toEqual({ id: expect.stringMatching(/^lib_/), name: "Episode 01.mp4", bytes: video.length, contentType: "video/mp4", expiresAt: expect.any(Number) });
  const [file] = await library(ann);
  expect(file).toMatchObject({ id: saved.id, source: { type: "computer", botId: bot.id, path: "/home/user/clip.mp4" } });

  const request = chunks.find((c) => c.type === "tool-approval-request");
  expect(request).toBeDefined();
  await h!.idle();
  const pending = toolParts((await h!.messages(id, ann))[1]!.parts as Record<string, unknown>[]);
  expect(pending[1]).toMatchObject({
    state: "approval-requested",
    approval: { requestReason: `If approved, "Episode 01.mp4" (120000 bytes) is sent to Ferrofin media as shows/Danny Go!/Season 01/Episode 01.mp4.` },
  });
  expect(await readdir(media)).toEqual([]);

  await h!.call("POST", `conversations/${id}/approvals`, { toolCallId: request.toolCallId, approved: true }, 200, ann);
  await h!.idle();
  expect((await readFile(join(media, "shows/Danny Go!/Season 01/Episode 01.mp4"))).equals(Buffer.from(video))).toBe(true);
  const parts = toolParts((await h!.messages(id, ann))[1]!.parts as Record<string, unknown>[]);
  expect(parts.map((p) => [p.type, p.state])).toEqual([
    ["tool-library_save", "output-available"], ["tool-library_send", "output-available"], ["tool-library_load", "output-available"], ["tool-library_list", "output-available"],
  ]);
  expect(parts[1]!.output).toEqual({
    destination: "ferrofin-media", destinationName: "Ferrofin media", path: "shows/Danny Go!/Season 01/Episode 01.mp4", bytes: video.length, next: "Call scan_library so the files appear.",
    message: `Sent "Episode 01.mp4" to Ferrofin media as shows/Danny Go!/Season 01/Episode 01.mp4. Next: Call scan_library so the files appear.`,
  });
  expect(parts[2]!.output).toEqual({ path: "/home/user/back/copy.mp4", bytes: video.length });
  expect(Buffer.from(await guestFile("/home/user/back/copy.mp4")).equals(Buffer.from(video))).toBe(true);
  expect(parts[3]!.output).toMatchObject({
    items: [{ id: saved.id, name: "Episode 01.mp4", bytes: video.length, contentType: "video/mp4", pinned: false, createdAt: expect.any(Number) }],
    destinations: [expect.objectContaining({ id: "ferrofin-media" }), expect.objectContaining({ id: "drop" })],
  });
});

it("writes nothing when the person denies the send, and never loads over an existing file", async () => {
  const { ann, bot, media } = await setup([
    { tool: "library_save", input: { path: "/home/user/clip.mp4" } },
    { tool: "library_send", input: { file: "clip.mp4", destination: "ferrofin-media", folder: "movies" } },
    { tool: "library_load", input: { file: "clip.mp4", path: "/home/user/clip.mp4" } },
    { text: "OK." },
  ]);
  const id = await direct(bot.id, ann);
  const request = (await readChunks(await h!.send(id, "send it", {}, ann))).find((c) => c.type === "tool-approval-request");
  await h!.idle();
  await h!.call("POST", `conversations/${id}/approvals`, { toolCallId: request.toolCallId, approved: false, reason: "not now" }, 200, ann);
  await h!.idle();
  const parts = toolParts((await h!.messages(id, ann))[1]!.parts as Record<string, unknown>[]);
  expect(parts[1]).toMatchObject({ state: "output-denied" });
  expect(parts[2]).toMatchObject({ state: "output-error", errorText: "A file already exists at that path on the computer. Choose another path." });
  expect(await readdir(media)).toEqual([]);
});

it("in a routine run: uses the owner's Library, denies sends that need approval and makes the others", async () => {
  const { ann, bot, media, drop, library } = await setup([
    { tool: "library_save", input: { path: "/home/user/clip.mp4" } },
    { tool: "library_send", input: { file: "clip.mp4", destination: "ferrofin-media", folder: "movies" } },
    { tool: "library_send", input: { file: "clip.mp4", destination: "drop" } },
    { text: "Sent." },
  ]);
  const result = await h!.ctx.services.runner!.run({ botId: bot.id, prompt: "move the clip", trigger: { type: "routine", ref: "rt_1" }, ownerId: ann.userId });
  const [, answer] = await h!.messages(result.conversationId, ann);
  const parts = toolParts(answer!.parts as Record<string, unknown>[]);
  expect(parts.map((p) => p.state)).toEqual(["output-available", "output-denied", "output-available"]);
  expect(parts[1]).toMatchObject({ approval: { approved: false, reason: UNATTENDED_DENIAL } });
  expect(await readdir(media)).toEqual([]);
  expect((await readFile(join(drop, "clip.mp4"))).length).toBe(video.length);
  expect((await library(ann)).map((f) => f.name)).toEqual(["clip.mp4"]);
});

it("gives no Library to a turn without an owner", async () => {
  const { model, bot } = await setup([{ text: "Nothing to do." }]);
  await h!.ctx.services.runner!.run({ botId: bot.id, prompt: "hello", trigger: { type: "webhook", ref: "wh_1" } });
  expect(toolNames(model).filter((name) => name.startsWith("library_"))).toEqual([]);
  expect(systemText(model)).not.toContain("Library");
});

it("never reaches another person's files", async () => {
  const { ann, bob, bot } = await setup([
    { tool: "library_list", input: {} },
    { tool: "library_send", input: { file: "secret.mp4", destination: "drop" } },
    { text: "Nothing there." },
  ]);
  const upload = await h!.app.request("/api/library?name=secret.mp4", {
    method: "POST", headers: { "x-botyard-test-viewer": JSON.stringify(ann), "content-type": "video/mp4" }, body: video,
  });
  expect(upload.status).toBe(201);
  const { id: fileId } = await upload.json() as LibraryFile;
  const id = await direct(bot.id, bob);
  const chunks = await readChunks(await h!.send(id, `send ${fileId}`, {}, bob));
  expect(chunks.find((c) => c.type === "tool-output-available")?.output).toMatchObject({ items: [] });
  expect(chunks.find((c) => c.type === "tool-output-error")?.errorText).toBe(`There is no file "secret.mp4" in the Library. library_list shows what is there.`);
});

it("denies a send that needs approval when its file is saved in the same step, instead of sending it unasked", async () => {
  const { ann, bot, media, library } = await setup([
    { tools: [
      { tool: "library_save", input: { path: "/home/user/clip.mp4" } },
      { tool: "library_send", input: { file: "clip.mp4", destination: "ferrofin-media", folder: "movies" } },
    ] },
    { text: "Saved; I will send it once it is in the Library." },
  ]);
  const id = await direct(bot.id, ann);
  const chunks = await readChunks(await h!.send(id, "save and send the clip", {}, ann));
  await h!.idle();
  // Denied at once: the person is never asked, and nothing waits for an answer.
  expect(chunks.filter((c) => c.type === "tool-approval-response").map((c) => c.approved)).toEqual([false]);
  const parts = toolParts((await h!.messages(id, ann))[1]!.parts as Record<string, unknown>[]);
  const send = parts.find((p) => p.type === "tool-library_send")!;
  expect(send).toMatchObject({ state: "output-denied", approval: { approved: false, reason: expect.stringContaining('There is no single file "clip.mp4" in the Library') } });
  expect((await library(ann)).map((f) => f.name)).toEqual(["clip.mp4"]);
  expect(await readdir(media)).toEqual([]);
});

it("sends only the file the person approved, even when another one takes its name meanwhile", async () => {
  const { ann, bot, media, library } = await setup([
    { tool: "library_save", input: { path: "/home/user/clip.mp4" } },
    { tool: "library_send", input: { file: "clip.mp4", destination: "ferrofin-media", folder: "movies" } },
    { text: "OK." },
  ]);
  const id = await direct(bot.id, ann);
  const request = (await readChunks(await h!.send(id, "send the clip", {}, ann))).find((c) => c.type === "tool-approval-request");
  await h!.idle();
  const storedMsg = (await h!.messages(id, ann))[1]!;
  const waiting = toolParts(storedMsg.parts as Record<string, unknown>[])[1]!;
  const [approved] = await library(ann);
  // HTTP responses strip internal server-only binding metadata; verify the persisted binding in storage.
  expect(waiting.botyardLibraryBinding).toBeUndefined();
  const persisted = (await h!.ctx.docs.get<Message>(keys.messages(id), keys.message(storedMsg.id)))!.data;
  const persistedWaiting = toolParts(persisted.parts as Record<string, unknown>[])[1]!;
  expect(persistedWaiting.botyardLibraryBinding).toEqual({ ownerId: ann.userId, fileId: approved!.id, sha256: approved!.sha256 });

  // The approved file goes, and a different one arrives under the same name before the person answers.
  await h!.call("DELETE", `library/${approved!.id}`, undefined, 200, ann);
  const other = await h!.app.request("/api/library?name=clip.mp4", {
    method: "POST", headers: { "x-botyard-test-viewer": JSON.stringify(ann), "content-type": "video/mp4" }, body: new Uint8Array(10),
  });
  expect(other.status).toBe(201);
  await h!.call("POST", `conversations/${id}/approvals`, { toolCallId: request.toolCallId, approved: true }, 200, ann);
  await h!.idle();
  const send = toolParts((await h!.messages(id, ann))[1]!.parts as Record<string, unknown>[])[1]!;
  expect(send).toMatchObject({ state: "output-error", errorText: "The file that was approved is no longer in the Library, so nothing was sent." });
  expect(await readdir(media)).toEqual([]);
});

it("gives no Library to a group chat, whoever reads it", async () => {
  const { model, ann, bob, bot } = await setup([{ text: "Hello both." }]);
  const other = await h!.addBot("Juno");
  const group = (await h!.call("POST", "conversations", { kind: "group", botIds: [bot.id, other.id], memberIds: [bob.userId] }, 201, ann)).id as string;
  await readChunks(await h!.send(group, "hi", {}, ann));
  await h!.idle();
  expect(toolNames(model).filter((name) => name.startsWith("library_"))).toEqual([]);
  expect(systemText(model)).not.toContain("library_list");
});

it("denies an approved send whose binding is for another person's Library", async () => {
  const { checkApprovedSends, librarySendApprovals } = await import("./library-tools.ts");
  const approvals = librarySendApprovals();
  const part = {
    type: "tool-library_send", toolCallId: "call_1", state: "approval-responded", approval: { id: "a1", approved: true },
    botyardLibraryBinding: { ownerId: "bob", fileId: "lib_x", sha256: "0".repeat(64) },
  };
  const ann: Viewer = { userId: "ann", role: "member", name: "Ann", email: "ann@example.test", via: "session" };
  const [checked] = checkApprovedSends([part], ann, approvals);
  expect(checked).toMatchObject({ approval: { approved: false } });
  expect(approvals.approved.size).toBe(0);
  const [unbound] = checkApprovedSends([{ ...part, botyardLibraryBinding: undefined }], ann, approvals);
  expect(unbound).toMatchObject({ approval: { approved: false } });
  const [ok] = checkApprovedSends([{ ...part, botyardLibraryBinding: { ...part.botyardLibraryBinding, ownerId: "ann" } }], ann, approvals);
  expect(ok).toMatchObject({ approval: { approved: true } });
  expect(approvals.approved.get("call_1")).toMatchObject({ ownerId: "ann", fileId: "lib_x" });
});
