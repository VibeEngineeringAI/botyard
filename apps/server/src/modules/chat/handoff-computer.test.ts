/**
 * The consent boundary for the computer when a person's message is passed to another bot:
 * turning the computer off for a message covers the work every bot does on it, whether the
 * person picked the bot with @ (handoff.ts) or the chat's bot asked it with message_bot.
 * Synthetic tools only: a fake coordinator and scripted models.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ComputerSpec, type Message, type ModelRef } from "@botyard/core";
import { owedHandoffs } from "./handoff.ts";
import type { LanguageModelV4 } from "./router.ts";
import { fakeCoordinator, readChunks, scripted, startHarness, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const COMPUTER = { computer: ComputerSpec.parse({ enabled: true }) };
const routed = (model: string) => ({ routing: { primary: { provider: "prv_demo", model }, fallbacks: [] } });
type Scripted = { doStreamCalls: { tools?: { name: string }[] }[] };
const offersComputer = (model: Scripted) => model.doStreamCalls.map((call) => (call.tools ?? []).some((tool) => tool.name.startsWith("computer_")));

async function setup(atlasModel: LanguageModelV4, junoModel: LanguageModelV4) {
  const models: Record<string, LanguageModelV4> = { "handoff-atlas": atlasModel, "handoff-juno": junoModel };
  h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => models[ref.model] });
  h.ctx.services.coordinator = fakeCoordinator();
  const atlas = await h.addBot("HandoffAtlas", { ...routed("handoff-atlas"), ...COMPUTER });
  const juno = await h.addBot("HandoffJuno", { ...routed("handoff-juno"), ...COMPUTER });
  const { id } = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201);
  return { harness: h, atlas, juno, id: id as string };
}

describe("a bot the person picked with @", () => {
  it("answers without its computer when the person turned the computer off for the message", async () => {
    const atlasModel = scripted([{ text: "Atlas answers." }]);
    const junoModel = scripted([{ text: "Juno answers." }]);
    const { harness, juno, id } = await setup(atlasModel, junoModel);
    await readChunks(await harness.send(id, "@HandoffJuno check staging", { mentions: [juno.id], useComputer: false }));
    await harness.idle();
    expect(offersComputer(junoModel as unknown as Scripted)).toEqual([false]);
    expect(offersComputer(atlasModel as unknown as Scripted)).toEqual([false]);
    const [asked] = await harness.messages(id);
    expect(asked!.parts).toContainEqual({ type: "data-botyard-handoff", data: { botIds: [juno.id], useComputer: false } });
  });

  it("keeps its computer when the person left it on", async () => {
    const atlasModel = scripted([{ text: "Atlas answers." }]);
    const junoModel = scripted([{ text: "Juno answers." }]);
    const { harness, juno, id } = await setup(atlasModel, junoModel);
    await readChunks(await harness.send(id, "@HandoffJuno check staging", { mentions: [juno.id] }));
    await harness.idle();
    expect(offersComputer(junoModel as unknown as Scripted)).toEqual([true]);
  });

  it("reads the choice from the message, falling back to the turn's for picks stored before it was recorded", () => {
    const user = (id: string, data: Record<string, unknown>): Message => ({
      id, conversationId: "c", author: { type: "user" }, role: "user", parts: [{ type: "text", text: "hi" }, { type: "data-botyard-handoff", data }], meta: {}, createdAt: 1,
    });
    expect(owedHandoffs([user("m1", { botIds: ["b1"], useComputer: false }), user("m2", { botIds: ["b2"] })])).toEqual([
      { messageId: "m1", botId: "b1", text: "hi", useComputer: false },
      { messageId: "m2", botId: "b2", text: "hi" },
    ]);
  });
});

describe("a bot the chat's bot asks with message_bot", () => {
  it("inherits the asking turn's choice: off when the person turned the computer off", async () => {
    const atlasModel = scripted((prompt) => ((prompt as { role: string }[]).at(-1)!.role === "tool" ? { text: "Asked." } : { tool: "message_bot", input: { bot: "HandoffJuno", message: "please check" } }));
    const junoModel = scripted([{ text: "Checked." }]);
    const { harness, id } = await setup(atlasModel, junoModel);
    const chunks = await readChunks(await harness.send(id, "ask Juno to check", { useComputer: false }));
    expect(chunks.find((c) => c.type === "tool-output-available")?.output).toMatchObject({ reply: "Checked." });
    await harness.idle();
    expect(offersComputer(junoModel as unknown as Scripted)).toEqual([false]);
  });

  it("leaves the asked bot its computer when the asking turn has it", async () => {
    const atlasModel = scripted((prompt) => ((prompt as { role: string }[]).at(-1)!.role === "tool" ? { text: "Asked." } : { tool: "message_bot", input: { bot: "HandoffJuno", message: "please check" } }));
    const junoModel = scripted([{ text: "Checked." }]);
    const { harness, id } = await setup(atlasModel, junoModel);
    await readChunks(await harness.send(id, "ask Juno to check"));
    await harness.idle();
    expect(offersComputer(junoModel as unknown as Scripted)).toEqual([true]);
  });
});
