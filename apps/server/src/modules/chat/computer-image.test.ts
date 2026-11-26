import { afterEach, expect, it } from "vitest";
import { PNG } from "pngjs";
import { ComputerSpec, keys, type Viewer } from "@botyard/core";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { fakeCoordinator, readChunks, scripted, startHarness, type Harness } from "./test-helpers.ts";
import type { LanguageModelV4 } from "./router.ts";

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
