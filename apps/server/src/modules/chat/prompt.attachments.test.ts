import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { fitHistory, textFileAsText } from "./prompt.ts";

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
