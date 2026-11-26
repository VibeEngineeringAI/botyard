import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toToolView } from "../tools.ts";
import type { ChatPart } from "../types.ts";
import { FRAME_MAX_HEIGHT } from "./document.ts";
import { HtmlFrame } from "./HtmlFrame.tsx";

// The test DOM cannot sanitise (see document.test.ts), so the real builder returns null here.
// What the builder produces is covered in a real browser by frame.browser.test.ts.
const built = vi.hoisted(() => ({ doc: "<!doctype html><body>SAFE</body>" as string | null }));
vi.mock("./document.ts", async (original) => ({
  ...(await original<typeof import("./document.ts")>()),
  buildFrame: vi.fn(() => built.doc),
}));

const part = (extra: object = {}) =>
  toToolView({ type: "tool-show_html", toolCallId: "h1", state: "output-available", input: { title: "Q3 sales", html: "<h1>Sales</h1>" }, output: { shown: true }, ...extra } as unknown as ChatPart)!;
const frame = () => screen.getByTitle("Q3 sales") as HTMLIFrameElement;
/** A message as the browser would deliver it from `source`. */
const post = (data: unknown, source: unknown) => act(() => void window.dispatchEvent(Object.assign(new MessageEvent("message", { data }), { source })));

beforeEach(() => {
  built.doc = "<!doctype html><body>SAFE</body>";
});
afterEach(() => vi.useRealTimers());
/** Lets a pending height change be applied (they are applied at most every 200 ms). */
const settle = () => act(() => void vi.advanceTimersByTime(250));

describe("HtmlFrame", () => {
  it("shows the page in a frame that may run scripts but is never given the app's origin or any browser feature", () => {
    render(<HtmlFrame view={part()} />);
    const el = frame();
    expect(el.getAttribute("sandbox")).toBe("allow-scripts");
    expect(el.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(el.getAttribute("srcdoc")).toBe("<!doctype html><body>SAFE</body>");
    // Never a URL: there is no address that serves a bot's HTML.
    expect(el.hasAttribute("src")).toBe(false);
    expect(el.getAttribute("allow")).toBe("");
    expect(el.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(screen.getByText("Written by the bot · sandboxed")).toBeTruthy();
  });

  it("opens a sandboxed viewer for a graphic clicked in its own frame", async () => {
    render(<HtmlFrame view={part()} />);
    const originalFrame = frame();
    const originalWindow = originalFrame.contentWindow;
    post({ botyardFrame: "expand" }, window);
    expect(screen.queryByRole("dialog")).toBeNull();
    post({ botyardFrame: "expand" }, frame().contentWindow);
    const dialog = screen.getByRole("dialog", { name: "Q3 sales" });
    expect(dialog.contains(frame())).toBe(true);
    expect(frame() === originalFrame).toBe(true);
    expect(frame().contentWindow === originalWindow).toBe(true);
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(frame() === originalFrame).toBe(true);
    expect(frame().contentWindow === originalWindow).toBe(true);
    expect(frame().srcdoc).toBe(built.doc);
  });

  it("fits the frame to the height its script reports, within limits", () => {
    vi.useFakeTimers();
    render(<HtmlFrame view={part()} />);
    const el = frame();
    post({ botyardFrame: "size", height: 312 }, el.contentWindow);
    expect(el.style.height).toBe("312px");
    post({ botyardFrame: "size", height: 9_000_000 }, el.contentWindow);
    settle();
    expect(el.style.height).toBe(`${FRAME_MAX_HEIGHT}px`);
    post({ botyardFrame: "size", height: -40 }, el.contentWindow);
    settle();
    expect(el.style.height).toBe("40px");
  });

  it("applies a page's resizing a few times a second at most, ending on the last height it reported", () => {
    vi.useFakeTimers();
    render(<HtmlFrame view={part()} />);
    const el = frame();
    const seen = new Set<string>();
    // A page animating its own height: 60 reports in one second.
    for (let i = 0; i < 60; i++) {
      post({ botyardFrame: "size", height: 100 + i }, el.contentWindow);
      act(() => void vi.advanceTimersByTime(16));
      seen.add(el.style.height);
    }
    settle();
    expect(seen.size).toBeLessThanOrEqual(7);
    expect(el.style.height).toBe("159px");
  });

  it("gives the page room to scroll when its script never reports a height", () => {
    vi.useFakeTimers();
    render(<HtmlFrame view={part()} />);
    const el = frame();
    expect(el.style.height).toBe("120px");
    act(() => void vi.advanceTimersByTime(1600));
    expect(el.style.height).toBe("420px");
  });

  it("listens to its own frame only, and only to recognised messages", () => {
    vi.useFakeTimers();
    render(<HtmlFrame view={part()} />);
    const el = frame();
    post({ botyardFrame: "size", height: 200 }, el.contentWindow);
    // Another window (the app itself, another frame, an extension) saying the same thing changes nothing.
    post({ botyardFrame: "size", height: 900 }, window);
    post({ botyardFrame: "size", height: 900 }, null);
    post({ botyardFrame: "navigate", href: "https://evil.example/" }, el.contentWindow);
    post("size:900", el.contentWindow);
    post({ botyardFrame: "size", height: "900" }, el.contentWindow);
    settle();
    expect(el.style.height).toBe("200px");
    expect(screen.queryByText(/links to/)).toBeNull();
  });

  it("shows where a clicked link goes and lets the person open it; it never opens one itself", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    render(<HtmlFrame view={part()} />);
    const el = frame();
    post({ botyardFrame: "link", href: "https://reports.example.com/q3?ref=chat" }, el.contentWindow);
    expect(screen.getByText("reports.example.com")).toBeTruthy();
    expect(screen.getByText("https://reports.example.com/q3?ref=chat")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Open link" });
    expect(link.getAttribute("href")).toBe("https://reports.example.com/q3?ref=chat");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(open).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("reports.example.com")).toBeNull();
    // Anything that is not a plain web address is not offered at all.
    for (const href of ["javascript:alert(1)", "data:text/html,<script>x</script>", "//evil.example/x", "/api/auth/logout", "https://user:pw@evil.example/"]) {
      post({ botyardFrame: "link", href }, el.contentWindow);
      expect(screen.queryByRole("link", { name: "Open link" }), href).toBeNull();
    }
    open.mockRestore();
  });

  it("stops listening to a frame that floods it", async () => {
    render(<HtmlFrame view={part()} />);
    const el = frame();
    for (let i = 0; i < 400; i++) post({ botyardFrame: "size", height: 100 + (i % 2) }, el.contentWindow);
    post({ botyardFrame: "size", height: 777 }, el.contentWindow);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(el.style.height).not.toBe("777px");
  });

  it("shows nothing but the source when the page cannot be made safe here", () => {
    built.doc = null;
    const { container } = render(<HtmlFrame view={part()} />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByText(/can.t be shown safely in this browser/)).toBeTruthy();
    // The source is text, not markup.
    expect(container.querySelector("pre")!.textContent).toBe("<h1>Sales</h1>");
    expect(container.querySelector("pre h1")).toBeNull();
  });

  it("shows the source as text on request", async () => {
    const { container } = render(<HtmlFrame view={part({ input: { title: "Q3 sales", html: '<img src=x onerror="alert(1)">' } })} />);
    expect(container.querySelector("pre")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(container.querySelector("pre")!.textContent).toBe('<img src=x onerror="alert(1)">');
    expect(container.querySelector("pre img")).toBeNull();
  });

  it("waits for the whole page before drawing, and says so when the bot's call failed", () => {
    const { container, rerender } = render(<HtmlFrame view={part({ state: "input-streaming", input: { title: "Q3 sales", html: "<h1>Sa" } })} />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Drawing");
    rerender(<HtmlFrame view={part({ state: "output-error", errorText: "The page is too large." })} />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("note").textContent).toContain("The page is too large.");
  });
});
