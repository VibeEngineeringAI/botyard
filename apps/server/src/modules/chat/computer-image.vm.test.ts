import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ComputerSpec } from "@botyard/core";
import { PNG } from "pngjs";
import coordinator from "../coordinator/index.ts";
import { readChunks, scripted, startHarness } from "./test-helpers.ts";
import type { LanguageModelV4 } from "./router.ts";

it.skipIf(process.env.BOTYARD_TEST_VM !== "1")("serves pixels from a real offline base VM after shutdown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botyard-chat-image-"));
  const input = { path: "/tmp/run chart.png", alt: "Run times" };
  const model = scripted([{ tool: "computer_show_image", input }, { text: "Here is the plot." }]);
  const h = await startHarness({ resolveModel: () => model as LanguageModelV4 }, { BOTYARD_DATA_DIR: dir });
  try {
    await coordinator.setup(h.app, h.ctx);
    const bot = await h.addBot("Atlas", { computer: ComputerSpec.parse({ enabled: true, distro: "none", network: false, diskMiB: 64 }) });
    const service = h.ctx.services.coordinator!;
    const lease = await service.acquire(bot.id, { holder: "plot" });
    const plot = new PNG({ width: 3, height: 1, fill: true });
    plot.data.set([8, 100, 90, 255, 28, 145, 98, 255, 89, 190, 120, 255]);
    try {
      await lease.writeFile(input.path, PNG.sync.write(plot));
    } finally {
      await lease.release();
    }
    const { id } = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201);
    const chunks = await readChunks(await h.send(id, "show my plot"));
    await h.idle();
    const output = chunks.find(c => c.type === "tool-output-available")?.output;
    expect(output).toMatchObject({ alt: input.alt, width: 3, height: 1 });
    await service.stop(lease.computerId, { snapshot: false });
    const response = await h.app.request(`/api/conversations/${id}/images/${output.imageId}`);
    expect(response.status).toBe(200);
    expect(PNG.sync.read(Buffer.from(await response.arrayBuffer())).data).toEqual(plot.data);
  } finally {
    await h.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
