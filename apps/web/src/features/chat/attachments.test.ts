import { describe, expect, it } from "vitest";
import { attachmentKind, readAttachment } from "./attachments.ts";

describe("attachmentKind", () => {
  it("sorts files into what a model can read", () => {
    expect(attachmentKind({ name: "a.png", type: "image/png" })).toBe("image");
    expect(attachmentKind({ name: "a.pdf", type: "application/pdf" })).toBe("pdf");
    // Browsers call TypeScript files video; the extension wins.
    expect(attachmentKind({ name: "app.ts", type: "video/mp2t" })).toBe("text");
    expect(attachmentKind({ name: "README", type: "text/plain" })).toBe("text");
    expect(attachmentKind({ name: "page.html", type: "text/html" })).toBeNull();
    expect(attachmentKind({ name: "a.svg", type: "image/svg+xml" })).toBeNull();
    expect(attachmentKind({ name: "a.zip", type: "application/zip" })).toBeNull();
  });
});

describe("readAttachment", () => {
  it("sends text as UTF-8 text/plain whatever the browser called it", async () => {
    const a = await readAttachment(new File(["const é = 1;"], "x.ts", { type: "video/mp2t" }), 10_000, "a1");
    expect(a.part.mediaType).toBe("text/plain");
    expect(new TextDecoder().decode(Uint8Array.from(atob(a.part.url.split(",")[1]!), (c) => c.charCodeAt(0)))).toBe("const é = 1;");
  });

  it("refuses a binary file with a text name", async () => {
    await expect(readAttachment(new File([new Uint8Array([0xff, 0xfe, 0xfd])], "data.csv"), 10_000, "a1")).rejects.toThrow("data.csv is not a text file Botyard can read.");
  });

  it("refuses when the message has no room left", async () => {
    await expect(readAttachment(new File(["hi"], "a.txt", { type: "text/plain" }), 1_000, "a1")).rejects.toThrow("This message has no room for another attachment.");
  });
});
