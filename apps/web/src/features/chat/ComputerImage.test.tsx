import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { setApiBaseUrl, setSessionToken } from "../../lib/connection.ts";
import { resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { ToolCall } from "./ToolCall.tsx";
import { toToolView } from "./tools.ts";

/**
 * An IntersectionObserver the test controls: nothing intersects until
 * `scrollIntoView()` says so. (happy-dom's own never calls back.)
 */
class FakeIntersectionObserver {
  static live = new Set<FakeIntersectionObserver>();
  readonly callback: IntersectionObserverCallback;
  readonly options: IntersectionObserverInit | undefined;
  readonly targets = new Set<Element>();
  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback;
    this.options = options;
  }
  observe(target: Element) {
    this.targets.add(target);
    FakeIntersectionObserver.live.add(this);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    FakeIntersectionObserver.live.delete(this);
  }
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

/** Waits for the image to start observing, then reports it on screen. */
async function scrollIntoView() {
  await vi.waitFor(() => expect(FakeIntersectionObserver.live.size).toBeGreaterThan(0));
  act(() => {
    for (const observer of [...FakeIntersectionObserver.live]) {
      const entries = [...observer.targets].map((target) => ({ isIntersecting: true, target }) as IntersectionObserverEntry);
      observer.callback(entries, observer as unknown as IntersectionObserver);
    }
  });
}

/** Renders the tool call and brings it on screen. */
async function renderVisible(ui: Parameters<typeof renderWithProviders>[0]) {
  const result = renderWithProviders(ui);
  await scrollIntoView();
  return result;
}

beforeEach(() => {
  FakeIntersectionObserver.live.clear();
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
});

afterEach(() => {
  resetFetch();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const imageId = "img_01k00000000000000000000000";
const view = toToolView({
  type: "dynamic-tool", toolCallId: "call", toolName: "computer_show_image", state: "output-available",
  input: { path: "plot.png" }, output: { imageId, alt: "Daily run times", url: "https://untrusted.invalid/plot.png" },
})!;
const ctx = { conversationId: "c_current", bots: new Map() };

it.each(["cookie", "bearer"])("uses the current chat and %s credentials and revokes the display URL", async mode => {
  if (mode === "bearer") {
    setApiBaseUrl("https://botyard.example");
    setSessionToken("device-session");
  }
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("image bytes", { headers: { "content-type": "image/png" } }));
  setFetch(fetch);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:image-preview");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const component = await renderVisible(<ToolCall view={view} ctx={ctx} />);
  expect((await screen.findByRole("img", { name: "Daily run times" })).getAttribute("src")).toBe("blob:image-preview");
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe((mode === "bearer" ? "https://botyard.example" : "") + `/api/conversations/c_current/images/${imageId}`);
  expect(init!.credentials).toBe(mode === "bearer" ? "omit" : "include");
  expect(new Headers(init!.headers).get("authorization")).toBe(mode === "bearer" ? "Bearer device-session" : null);
  component.unmount();
  expect(revoke).toHaveBeenCalledWith("blob:image-preview");
});

it("shows an unavailable image when access was revoked and lets the user retry", async () => {
  let attempt = 0;
  setFetch(async () => {
    attempt++;
    if (attempt === 1) return new Response(null, { status: 404 });
    return new Response("image bytes", { headers: { "content-type": "image/jpeg" } });
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:retried");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  await renderVisible(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByText("This image could not be loaded.")).toBeTruthy();
  expect(screen.queryByRole("img")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect((await screen.findByRole("img", { name: "Daily run times" })).getAttribute("src")).toBe("blob:retried");
});

it("accepts any image/* content-type with parameters and rejects non-images", async () => {
  setFetch(async () => new Response("webp bytes", { headers: { "content-type": "image/webp; charset=binary" } }));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:webp-preview");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const ok = await renderVisible(<ToolCall view={view} ctx={ctx} />);
  expect((await screen.findByRole("img", { name: "Daily run times" })).getAttribute("src")).toBe("blob:webp-preview");
  ok.unmount();

  setFetch(async () => new Response("<html/>", { headers: { "content-type": "text/html; charset=utf-8" } }));
  await renderVisible(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByText("This image could not be loaded.")).toBeTruthy();
  expect(screen.queryByRole("img")).toBeNull();
});

it("caches fetched image blobs across remounts on the same query client", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("image bytes", { headers: { "content-type": "image/png" } }));
  setFetch(fetch);
  let seq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:cached-${++seq}`);
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first = render(<QueryClientProvider client={client}><ToolCall view={view} ctx={ctx} /></QueryClientProvider>);
  await scrollIntoView();
  expect((await screen.findByRole("img", { name: "Daily run times" })).getAttribute("src")).toBe("blob:cached-1");
  first.unmount();
  expect(revoke).toHaveBeenCalledWith("blob:cached-1");

  const second = render(<QueryClientProvider client={client}><ToolCall view={view} ctx={ctx} /></QueryClientProvider>);
  await scrollIntoView();
  expect((await screen.findByRole("img", { name: "Daily run times" })).getAttribute("src")).toBe("blob:cached-2");
  expect(fetch).toHaveBeenCalledTimes(1);
  second.unmount();
  expect(revoke).toHaveBeenCalledWith("blob:cached-2");
});

it("waits to fetch an image until it scrolls near the screen", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("image bytes", { headers: { "content-type": "image/png" } }));
  setFetch(fetch);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:lazy");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect(await screen.findByText("Loading image…")).toBeTruthy();
  const [observer] = FakeIntersectionObserver.live;
  expect(observer!.options).toEqual({ rootMargin: "200px" });
  expect(observer!.targets.size).toBe(1);
  // Still off screen a while later: nothing is fetched.
  await new Promise((r) => setTimeout(r, 20));
  expect(fetch).not.toHaveBeenCalled();
  expect(screen.queryByRole("img")).toBeNull();

  await scrollIntoView();
  expect((await screen.findByRole("img", { name: "Daily run times" })).getAttribute("src")).toBe("blob:lazy");
  expect(fetch).toHaveBeenCalledTimes(1);
  // Seen once is enough: the observer is gone.
  expect(FakeIntersectionObserver.live.size).toBe(0);
});

it("loads at once where IntersectionObserver does not exist", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("image bytes", { headers: { "content-type": "image/png" } }));
  setFetch(fetch);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:eager");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  renderWithProviders(<ToolCall view={view} ctx={ctx} />);
  expect((await screen.findByRole("img", { name: "Daily run times" })).getAttribute("src")).toBe("blob:eager");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("enlarges images in MediaViewer with single-layer scaling and a Download button", async () => {
  setFetch(async () => new Response("image bytes", { headers: { "content-type": "image/png" } }));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:inspect");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  await renderVisible(<ToolCall view={view} ctx={ctx} />);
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
