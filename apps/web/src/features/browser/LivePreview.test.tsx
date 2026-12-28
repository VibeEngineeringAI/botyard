import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ScreenSession } from "@botyard/core";
import { ApiError } from "../../lib/api.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { browserApi, type BrowserControlResponse } from "./api.ts";
import { LivePreview } from "./LivePreview.tsx";
import { screenQueryKey } from "./useScreenSession.ts";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const baseSession: ScreenSession = {
  computerId: "cmp_1", conversationId: "c_1", profile: "conversation", mode: "bot-active", epoch: 1,
  url: "https://shop.example/cart", origin: "https://shop.example", title: "Cart", targetId: "t_1",
  width: 1280, height: 800, updatedAt: 1,
};
const mine: ScreenSession = {
  ...baseSession, mode: "human-control", epoch: 2,
  controller: { userId: testAdmin.id, name: testAdmin.name, since: 1, private: true },
};

function encodeFrame(header: Record<string, unknown>, jpeg = JPEG): Uint8Array<ArrayBuffer> {
  const h = new TextEncoder().encode(JSON.stringify({ seq: 1, w: 1280, h: 800, ts: 1, mode: "bot-active", ...header }));
  const out = new Uint8Array(8 + h.byteLength + jpeg.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, h.byteLength, false);
  out.set(h, 4);
  view.setUint32(4 + h.byteLength, jpeg.byteLength, false);
  out.set(jpeg, 8 + h.byteLength);
  return out;
}

interface FakeStream { signal: AbortSignal; send: (header: Record<string, unknown>, jpeg?: Uint8Array<ArrayBuffer>) => void; end: () => void }
let streams: FakeStream[];
let session: ScreenSession | null;
let reduced: boolean;
let bitmap: ReturnType<typeof vi.fn>;
let control: MockInstance<typeof browserApi.control>;
const openStreams = () => streams.filter((s) => !s.signal.aborted);

beforeEach(() => {
  vi.useFakeTimers();
  streams = [];
  session = baseSession;
  reduced = false;
  bitmap = vi.fn(async () => ({ width: 240, height: 150, close() {} }));
  vi.stubGlobal("createImageBitmap", bitmap);
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: media.includes("reduced-motion") && reduced, media, addEventListener() {}, removeEventListener() {},
  }));
  vi.spyOn(browserApi, "getSession").mockImplementation(async () => session);
  control = vi.spyOn(browserApi, "control").mockImplementation(async () => (session = mine));
  vi.spyOn(browserApi, "openStream").mockImplementation(async (_id, signal) => {
    let sink!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => { sink = c; } });
    streams.push({ signal, send: (h, jpeg) => sink.enqueue(encodeFrame(h, jpeg)), end: () => sink.close() });
    return new Response(body as unknown as BodyInit, { status: 200 });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

async function mount(props: { strict?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpen = vi.fn();
  const tree = (botId: string) => {
    const ui = (
      <QueryClientProvider client={client}>
        <ViewerProvider user={testAdmin}>
          <LivePreview conversationId="c_1" botId={botId} onOpen={onOpen} />
        </ViewerProvider>
      </QueryClientProvider>
    );
    return props.strict ? <StrictMode>{ui}</StrictMode> : ui;
  };
  const view = render(tree("b_1"));
  await settle(1);
  return { client, onOpen, ...view, switchBot: (id: string) => view.rerender(tree(id)) };
}
const send = async (i: number, header: Record<string, unknown>, jpeg?: Uint8Array<ArrayBuffer>) => {
  streams[i]!.send(header, jpeg);
  await settle(1);
};
const takeButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Take over" });
const page = { origin: "https://shop.example", url: "https://shop.example/cart", title: "Cart", targetId: "t_1" };

describe("LivePreview", () => {
  it("opens a larger view without acquiring control when the thumbnail is clicked", async () => {
    const { onOpen } = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Watch browser without taking control" }));
    expect(onOpen).toHaveBeenCalledOnce();
    expect(control).not.toHaveBeenCalled();
  });

  it("pauses the preview when the keyboard leaves too little room", async () => {
    await mount();
    vi.stubGlobal("innerHeight", 320);
    fireEvent(window, new Event("resize"));
    await settle();
    expect(screen.queryByRole("region", { name: "Live browser preview" })).toBeNull();
    expect(openStreams()).toHaveLength(0);
  });

  it("streams a live thumbnail without touching control on mount or unmount", async () => {
    const { unmount } = await mount({ strict: true });
    expect(openStreams()).toHaveLength(1);
    expect(screen.queryByText("Live")).toBeNull();
    await send(streams.length - 1, page);
    expect(screen.getByText("Live")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Live picture of shop.example" })).toBeTruthy();
    unmount();
    await settle(60_000);
    expect(openStreams()).toHaveLength(0);
    expect(control).not.toHaveBeenCalled();
  });

  it("shows nothing and opens no stream without an active browser session", async () => {
    session = null;
    const { container } = await mount();
    expect(container.innerHTML).toBe("");
    expect(streams).toHaveLength(0);
  });

  it("closes its stream, waits for the grant bound to the page shown, then opens the full view", async () => {
    let grant!: (s: BrowserControlResponse) => void;
    control.mockImplementation(() => new Promise((resolve) => { grant = resolve; }));
    const { client, onOpen, unmount } = await mount();
    await send(0, { ...page, origin: "https://pay.example", url: "https://pay.example/", targetId: "t_2" });
    fireEvent.click(takeButton());
    expect(openStreams()).toHaveLength(0);
    await settle(5_000);
    expect(onOpen).not.toHaveBeenCalled();
    expect(control).toHaveBeenCalledExactlyOnceWith("c_1", {
      action: "take", private: true, expectedOrigin: "https://pay.example", expectedTargetId: "t_2", botId: "b_1",
    });

    onOpen.mockImplementation(() => {
      expect(client.getQueryData(screenQueryKey("c_1", "b_1"))).toEqual(mine);
    });
    session = mine;
    grant(mine);
    await settle(1);
    expect(onOpen).toHaveBeenCalledOnce();
    unmount();
    await settle(60_000);
    expect(streams).toHaveLength(1);
    expect(control).toHaveBeenCalledOnce();
  });

  it("ignores a session read that started before control was granted", async () => {
    const { client } = await mount();
    let late!: (s: ScreenSession) => void;
    vi.mocked(browserApi.getSession).mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    void client.invalidateQueries({ queryKey: screenQueryKey("c_1", "b_1") });
    fireEvent.click(takeButton());
    await settle(1);
    late(baseSession);
    await settle(1);
    expect(client.getQueryData(screenQueryKey("c_1", "b_1"))).toEqual(mine);
    expect(streams).toHaveLength(1);
  });

  it("still opens the browser when the strip is removed while control is being granted", async () => {
    let grant!: (s: BrowserControlResponse) => void;
    control.mockImplementation(() => new Promise((resolve) => { grant = resolve; }));
    const { onOpen, unmount } = await mount();
    fireEvent.click(takeButton());
    unmount();
    grant(mine);
    await settle(1);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(control).toHaveBeenCalledOnce();
  });

  it("says why control was refused, does not open, and goes back to watching", async () => {
    control.mockRejectedValue(new ApiError(409, "consent_invalidated", "The page navigated. Review the new page and try again."));
    const { onOpen } = await mount();
    fireEvent.click(takeButton());
    await settle(1);
    expect(screen.getByRole("alert").textContent).toContain("The page navigated.");
    expect(onOpen).not.toHaveBeenCalled();
    expect(takeButton().disabled).toBe(false);
    expect(openStreams()).toHaveLength(1);
  });

  it("drops the picture and the address, and offers no takeover, while someone else has control", async () => {
    const { client } = await mount();
    await send(0, page);
    session = { ...mine, controller: { userId: "u_other", name: "Sam", since: 1, private: true } };
    act(() => client.setQueryData(screenQueryKey("c_1", "b_1"), session));
    await settle(1);
    expect(screen.getByText("Sam is using the browser privately.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByText("shop.example")).toBeNull();
    expect(openStreams()).toHaveLength(0);
  });

  it("leaves the strip to the thread's own bar when the viewer already has control", async () => {
    session = mine;
    const { container } = await mount();
    expect(container.innerHTML).toBe("");
    expect(streams).toHaveLength(0);
  });

  it("closes the stream while the page is hidden and opens one again when it is back", async () => {
    await mount();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(openStreams()).toHaveLength(0);
    visibility.mockReturnValue("visible");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await settle(1);
    expect(openStreams()).toHaveLength(1);
  });

  it("replaces the stream and drops the picture when the bot changes", async () => {
    const { switchBot } = await mount();
    await send(0, page);
    switchBot("b_2");
    await settle(1);
    expect(openStreams()).toHaveLength(1);
    expect(browserApi.openStream).toHaveBeenLastCalledWith("c_1", expect.anything(), "b_2");
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("stays minimized through keyboard resizes and restores a fresh stream", async () => {
    await mount();
    await send(0, page);
    fireEvent.click(screen.getByRole("button", { name: "Minimize browser preview" }));
    expect(openStreams()).toHaveLength(0);
    expect(screen.queryByRole("img")).toBeNull();
    for (const height of [320, 700]) {
      vi.stubGlobal("innerHeight", height);
      fireEvent(window, new Event("resize"));
    }
    await settle(60_000);
    expect(streams).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Restore browser preview" }));
    await settle(1);
    expect(openStreams()).toHaveLength(1);
    expect(screen.queryByText("Live")).toBeNull();
    await send(1, page);
    expect(screen.getByText("Live")).toBeTruthy();
    expect(control).not.toHaveBeenCalled();
  });

  it("discards a late decode even after the next stream starts drawing", async () => {
    await mount();
    let resolve!: (bitmap: unknown) => void;
    bitmap.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await send(0, page);
    streams[0]!.end();
    await settle(1_001);
    await send(1, { ...page, origin: "https://bank.example" });
    const close = vi.fn();
    resolve({ width: 240, height: 150, close });
    await settle(1);
    expect(close).toHaveBeenCalledOnce();
    expect(screen.getByText("bank.example")).toBeTruthy();
    expect(screen.queryByText("shop.example")).toBeNull();
  });

  it("keeps takeover bound to the last drawn page when a decode fails", async () => {
    await mount();
    await send(0, page);
    bitmap.mockRejectedValueOnce(new Error("Invalid JPEG"));
    await send(0, { ...page, origin: "https://bank.example", targetId: "t_2" });
    await send(0, { heartbeat: true }, new Uint8Array());
    expect(screen.getByText("shop.example")).toBeTruthy();
    fireEvent.click(takeButton());
    expect(control).toHaveBeenCalledWith("c_1", expect.objectContaining({
      expectedOrigin: page.origin, expectedTargetId: page.targetId,
    }));
    await settle(1);
  });

  it("retries when only undecodable frames and heartbeats arrive", async () => {
    await mount();
    bitmap.mockRejectedValue(new Error("Invalid JPEG"));
    await send(0, page);
    await settle(20_000);
    await send(0, { heartbeat: true }, new Uint8Array());
    await settle(17_000);
    expect(streams).toHaveLength(2);
    expect(openStreams()).toHaveLength(1);
  });

  it("reconnects after the stream drops, and after silence", async () => {
    await mount();
    await send(0, page);
    streams[0]!.end();
    await settle(1);
    expect(screen.getByText("Connection lost. Reconnecting…")).toBeTruthy();
    expect(screen.queryByText("Live")).toBeNull();
    await settle(1_000);
    expect(openStreams()).toHaveLength(1);
    await settle(38_000);
    expect(streams.length).toBeGreaterThan(2);
    expect(openStreams().length).toBeLessThanOrEqual(1);
  });

  it("shows the server's reason when the stream is refused and asks again later", async () => {
    vi.mocked(browserApi.openStream).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: "not_running", message: "The computer is off." } }), { status: 409 }),
    );
    await mount();
    expect(screen.getByText("The computer is off.")).toBeTruthy();
    await settle(29_000);
    expect(streams).toHaveLength(0);
    await settle(2_000);
    expect(streams).toHaveLength(1);
  });

  it.each([[false, 250], [true, 5_000]])("with reduced motion %s draws at most once per %i ms, newest picture last", async (reduce, gap) => {
    reduced = reduce;
    await mount();
    await send(0, page);
    expect(bitmap).toHaveBeenCalledTimes(1);
    await send(0, { ...page, title: "Step 2" });
    await send(0, { ...page, title: "Step 3" });
    await settle(gap - 50);
    expect(bitmap).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Cart")).toBeTruthy();
    await settle(100);
    expect(bitmap).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Step 3")).toBeTruthy();
  });

  it("draws a page on another origin at once, and never names it before its picture is up", async () => {
    reduced = true;
    await mount();
    await send(0, page);
    let decoded!: (b: unknown) => void;
    bitmap.mockImplementationOnce(() => new Promise((resolve) => { decoded = resolve; }));
    await send(0, { origin: "https://bank.example", url: "https://bank.example/", title: "Bank", targetId: "t_1" });
    expect(bitmap).toHaveBeenCalledTimes(2);
    expect(screen.getByText("shop.example")).toBeTruthy();
    decoded({ width: 240, height: 150, close() {} });
    await settle(1);
    expect(screen.getByText("bank.example")).toBeTruthy();
  });
});
