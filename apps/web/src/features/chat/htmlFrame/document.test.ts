import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildPolicy } from "../../../../csp.ts";
import { buildFrame, FRAME_MAX_HEIGHT, FRAME_MIN_HEIGHT, frameDocument, readFrameMessage } from "./document.ts";
import { FRAME_POLICY, FRAME_SANDBOX, FRAME_SCRIPT, FRAME_SCRIPT_HASH } from "./policy.ts";
import { openableLink, sanitizeFrameHtml } from "./sanitize.ts";

describe("the frame's policy", () => {
  it("names the hash of exactly the script that ships", () => {
    expect(FRAME_SCRIPT_HASH).toBe(`'sha256-${createHash("sha256").update(FRAME_SCRIPT).digest("base64")}'`);
  });

  it("allows that one script and nothing from the network", () => {
    const directives = Object.fromEntries(FRAME_POLICY.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1).join(" ")]));
    expect(directives["default-src"]).toBe("'none'");
    expect(directives["script-src"]).toBe(FRAME_SCRIPT_HASH);
    expect(directives["script-src-attr"]).toBe("'none'");
    expect(directives["connect-src"]).toBe("'none'");
    expect(directives["img-src"]).toBe("data:");
    expect(directives["base-uri"]).toBe("'none'");
    expect(directives["form-action"]).toBe("'none'");
    // Only directives the browser understands: an unknown one would look like protection and be ignored.
    expect(Object.keys(directives)).toEqual(["default-src", "script-src", "script-src-attr", "style-src", "img-src", "font-src", "connect-src", "frame-src", "object-src", "base-uri", "form-action"]);
    // Nothing anywhere allows a remote host, eval or every inline script.
    expect(FRAME_POLICY).not.toMatch(/https?:|\*|unsafe-eval|script-src[^;]*unsafe-inline/);
  });

  it("gives the frame scripts but never the app's origin", () => {
    expect(FRAME_SANDBOX).toBe("allow-scripts");
  });

  it("is matched by the app's own policy, which a srcdoc frame inherits", () => {
    const app = buildPolicy({ scriptHashes: ["'sha256-theme'", FRAME_SCRIPT_HASH], connect: [] });
    expect(app).toContain(FRAME_SCRIPT_HASH);
    // The app's policy is what stops the frame from being navigated anywhere.
    expect(app).toContain("frame-src 'none'");
  });

  it("does not let the frame's script be talked into using the page's own names", () => {
    // Everything it calls is taken from the built-ins before the page exists.
    expect(FRAME_SCRIPT).toContain("Element.prototype.closest");
    expect(FRAME_SCRIPT).toContain("Element.prototype.getAttribute");
    expect(FRAME_SCRIPT).not.toMatch(/document\.body|innerHTML|eval|location/);
  });
});

describe("the frame document", () => {
  it("puts the policy before anything it governs, and the script before the page", () => {
    const doc = frameDocument("<p>hi</p>", "dark");
    const order = ["Content-Security-Policy", "<style>", "<script>", "<body><p>hi</p>"].map((needle) => doc.indexOf(needle));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(doc).toContain("color-scheme:dark");
    expect(doc).toContain("--chart-1:#7c9bff");
    expect(frameDocument("", "light")).toContain("--chart-1:#2f5bea");
  });

  it("shows nothing where the sanitiser does not work, rather than showing the page unsanitised", () => {
    // The test DOM is such a place: the sanitiser loads there but hands markup back untouched, and its self-test notices.
    expect(sanitizeFrameHtml("<p>hi</p>")).toBeNull();
    expect(buildFrame("<p>hi</p><script>alert(1)</script>", "light")).toBeNull();
  });
});

describe("links a person may open", () => {
  it("are absolute http or https addresses without credentials", () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "//evil.example/x", "/relative", "ftp://x/y", "https://user:pw@example.com/", "https://:@example.com/", "https://@example.com/", " ", `https://e.example/${"a".repeat(3000)}`]) {
      expect(openableLink(bad), bad).toBeNull();
    }
    expect(openableLink(" https://Example.com/a b ")).toBe("https://example.com/a%20b");
  });
});

describe("messages from a frame", () => {
  it("are read as a height or a link, and nothing else", () => {
    expect(readFrameMessage({ botyardFrame: "size", height: 312.2 })).toEqual({ kind: "size", height: 313 });
    expect(readFrameMessage({ botyardFrame: "size", height: 9e9 })).toEqual({ kind: "size", height: FRAME_MAX_HEIGHT });
    expect(readFrameMessage({ botyardFrame: "size", height: -5 })).toEqual({ kind: "size", height: FRAME_MIN_HEIGHT });
    expect(readFrameMessage({ botyardFrame: "link", href: "https://example.com/" })).toEqual({ kind: "link", href: "https://example.com/" });
    // A link is a plain web address or it is nothing, whatever the frame says.
    for (const href of ["javascript:alert(1)", "data:text/html,<script>x</script>", "//evil.example/x", "/api/auth/logout", "https://user:pw@evil.example/", "https://e.example/\n\0", `https://e.example/${"a".repeat(3000)}`]) {
      const read = readFrameMessage({ botyardFrame: "link", href });
      expect(read === null || (read.kind === "link" && /^https:\/\/e\.example\/(%00)?$/.test(read.href)), href).toBe(true);
    }
    for (const junk of [null, "size", 7, {}, { botyardFrame: "size", height: "9" }, { botyardFrame: "size", height: NaN }, { botyardFrame: "link", href: 5 },
      { botyardFrame: "link", href: "x".repeat(3000) }, { botyardFrame: "navigate", href: "x" }, { pwned: 1 }]) {
      expect(readFrameMessage(junk)).toBeNull();
    }
  });
});
