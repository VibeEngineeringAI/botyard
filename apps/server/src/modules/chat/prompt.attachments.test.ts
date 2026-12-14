import type { UIMessage } from "ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRef } from "@botyard/core";
import { promptChars, promptJson } from "./attachmentCost.ts";
import { fitHistory, textFileAsText } from "./prompt.ts";
import { estimateTokens, promptTokens, type LanguageModelV4 } from "./router.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { messagePreview } from "./store.ts";
import { readChunks, scripted, startHarness, streamedText, type Harness } from "./test-helpers.ts";

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

describe("attachments in the prompt", () => {
  it("gives the model an attached text file as text, named", () => {
    const part = { type: "file", mediaType: "text/plain", filename: "notes.md", url: `data:text/plain;base64,${base64("# Plan\nShip on Thursday — ✓")}` };
    expect(textFileAsText(part)).toEqual({ type: "text", text: '<attached_file name="notes.md">\n# Plan\nShip on Thursday — ✓\n</attached_file>' });
  });

  it("reads percent-encoded text data URLs too", () => {
    expect(textFileAsText({ type: "file", mediaType: "text/csv", url: "data:text/csv,a%2Cb%0A1%2C2" })).toEqual({ type: "text", text: '<attached_file name="file">\na,b\n1,2\n</attached_file>' });
  });

  it("says so instead of passing on bytes that are not UTF-8", () => {
    const part = { type: "file", mediaType: "text/plain", filename: "x.txt", url: `data:text/plain;base64,${Buffer.from([0xff, 0xfe, 0x00]).toString("base64")}` };
    expect(textFileAsText(part)).toEqual({ type: "text", text: '[Attached file "x.txt" could not be read as text.]' });
  });

  it("leaves images, PDFs and linked files alone", () => {
    const image = { type: "file", mediaType: "image/png", url: "data:image/png;base64,iVBORw0KGgo=" };
    const pdf = { type: "file", mediaType: "application/pdf", url: "data:application/pdf;base64,JVBERi0=" };
    const linked = { type: "file", mediaType: "text/plain", url: "https://example.com/a.txt" };
    expect(textFileAsText(image)).toBe(image);
    expect(textFileAsText(pdf)).toBe(pdf);
    expect(textFileAsText(linked)).toBe(linked);
  });

  it("keeps a photo in the history on the next turn, rather than counting its base64", () => {
    const photo: UIMessage = {
      id: "m1",
      role: "user",
      parts: [{ type: "text", text: "what is this?" }, { type: "file", mediaType: "image/jpeg", url: `data:image/jpeg;base64,${"A".repeat(140_000)}` }],
    };
    const answer: UIMessage = { id: "m2", role: "assistant", parts: [{ type: "text", text: "A heron." }] };
    const follow: UIMessage = { id: "m3", role: "user", parts: [{ type: "text", text: "and its wingspan?" }] };
    expect(fitHistory([photo, answer, follow]).map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
  });
});

describe("a chat with attachments", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  it("sends a full-size photo and a text file to the model, and keeps the photo for the next turn", async () => {
    const eye = scripted([{ text: "A heron." }, { text: "About 1.8 m." }]);
    h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "eye" ? eye : undefined) as LanguageModelV4 | undefined });
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "eye" }, fallbacks: [] } });
    const { id } = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201);
    // As big as the composer allows: its base64 alone would estimate at ~130,000 tokens.
    const photo = { type: "file", mediaType: "image/jpeg", filename: "bird.jpg", url: `data:image/jpeg;base64,${"/9j/4AAQSkZJRg".repeat(10_000)}` };
    const notes = { type: "file", mediaType: "text/plain", filename: "notes.txt", url: `data:text/plain;base64,${base64("seen at dawn")}` };
    const res = await h.send(id, "what is this?", { message: { id: "m1", role: "user", parts: [{ type: "text", text: "what is this?" }, photo, notes] } });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(streamedText(await readChunks(res))).toBe("A heron.");
    const parts = (eye.doStreamCalls[0]!.prompt.at(-1)!.content as { type: string; text?: string; mediaType?: string }[]);
    expect(parts.map((p) => p.type)).toEqual(["text", "text", "file", "text"]);
    expect(parts[3]!.text).toBe('<attached_file name="notes.txt">\nseen at dawn\n</attached_file>');

    expect(streamedText(await readChunks(await h.send(id, "and its wingspan?")))).toBe("About 1.8 m.");
    const second = eye.doStreamCalls[1]!.prompt;
    expect(second.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "file"))).toBe(true);
    expect(JSON.stringify(second)).not.toContain("left out to fit");
  });

  it("accepts an image-only message without text, strips blank text parts, and routes group chats cleanly", async () => {
    const eye = scripted([{ text: "That's a snowy egret." }, { text: "Looks like dusk." }, { text: "Group reply." }]);
    h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "eye" ? eye : undefined) as LanguageModelV4 | undefined });
    const atlas = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "eye" }, fallbacks: [] } });
    const juno = await h.addBot("Juno", { routing: { primary: { provider: "prv_demo", model: "eye" }, fallbacks: [] } });
    const { id } = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201);
    const photo = { type: "file", mediaType: "image/png", filename: "egret.png", url: "data:image/png;base64,iVBORw0KGgo=" };

    // Image only (no text part at all).
    const first = await h.send(id, "", { message: { id: "m_img_only", role: "user", parts: [photo] } });
    expect(first.status, await first.clone().text()).toBe(200);
    expect(streamedText(await readChunks(first))).toBe("That's a snowy egret.");
    const firstPromptParts = eye.doStreamCalls[0]!.prompt.at(-1)!.content as { type: string; text?: string; mediaType?: string }[];
    expect(firstPromptParts.map((p) => p.type)).toEqual(["text", "file"]);

    // Image with whitespace-only text part: blank text part is dropped before storing and sending to the model.
    const second = await h.send(id, "", { message: { id: "m_img_blank", role: "user", parts: [{ type: "text", text: "   " }, photo] } });
    expect(second.status, await second.clone().text()).toBe(200);
    expect(streamedText(await readChunks(second))).toBe("Looks like dusk.");
    const secondPromptParts = eye.doStreamCalls[1]!.prompt.at(-1)!.content as { type: string; text?: string; mediaType?: string }[];
    expect(secondPromptParts.map((p) => p.type)).toEqual(["text", "file"]);

    const stored = (await h.messages(id)).filter((m) => m.role === "user");
    expect(stored).toHaveLength(2);
    for (const msg of stored) {
      expect(msg.parts.some((p) => p.type === "text")).toBe(false);
      expect(msg.parts.some((p) => p.type === "file")).toBe(true);
    }

    // Group chat with multiple bots: image-only message picks the first bot without calling a router model.
    const group = await h.call("POST", "conversations", { kind: "group", title: "Birds", botIds: [atlas.id, juno.id] }, 201);
    const groupRes = await h.send(group.id, "", { message: { id: "m_group_img", role: "user", parts: [photo] } });
    expect(groupRes.status, await groupRes.clone().text()).toBe(200);
    expect(streamedText(await readChunks(groupRes))).toBe("Group reply.");
  });

  it("summarizes attachment-only messages for conversation previews", () => {
    const img = { type: "file", mediaType: "image/png", filename: "shot.png", url: "data:image/png;base64,iVBORw0KGgo=" };
    const pdf = { type: "file", mediaType: "application/pdf", filename: "report.pdf", url: "data:application/pdf;base64,JVBERi0=" };
    expect(messagePreview({ parts: [img] })).toBe("Image");
    expect(messagePreview({ parts: [img, img] })).toBe("2 images");
    expect(messagePreview({ parts: [pdf] })).toBe("report.pdf");
    expect(messagePreview({ parts: [img, pdf] })).toBe("2 attachments");
    expect(messagePreview({ parts: [{ type: "text", text: "Look at this" }, img] })).toBe("Look at this");
  });
});

describe("promptJson", () => {
  it("counts an inline photo at about 1,500 tokens whatever its size", () => {
    const big = { type: "file", mediaType: "image/png", url: `data:image/png;base64,${"A".repeat(140_000)}` };
    expect(estimateTokens(promptJson([big]))).toBeLessThan(1_600);
    // The model prompt's own shape: bytes wrapped in { type: "data" }.
    const bytes = { type: "file", mediaType: "application/pdf", data: { type: "data", data: new Uint8Array(90_000) } };
    // 90,000 bytes are 120,000 base64 characters: about 10,000 tokens, not 108,000.
    expect(estimateTokens(promptJson([bytes]))).toBeGreaterThanOrEqual(10_000);
    expect(estimateTokens(promptJson([bytes]))).toBeLessThan(10_100);
  });
});

describe("attachments in compaction", () => {
  it("gives the summarizer an inline text file's contents, and an image's name only", async () => {
    const { entryFor } = await import("../compaction/summary.ts");
    const message = {
      id: "m1", conversationId: "c", role: "user", author: { type: "user" }, userId: "u", createdAt: 0,
      parts: [
        { type: "text", text: "Keep this order number for later" },
        { type: "file", mediaType: "text/plain", filename: "notes.txt", url: `data:text/plain;base64,${base64("order 88-1234")}` },
        { type: "file", mediaType: "image/png", filename: "a.png", url: `data:image/png;base64,${"A".repeat(5_000)}` },
      ],
    } as unknown as Parameters<typeof entryFor>[0];
    const { text } = entryFor(message, new Map(), 2_000);
    expect(text).toContain('<attached_file name="notes.txt">\norder 88-1234\n</attached_file>');
    expect(text).toContain('"filename":"a.png"');
    expect(text).not.toContain("AAAA");
  });

  it("counts a model's own reasoning image like any other image", () => {
    const part = { type: "reasoning-file", mediaType: "image/png", data: { type: "data", data: "A".repeat(140_000) } };
    expect(estimateTokens(promptJson([part]))).toBeLessThan(1_600);
  });
});

const COST = "BOTYARD_CHAT_PROMPT_COST";
const costParams = simulationParams(COST, { runs: 40, steps: 6 });

describe("counting attachments without building filler", () => {
  it("gives the same length, and the same tokens to within rounding, as the JSON with filler, for random prompts", async () => {
    await forEachSeed(COST, costParams, (_seed, random) => {
      const b64 = (n: number) => "QUJD".repeat(n);
      const part = (): unknown => pickOne(random, [
        () => ({ type: "text", text: "hello  world\n".repeat(1 + pickInt(random, 4)) }),
        () => ({ type: "file", mediaType: pickOne(random, ["image/png", "text/plain", "application/pdf", ""]), url: `data:x;base64,${b64(1 + pickInt(random, 3000))}` }),
        () => ({ type: "file", mediaType: "image/jpeg", url: "https://example.test/a.jpg" }),
        () => ({ type: "image-data", data: b64(1 + pickInt(random, 500)) }),
        () => ({ type: "file-data", mediaType: "text/csv", data: new Uint8Array(1 + pickInt(random, 900)) }),
        () => ({ type: "media", mediaType: "image/webp", data: { type: "data", data: b64(10) } }),
        () => ({ kind: "browser-observation", shot: { id: "s1", mediaType: "image/jpeg" }, note: "seen" }),
        () => ({ type: "tool-result", output: { type: "content", value: [{ type: "image-data", data: b64(40) }] } }),
      ])();
      const prompt = Array.from({ length: costParams.steps }, () => ({ role: pickOne(random, ["user", "assistant"]), content: Array.from({ length: 1 + pickInt(random, 4) }, part) }));
      // Whitespace counts in fractions, and adding the attachments last instead of in place can move the
      // floating-point sum across a whole number: at most one token either way.
      expect(Math.abs(promptTokens(prompt) - estimateTokens(promptJson(prompt)))).toBeLessThanOrEqual(1);
      expect(promptChars(prompt)).toBe(promptJson(prompt).length);
    });
  });
});
