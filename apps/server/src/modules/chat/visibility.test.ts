/**
 * What a bot reads of other bots in a group chat: only bots of its own creator,
 * or bots both creators connected it with (visibility.ts).
 */
import { afterEach, describe, expect, it } from "vitest";
import { Checkpoint, keys, type Compactor, type Message, type ModelRef } from "@botyard/core";
import type { LanguageModelV4 } from "./router.ts";
import { transcriptFor } from "./prompt.ts";
import { readChunks, scripted, startHarness, type Harness } from "./test-helpers.ts";
import { seesBot } from "./visibility.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const routed = (model: string) => ({ routing: { primary: { provider: "prv_demo", model }, fallbacks: [] } });
const promptText = (model: { doStreamCalls: { prompt: unknown[] }[] }, call: number) => JSON.stringify(model.doStreamCalls[call]!.prompt);
const HIDDEN = "A reply from Atlas is hidden: Atlas's creator and your creator have not connected your two bots.";

async function group(options: { junoCreator: string; connected?: boolean }) {
  const atlasModel = scripted([{ text: "ATLAS-PLAN: the budget is 42." }]);
  const junoModel = scripted([{ text: "Juno here." }]);
  h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => ({ atlas: atlasModel, juno: junoModel })[ref.model] as LanguageModelV4 | undefined });
  const atlas = await h.addBot("Atlas", { ...routed("atlas"), createdBy: "u_ada", ...(options.connected ? { connectedBots: ["bot_juno"] } : {}) });
  const juno = await h.addBot("Juno", { ...routed("juno"), createdBy: options.junoCreator, ...(options.connected ? { connectedBots: [atlas.id] } : {}) });
  const id = (await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id] }, 201)).id as string;
  const ask = async (text: string, mentions: string[]) => {
    await readChunks(await h!.send(id, text, { mentions }));
    await h!.idle();
  };
  return { atlas, juno, id, ask, atlasModel, junoModel };
}

describe("a bot in a group chat", () => {
  it("does not read the reply of another person's bot it is not connected with, only a note where it stood", async () => {
    const { atlas, juno, ask, junoModel } = await group({ junoCreator: "u_mo" });
    await ask("@Atlas @Juno plan the launch", [atlas.id, juno.id]);
    const prompt = promptText(junoModel, 0);
    expect(prompt).not.toContain("ATLAS-PLAN");
    expect(prompt).not.toContain("budget is 42");
    expect(prompt).toContain(HIDDEN);
    // The person's own words are always shown.
    expect(prompt).toContain("plan the launch");
    // Order is kept: the note comes after the person's message.
    expect(prompt.indexOf("plan the launch")).toBeLessThan(prompt.indexOf(HIDDEN));

    // Once both creators connect the two bots, Juno reads Atlas's replies, earlier ones included.
    await h!.ctx.docs.put(keys.workspace, keys.bot(atlas.id), { ...atlas, connectedBots: [juno.id] });
    await h!.ctx.docs.put(keys.workspace, keys.bot(juno.id), { ...juno, connectedBots: [atlas.id] });
    await ask("@Juno and now?", [juno.id]);
    expect(promptText(junoModel, 1)).toContain("Atlas: ATLAS-PLAN: the budget is 42.");
    expect(promptText(junoModel, 1)).not.toContain("is hidden");
  });

  it("reads the replies of bots with the same creator", async () => {
    const { atlas, juno, ask, junoModel, atlasModel } = await group({ junoCreator: "u_ada" });
    await ask("@Atlas @Juno plan the launch", [atlas.id, juno.id]);
    expect(promptText(junoModel, 0)).toContain("Atlas: ATLAS-PLAN");
    await ask("@Atlas and you?", [atlas.id]);
    expect(promptText(atlasModel, 1)).toContain("Juno: Juno here.");
  });

  it("gets no shared summary that was written from a hidden bot's replies; bots that may read them all still do", async () => {
    const { atlas, juno, id, ask, atlasModel, junoModel } = await group({ junoCreator: "u_mo" });
    await ask("@Atlas plan the launch", [atlas.id]);
    // A checkpoint whose summary covers everything so far, Atlas's reply included.
    const stored = (await h!.ctx.docs.query<Message>(keys.messages(id), { prefix: "msg#" })).items.map((d) => d.data);
    const checkpoint = Checkpoint.parse({
      id: "ckpt_1", conversationId: id, coversThrough: stored.at(-1)!.id, messagesCovered: stored.length, summary: "SUMMARY-SECRET: Atlas set the budget at 42.",
      tokensBefore: 9000, tokensAfter: 300, model: { provider: "prv_demo", model: "atlas" }, reason: "threshold", createdAt: stored.at(-1)!.createdAt,
    });
    const compactor: Compactor = {
      async contextFor(conversationId) {
        const all = (await h!.ctx.docs.query<Message>(keys.messages(conversationId), { prefix: "msg#" })).items.map((d) => d.data);
        return { checkpoint, pinned: [], messages: all.filter((m) => m.id > checkpoint.coversThrough) };
      },
      compact: async () => null,
      schedule: async () => {},
    };
    h!.ctx.services.compactor = compactor;

    await ask("@Juno what is the plan?", [juno.id]);
    const prompt = promptText(junoModel, 0);
    expect(prompt).not.toContain("SUMMARY-SECRET");
    expect(prompt).not.toContain("ATLAS-PLAN");
    // Instead of the summary, the messages themselves, with the hidden one as a note.
    expect(prompt).toContain("plan the launch");
    expect(prompt).toContain(HIDDEN);

    // Atlas wrote every message the summary covers that came from a bot, so it gets the summary.
    await ask("@Atlas and?", [atlas.id]);
    expect(promptText(atlasModel, 1)).toContain("SUMMARY-SECRET");
  });
});

describe("visibility rules", () => {
  const bot = (id: string, createdBy: string | undefined, connectedBots: string[] = []) =>
    ({ id, createdBy, canMessage: [] as string[], connectedBots }) as const;

  it("needs the same creator, or a connection both creators made", () => {
    expect(seesBot(bot("a", "u1"), bot("b", "u1"))).toBe(true);
    expect(seesBot(bot("a", undefined), bot("b", undefined))).toBe(true);
    expect(seesBot(bot("a", "u1"), bot("b", "u2"))).toBe(false);
    expect(seesBot(bot("a", "u1", ["b"]), bot("b", "u2"))).toBe(false);
    expect(seesBot(bot("a", "u1", ["b"]), bot("b", "u2", ["a"]))).toBe(true);
    expect(seesBot(bot("a", "u1"), bot("b", undefined))).toBe(false);
    // A bot that no longer exists has nobody who agreed.
    expect(seesBot(bot("a", "u1"), undefined)).toBe(false);
  });

  it("leaves transcripts alone when nothing is hidden (direct and bot-to-bot chats)", () => {
    const reader = { id: "bot_juno" } as Parameters<typeof transcriptFor>[0];
    const message = { id: "m1", conversationId: "c", author: { type: "bot", botId: "bot_atlas" }, role: "assistant", parts: [{ type: "text", text: "hi" }], meta: {}, createdAt: 1 } as Message;
    const names = new Map([["bot_atlas", "Atlas"]]);
    expect(transcriptFor(reader, [message], names)).toEqual(transcriptFor(reader, [message], names, new Set()));
    expect(JSON.stringify(transcriptFor(reader, [message], names))).toContain("Atlas: hi");
    expect(JSON.stringify(transcriptFor(reader, [message], names, new Set(["bot_atlas"])))).not.toContain("Atlas: hi");
  });
});
