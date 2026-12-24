import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { setApiBaseUrl, setSessionToken } from "../../lib/connection.ts";
import { endSession } from "../../lib/session.ts";
import { resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { clearComputerImages } from "./ComputerImage.tsx";
import { LIMITS } from "./imageCache.ts";
import { ToolCall } from "./ToolCall.tsx";
import { toToolView } from "./tools.ts";

/** Every observed element is on screen at once. */
class VisibleObserver {
  readonly cb: IntersectionObserverCallback;
  constructor(cb: IntersectionObserverCallback) { this.cb = cb; }
  observe(el: Element) {
    queueMicrotask(() => this.cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], this as never));
  }
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}

let blobs = 0;
beforeEach(() => {
  blobs = 0;
  vi.stubGlobal("IntersectionObserver", VisibleObserver);
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:image-${++blobs}`);
});
afterEach(() => {
  clearComputerImages();
  resetFetch();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const imageId = "img_01k00000000000000000000000";
const viewOf = (id: string, alt = "Daily run times") => toToolView({
  type: "dynamic-tool", toolCallId: "call", toolName: "computer_show_image", state: "output-available",
  input: { path: "plot.png" }, output: { imageId: id, alt, url: "https://untrusted.invalid/plot.png" },
})!;
const view = viewOf(imageId);
const ctx = { conversationId: "c_current", bots: new Map() };
const png = () => new Response(new Blob([new Uint8Array(10)]), { headers: { "content-type": "image/png" } });

it.each(["cookie", "bearer"])("uses the current chat and %s credentials", async mode => {
  if (mode === "bearer") {
    setApiBaseUrl("https://botyard.example");
    setSessionToken("device-session");
  }
  const fetch = vi.fn<typeof globalThis.fetch>(async () => png());
  setFetch(fetch);
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect((await screen.findByRole("img", { name: "Daily run times" })).getAttribute("src")).toBe("blob:image-1");
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe((mode === "bearer" ? "https://botyard.example" : "") + `/api/conversations/c_current/images/${imageId}`);
  expect(init!.credentials).toBe(mode === "bearer" ? "omit" : "include");
  expect(new Headers(init!.headers).get("authorization")).toBe(mode === "bearer" ? "Bearer device-session" : null);
});

it("waits until the image comes near the screen", async () => {
  let observer: { cb: IntersectionObserverCallback; el: Element } | undefined;
  vi.stubGlobal("IntersectionObserver", class {
    readonly cb: IntersectionObserverCallback;
    constructor(cb: IntersectionObserverCallback) { this.cb = cb; }
    observe(el: Element) { observer = { cb: this.cb, el }; }
    disconnect() {}
  });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => png());
  setFetch(fetch);
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByText("Loading image…")).toBeTruthy();
  await act(async () => {});
  expect(fetch).not.toHaveBeenCalled();
  act(() => observer!.cb([{ isIntersecting: true, target: observer!.el } as IntersectionObserverEntry], {} as never));
  expect(await screen.findByRole("img", { name: "Daily run times" })).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("loads at once where IntersectionObserver does not exist", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => png());
  setFetch(fetch);
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect((await screen.findByRole("img", { name: "Daily run times" })).getAttribute("src")).toBe("blob:image-1");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([404, 403, 410])("says a %i image is gone, offers no retry and does not ask again", async status => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status }));
  setFetch(fetch);
  const first = renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByText("This image is no longer available.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  first.unmount();
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByText("This image is no longer available.")).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("treats a non-PNG answer as gone", async () => {
  setFetch(async () => new Response("<html>", { headers: { "content-type": "text/html" } }));
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByText("This image is no longer available.")).toBeTruthy();
});

it.each([
  ["a 503", () => new Response(null, { status: 503 })],
  ["a 429", () => new Response(null, { status: 429 })],
  ["a network failure", () => { throw new TypeError("Failed to fetch"); }],
])("offers to try again after %s, keeps focus, and shows the image once it loads", async (_, fail) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => fail());
  setFetch(fetch);
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByText("This image could not be loaded right now.")).toBeTruthy();
  const retry = screen.getByRole("button", { name: "Try again to load Daily run times" });
  fetch.mockImplementation(async () => png());
  await userEvent.click(retry);
  const enlarge = await screen.findByRole("button", { name: "Enlarge Daily run times" });
  expect(document.activeElement).toBe(enlarge);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps focus on the retry button when trying again fails again", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }));
  setFetch(fetch);
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  await userEvent.click(await screen.findByRole("button", { name: /try again/i }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await screen.findByText("This image could not be loaded right now.");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /try again/i }));
});

it("moves focus to the message when a retry finds the image gone", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }));
  setFetch(fetch);
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  const retry = await screen.findByRole("button", { name: /try again/i });
  fetch.mockImplementation(async () => new Response(null, { status: 404 }));
  await userEvent.click(retry);
  const message = await screen.findByText("This image is no longer available.");
  expect(document.activeElement?.contains(message)).toBe(true);
});

it("does not take focus back if the person moved on during a retry", async () => {
  let answer!: (r: Response) => void;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }));
  setFetch(fetch);
  renderWithProviders(<><ToolCall view={view} ctx={ctx} /><input aria-label="Elsewhere" /></>);
  const retry = await screen.findByRole("button", { name: /try again/i });
  fetch.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  await userEvent.click(retry);
  const elsewhere = screen.getByRole("textbox", { name: "Elsewhere" });
  elsewhere.focus();
  await act(async () => answer(png()));
  await screen.findByRole("img", { name: "Daily run times" });
  expect(document.activeElement).toBe(elsewhere);
});

it("accepts a PNG content type with parameters or other casing", async () => {
  setFetch(async () => new Response(new Blob([new Uint8Array(4)]), { headers: { "content-type": "Image/PNG; charset=binary" } }));
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByRole("img", { name: "Daily run times" })).toBeTruthy();
});

it("does not lose a fresh image to another download finishing at the same moment", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const big = () => new Response(new Blob([new Uint8Array(LIMITS.bytes * 0.6)]), { headers: { "content-type": "image/png" } });
  setFetch(async () => big());
  const other = viewOf("img_01k00000000000000000000001", "Second plot");
  renderWithProviders(<><ToolCall view={view} ctx={ctx} /><ToolCall view={other} ctx={ctx} /></>);
  expect(await screen.findByRole("img", { name: "Daily run times" })).toBeTruthy();
  expect(await screen.findByRole("img", { name: "Second plot" })).toBeTruthy();
  expect(revoke).not.toHaveBeenCalled();
});

it("does not cache a transient failure", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }));
  setFetch(fetch);
  const first = renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  await screen.findByText("This image could not be loaded right now.");
  first.unmount();
  fetch.mockImplementation(async () => png());
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByRole("img", { name: "Daily run times" })).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("shares one download between two copies of the same image", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => png());
  setFetch(fetch);
  renderWithProviders(<><ToolCall view={view} ctx={ctx} /><ToolCall view={view} ctx={ctx} /></>);
  await waitFor(() => expect(screen.getAllByRole("img", { name: "Daily run times" })).toHaveLength(2));
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("never shows one person's cached image to another, or after the session ends", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const fetch = vi.fn<typeof globalThis.fetch>(async () => png());
  setFetch(fetch);
  const admin = renderWithProviders(<ToolCall view={view} ctx={ctx} />, undefined, { viewer: testAdmin });
  await screen.findByRole("img");
  admin.unmount();
  const member = renderWithProviders(<ToolCall view={view} ctx={ctx} />, undefined, { viewer: testMember });
  await screen.findByRole("img");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(revoke).toHaveBeenCalledWith("blob:image-1");
  member.unmount();
  act(() => { endSession("signed-out"); });
  expect(revoke).toHaveBeenCalledWith("blob:image-2");
  renderWithProviders(<ToolCall view={view} ctx={ctx} />, undefined, { viewer: testMember });
  await screen.findByRole("img");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("stays within its entry limit and never revokes an image still on screen", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  setFetch(async () => png());
  const shown = renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  await screen.findByRole("img");
  const ids = Array.from({ length: LIMITS.entries + 5 }, (_, i) => `img_01k0000000000000000000${String(i).padStart(4, "0")}`);
  for (const id of ids) {
    const r = renderWithProviders(<ToolCall view={viewOf(id, id)} ctx={ctx} />);
    await screen.findByRole("img", { name: id });
    r.unmount();
  }
  expect(revoke).not.toHaveBeenCalledWith("blob:image-1");
  expect(revoke.mock.calls.length).toBeGreaterThanOrEqual(5);
  shown.unmount();
});

describe("focus after a slow retry", () => {
  let answer!: (r: Response) => void;
  async function retryPending(how: "pointer" | "keyboard") {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }));
    setFetch(fetch);
    renderWithProviders(<><ToolCall view={view} ctx={ctx} /><input aria-label="Elsewhere" /></>);
    const retry = await screen.findByRole("button", { name: /try again/i });
    fetch.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    if (how === "pointer") await userEvent.click(retry);
    else {
      retry.focus();
      await userEvent.keyboard("{Enter}");
    }
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Loading image…")).toBeTruthy();
    expect(document.activeElement).toBe(retry);
  }
  async function finish() {
    await act(async () => answer(png()));
    return screen.findByRole("button", { name: "Enlarge Daily run times" });
  }

  it.each(["pointer", "keyboard"] as const)("lands on the image without scrolling to it (%s)", async how => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await retryPending(how);
    focus.mockClear();
    const enlarge = await finish();
    expect(document.activeElement).toBe(enlarge);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it.each([
    ["the wheel", () => fireEvent.wheel(document.body, { deltaY: 1325 })],
    ["a touch", () => fireEvent.touchStart(document.body)],
    ["a click elsewhere", () => fireEvent.pointerDown(document.body)],
    ["a scrolling key", () => fireEvent.keyDown(document.activeElement!, { key: "PageDown" })],
    ["moving focus", () => screen.getByRole("textbox", { name: "Elsewhere" }).focus()],
    ["scrolling the chat (scrollbar drag, screen reader)", () => fireEvent.scroll(document.body)],
  ])("leaves focus alone after %s while it loads", async (_, act_) => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await retryPending("keyboard");
    act(() => { act_(); });
    focus.mockClear();
    const enlarge = await finish();
    expect(document.activeElement).not.toBe(enlarge);
    expect(focus.mock.contexts).not.toContain(enlarge);
  });

  it("notices moving on that happens before the retry has even rendered", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }));
    setFetch(fetch);
    renderWithProviders(<ToolCall view={view} ctx={ctx} />);
    const retry = await screen.findByRole("button", { name: /try again/i });
    fetch.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    retry.focus();
    act(() => {
      retry.click();
      fireEvent.wheel(document.body, { deltaY: 1325 });
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const enlarge = await finish();
    expect(document.activeElement).not.toBe(enlarge);
  });

  it("leaves focus alone when the image is out of view by the time it loads", async () => {
    await retryPending("keyboard");
    const frame = screen.getByText("Loading image…").closest("[tabindex='-1']") as HTMLElement;
    frame.getBoundingClientRect = () => ({ top: 5000, bottom: 5200, width: 300, height: 200 }) as DOMRect;
    const enlarge = await finish();
    expect(document.activeElement).not.toBe(enlarge);
  });

  it("still lands on the image when the key that retried is pressed again", async () => {
    await retryPending("keyboard");
    await userEvent.keyboard("{Enter}");
    const enlarge = await finish();
    expect(document.activeElement).toBe(enlarge);
  });
});

it("keeps the image's size in every state so loading does not move the chat", async () => {
  const sized = toToolView({
    type: "dynamic-tool", toolCallId: "call", toolName: "computer_show_image", state: "output-available",
    input: { path: "plot.png" }, output: { imageId, alt: "Wide plot", width: 1280, height: 640 },
  })!;
  setFetch(async () => new Response(null, { status: 503 }));
  renderWithProviders(<ToolCall view={sized} ctx={ctx} />);
  const box = (await screen.findByText("This image could not be loaded right now.")).parentElement!;
  expect(box.style.width).toBe("640px");
  expect(box.style.aspectRatio).toBe("1280 / 640");
  expect(box.style.maxHeight).toBe("320px");
});

it("keeps the message readable for a narrow picture while matching its height", async () => {
  const tall = toToolView({
    type: "dynamic-tool", toolCallId: "call", toolName: "computer_show_image", state: "output-available",
    input: { path: "plot.png" }, output: { imageId, alt: "Tall plot", width: 200, height: 800 },
  })!;
  setFetch(async () => new Response(null, { status: 503 }));
  renderWithProviders(<ToolCall view={tall} ctx={ctx} />);
  const box = (await screen.findByText("This image could not be loaded right now.")).parentElement!;
  expect(box.style.width).toBe("80px");
  expect(box.style.minWidth).toBe("min(100%, 12rem)");
  expect(box.style.maxHeight).toBe("320px");
});

it("enlarges images in MediaViewer with single-layer scaling and a Download button", async () => {
  setFetch(async () => png());
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  await screen.findByRole("img", { name: "Daily run times" });
  await userEvent.click(screen.getByRole("button", { name: "Enlarge Daily run times" }));
  const dialog = screen.getByRole("dialog", { name: "Daily run times" });
  await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  const enlargedImg = dialog.querySelector("img")!;
  expect(enlargedImg.parentElement!.style.width).toBe("150%");
  expect(enlargedImg.parentElement!.style.height).toBe("150%");
  expect(enlargedImg.parentElement!.style.zoom).toBe("");
  expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
});

it("shows the loaded picture lazily decoded, at the size it will take, never taller than 320px", async () => {
  const sized = toToolView({
    type: "dynamic-tool", toolCallId: "call", toolName: "computer_show_image", state: "output-available",
    input: { path: "plot.png" }, output: { imageId, alt: "Wide plot", width: 1280, height: 640 },
  })!;
  setFetch(async () => png());
  renderWithProviders(<ToolCall view={sized} ctx={ctx} />);
  const img = await screen.findByRole("img", { name: "Wide plot" });
  expect(img.getAttribute("loading")).toBe("lazy");
  expect(img.getAttribute("decoding")).toBe("async");
  expect(img.getAttribute("width")).toBe("640");
  expect(img.getAttribute("height")).toBe("320");
});
