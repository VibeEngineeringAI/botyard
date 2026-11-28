/**
 * Attachments are inline only: the server never fetches a link for the model (S1).
 * A link is refused when sent, and one already in the history reaches the model as a note.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { keys, type Message, type ModelRef } from "@botyard/core";
import { MAX_ATTACHMENTS } from "./index.ts";
import { linkedFileAsNote, refuseDownloads } from "./prompt.ts";
import type { LanguageModelV4 } from "./router.ts";
import { readChunks, scripted, startHarness, streamedText, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
const realFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = realFetch;
  await h?.close();
  h = undefined;
});

const png = (n = 0) => ({ type: "file", mediaType: "image/png", filename: `${n}.png`, url: "data:image/png;base64,iVBORw0KGgo=" });

describe("sending attachments", () => {
  it("refuses a link, and more than the most files a message can carry", async () => {
    h = await startHarness();
    const bot = await h.addBot("Atlas");
    const { id } = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201);
    const send = (parts: unknown[]) => h!.send(id, "look", { message: { id: "m", role: "user", parts: [{ type: "text", text: "look" }, ...parts] } });

    const link = await send([{ type: "file", mediaType: "image/png", url: "https://internal.example.com/x.png" }]);
    expect(link.status).toBe(400);
    expect((await link.json()).error.message).toBe("Attach the file itself. Links can't be sent as attachments.");

    const many = await send(Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => png(i)));
    expect(many.status).toBe(400);
    expect((await many.json()).error.message).toBe(`A message can carry at most ${MAX_ATTACHMENTS} files.`);

    const broken = await send([{ type: "file", mediaType: "image/png", filename: "x.png", url: "data:image/png;base64,@@not base64@@" }]);
    expect(broken.status).toBe(400);
    expect((await broken.json()).error.message).toBe("x.png could not be read. Attach it again.");
    const unencoded = await send([{ type: "file", mediaType: "application/pdf", url: "data:application/pdf,%25PDF" }]);
    expect(unencoded.status).toBe(400);

    const enough = await send(Array.from({ length: MAX_ATTACHMENTS }, (_, i) => png(i)));
    expect(enough.status, await enough.clone().text()).toBe(200);
    await readChunks(enough);
  });
});

describe("links already in the history", () => {
  it("reach the model as a note naming the link, and nothing is fetched", async () => {
    const fetched: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(String(input instanceof Request ? input.url : input));
      return new Response("INTERNAL", { status: 200, headers: { "content-type": "text/plain" } });
    }) as typeof fetch;
    const eye = scripted([{ text: "one" }, { text: "two" }]);
    h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "eye" ? eye : undefined) as LanguageModelV4 | undefined });
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "eye" }, fallbacks: [] } });
    const { id } = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201);
    // Stored by an earlier version, which accepted https links; and a bot's own answer carrying one.
    const at = h.clock.time - 1_000;
    const old: Message = {
      id: "msg_00000000000000000000000001", conversationId: id, author: { type: "user" }, role: "user", userId: "service", meta: {}, createdAt: at,
      parts: [{ type: "text", text: "read this" }, { type: "file", mediaType: "text/plain", filename: "creds.txt", url: "https://jenkins.corp.example.com/credentials" }],
    };
    const answer: Message = {
      id: "msg_00000000000000000000000002", conversationId: id, author: { type: "bot", botId: bot.id }, role: "assistant", meta: {}, createdAt: at + 1,
      parts: [{ type: "file", mediaType: "image/png", url: "https://169.254.169.254/latest/meta-data/" }, { type: "text", text: "done" }],
    };
    for (const message of [old, answer]) await h.ctx.docs.put(keys.messages(id), keys.message(message.id), message);

    for (const text of ["hello?", "still there?"]) {
      const res = await h.send(id, text);
      expect(res.status, await res.clone().text()).toBe(200);
      const chunks = await readChunks(res);
      expect(chunks.filter((c) => c.type === "error")).toEqual([]);
      expect(streamedText(chunks)).toBeTruthy();
    }
    expect(fetched).toEqual([]);
    const prompt = JSON.stringify(eye.doStreamCalls[1]!.prompt);
    expect(prompt).toContain('[Attached file \\"creds.txt\\" was a link, which Botyard does not open: https://jenkins.corp.example.com/credentials]');
    expect(prompt).toContain("[Attached file was a link, which Botyard does not open: https://169.254.169.254/latest/meta-data/]");
    expect(prompt).not.toContain("INTERNAL");
  });

  it("turns stored inline bytes the SDK cannot decode into a note, so later turns still work", () => {
    expect(linkedFileAsNote({ type: "file", mediaType: "image/png", filename: "x.png", url: "data:image/png;base64,@@" } as never))
      .toEqual({ type: "text", text: '[Attached file "x.png" could not be read.]' });
    const csv = { type: "file", mediaType: "text/csv", url: "data:text/csv,a%2Cb" };
    expect(linkedFileAsNote(csv as never)).toBe(csv);
  });

  it("leaves inline files and provider references alone", () => {
    expect(linkedFileAsNote(png())).toEqual(png());
    const reference = { type: "file", mediaType: "application/pdf", providerReference: { openai: "file_1" } };
    expect(linkedFileAsNote(reference)).toBe(reference);
    expect(linkedFileAsNote({ type: "file", mediaType: "image/png", url: `https://x.example/${"a".repeat(400)}` }).text).toHaveLength(
      "[Attached file was a link, which Botyard does not open: ]".length + 300 + 1,
    );
  });

  it("refuses any download the AI SDK asks for", async () => {
    await expect(refuseDownloads([])).resolves.toEqual([]);
    await expect(refuseDownloads([{ url: new URL("https://example.com/a.png"), isUrlSupportedByModel: false }])).rejects.toThrow(
      "Botyard does not download files from links for a model. Attach the file itself.",
    );
  });
});
