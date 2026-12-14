import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Computer, ComputerState, ScreenSession } from "@botyard/core";
import { ApiError } from "../../lib/api.ts";
import { dispatchWorkspaceEvent } from "../../lib/events.ts";
import { handleBack } from "../../lib/native.ts";
import { qk } from "../../lib/queryKeys.ts";
import { FrameStreamParser, InputBatcher } from "./frameParser.ts";
import { extractOriginHost, stripBidi } from "./originDisplay.ts";
import { ScreenView } from "./ScreenView.tsx";
import { browserApi } from "./api.ts";
import { screenQueryKey } from "./useScreenSession.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { Drawer, ToastProvider } from "../../ui/index.ts";
import { TakeoverActionContext, TakeoverCard } from "../chat/TakeoverCard.tsx";
import type { ToolView } from "../chat/tools.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function encodeFrame(header: Record<string, unknown>, jpeg: Uint8Array): Uint8Array {
  const h = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.byteLength + 4 + jpeg.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, h.byteLength, false);
  out.set(h, 4);
  view.setUint32(4 + h.byteLength, jpeg.byteLength, false);
  out.set(jpeg, 8 + h.byteLength);
  return out;
}

/** A frame stream that sends one picture and stays open: input is accepted only while the view is live. */
function mockLiveStream() {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:live-frame");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  return vi.spyOn(browserApi, "openStream").mockImplementation(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encodeFrame({ seq: 1, w: 1280, h: 800, ts: 1, mode: "human-control" }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
    },
  }), { status: 200 }));
}

async function waitForInputReady() {
  await vi.waitFor(() => expect(screen.getByText("You have control. Input is ready.")).toBeTruthy());
}

describe("FrameStreamParser & InputBatcher", () => {
  it("parses split and merged binary frame chunks incrementally", () => {
    const parser = new FrameStreamParser();
    const f1 = encodeFrame({ seq: 1, w: 1280, h: 800, ts: 1000, mode: "idle", url: "https://example.com" }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    const f2 = encodeFrame({ seq: 2, w: 1280, h: 800, ts: 2000, mode: "human-control", heartbeat: true }, new Uint8Array(0));

    const combined = new Uint8Array(f1.byteLength + f2.byteLength);
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);

    // Feed 5 bytes at a time.
    const parsed = [];
    for (let i = 0; i < combined.byteLength; i += 5) {
      parsed.push(...parser.push(combined.subarray(i, Math.min(combined.byteLength, i + 5))));
    }
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.seq).toBe(1);
    expect(parsed[0]?.jpeg).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    expect(parsed[1]?.seq).toBe(2);
    expect(parsed[1]?.heartbeat).toBe(true);
    expect(parsed[1]?.jpeg).toBeUndefined();
  });

  it("coalesces consecutive mouse moves and flushes batched input", () => {
    vi.useFakeTimers();
    try {
      const batches: unknown[][] = [];
      const batcher = new InputBatcher((events) => batches.push(events), { intervalMs: 40 });
      batcher.enqueue({ t: "move", x: 0.1, y: 0.1 });
      batcher.enqueue({ t: "move", x: 0.2, y: 0.2 });
      batcher.enqueue({ t: "move", x: 0.3, y: 0.3 });
      batcher.enqueue({ t: "down", b: 0, x: 0.3, y: 0.3 });
      batcher.enqueue({ t: "move", x: 0.4, y: 0.4 });
      vi.advanceTimersByTime(45);

      expect(batches).toHaveLength(1);
      expect(batches[0]).toEqual([
        { t: "move", x: 0.3, y: 0.3 },
        { t: "down", b: 0, x: 0.3, y: 0.3 },
        { t: "move", x: 0.4, y: 0.4 },
      ]);
      batcher.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers flushes while canFlush() is false and delivers coalesced events once unblocked", () => {
    vi.useFakeTimers();
    try {
      let allowed = false;
      const batches: unknown[][] = [];
      const batcher = new InputBatcher((events) => batches.push(events), {
        intervalMs: 40,
        canFlush: () => allowed,
      });
      batcher.enqueue({ t: "move", x: 0.1, y: 0.1 });
      batcher.enqueue({ t: "move", x: 0.2, y: 0.2 });
      vi.advanceTimersByTime(100);
      expect(batches).toHaveLength(0);

      batcher.enqueue({ t: "down", b: 0, x: 0.2, y: 0.2 });
      batcher.flush();
      expect(batches).toHaveLength(0);

      allowed = true;
      batcher.flush();
      expect(batches).toHaveLength(1);
      expect(batches[0]).toEqual([
        { t: "move", x: 0.2, y: 0.2 },
        { t: "down", b: 0, x: 0.2, y: 0.2 },
      ]);
      batcher.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("TakeoverCard", () => {
  it("shows authoritative browser-reported origin (ignoring bot input URL), warns about passwords, and binds consent on click", () => {
    const onOpen = vi.fn();
    const view: ToolView = {
      kind: "takeover",
      name: "request_human_takeover",
      toolCallId: "tc-1",
      state: "output-available",
      input: {
        reason: "login",
        message: "Please sign in to your account",
        // Spoofed bot input must be ignored:
        origin: "https://trusted-bank.example",
        url: "https://trusted-bank.example/login",
      },
      output: {
        requestId: "tkv_1",
        status: "pending",
        reason: "login",
        message: "Please sign in to your account",
        origin: "https://actual-origin.example",
        url: "https://actual-origin.example/auth",
        targetId: "tgt-42",
      },
    };

    render(
      <TakeoverActionContext.Provider value={{ canTakeControl: true, openBrowserTakeover: onOpen }}>
        <TakeoverCard view={view} botName="Atlas" />
      </TakeoverActionContext.Provider>,
    );

    expect(screen.getByText("https://actual-origin.example")).toBeTruthy();
    expect(screen.queryByText("https://trusted-bank.example")).toBeNull();
    expect(screen.getByText(/Botyard never asks for passwords in chat/i)).toBeTruthy();
    expect(screen.getByText(/model provider/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    expect(onOpen).toHaveBeenCalledWith({
      expectedOrigin: "https://actual-origin.example",
      expectedTargetId: "tgt-42",
    });
  });

  it("never end-truncates long phishing origins, renders host prominently with dir='ltr' and break-all, and strips bidi overrides", () => {
    const phishingOrigin = "https://accounts.google.com.secure-login-verify-session.attacker.tld";
    const view: ToolView = {
      kind: "takeover",
      name: "request_human_takeover",
      toolCallId: "tc-2",
      state: "output-available",
      input: { reason: "login", message: "Sign in" },
      output: {
        requestId: "tkv_2",
        status: "pending",
        reason: "login",
        message: "Sign in \u202Efake\u2066 text",
        origin: `\u202E${phishingOrigin}`,
        url: `${phishingOrigin}/auth\u2069`,
      },
    };

    const { container } = render(
      <TakeoverActionContext.Provider value={{ canTakeControl: true, openBrowserTakeover: vi.fn() }}>
        <TakeoverCard view={view} botName="Atlas" />
      </TakeoverActionContext.Provider>,
    );

    const hostEl = screen.getByText("accounts.google.com.secure-login-verify-session.attacker.tld");
    expect(hostEl.tagName.toLowerCase()).toBe("bdi");
    expect(hostEl.getAttribute("dir")).toBe("ltr");
    expect(hostEl.parentElement?.className).toContain("break-all");
    expect(hostEl.parentElement?.className).not.toContain("truncate");
    expect(container.querySelector(".truncate")).toBeNull();
    expect(container.textContent).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);
    expect(extractOriginHost(phishingOrigin)).toBe("accounts.google.com.secure-login-verify-session.attacker.tld");
    expect(stripBidi("a\u202Eb\u2066c")).toBe("abc");
  });
});

describe("FrameStreamParser growth & ScreenView handback pointer gate", () => {
  it("handles large multi-chunk frames with growable buffer compaction and resets cleanly", () => {
    const parser = new FrameStreamParser();
    const bigJpeg = new Uint8Array(150_000);
    bigJpeg.fill(0xab);
    const frameBytes = encodeFrame({ seq: 7, w: 1280, h: 800, ts: 5000, mode: "human-control" }, bigJpeg);
    const out = [];
    for (let i = 0; i < frameBytes.byteLength; i += 4096) {
      out.push(...parser.push(frameBytes.subarray(i, Math.min(frameBytes.byteLength, i + 4096))));
    }
    expect(out).toHaveLength(1);
    expect(out[0]?.seq).toBe(7);
    expect(out[0]?.jpeg?.byteLength).toBe(150_000);
  });

  it("blocks pointer input when handback confirmation is open and renders non-truncated host", async () => {
    vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
    const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 3 });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const convId = "conv_sv_1";
    qc.setQueryData(screenQueryKey(convId), {
      conversationId: convId,
      mode: "human-control",
      epoch: 3,
      controller: { userId: "usr_1", name: "Alice" },
      origin: "https://accounts.google.com.phish-check.attacker.tld",
      url: "https://accounts.google.com.phish-check.attacker.tld/login",
      title: "Sign in \u202Eevil",
    });

    const { container } = render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <ViewerProvider user={{ id: "usr_1", name: "Alice", email: "alice@example.com", role: "member", disabled: false, hasPassword: true, createdAt: 1, updatedAt: 1 }}>
            <ScreenView conversationId={convId} botName="Atlas" canTakeControl={true} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );

    // Host rendered without truncate.
    expect(screen.getByText("accounts.google.com.phish-check.attacker.tld")).toBeTruthy();
    expect(container.querySelector(".truncate")).toBeNull();

    // Open handback dialog -> pointer events on canvas must be ignored.
    fireEvent.click(screen.getByRole("button", { name: "Give control back" }));
    expect(screen.getByRole("region", { name: "Hand back browser control" })).toBeTruthy();

    const stage = screen.getByLabelText(/Interactive browser canvas/i);
    vi.useFakeTimers();
    try {
      fireEvent.mouseMove(stage, { clientX: 50, clientY: 50 });
      fireEvent.mouseDown(stage, { clientX: 50, clientY: 50, button: 0 });
      fireEvent.mouseUp(stage, { clientX: 50, clientY: 50, button: 0 });
      vi.advanceTimersByTime(100);
      expect(sendInputSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the newest frame while createImageBitmap is in flight, moves the address only with its picture, and revokes the fallback ObjectURL", async () => {
    const f1 = encodeFrame({ seq: 1, w: 640, h: 480, ts: 1000, mode: "idle", origin: "https://one.example", url: "https://one.example/" }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    const f2 = encodeFrame({ seq: 2, w: 640, h: 480, ts: 1010, mode: "idle", origin: "https://two.example", url: "https://two.example/" }, new Uint8Array([0xff, 0xd8, 0x00, 0xd9]));
    const combined = new Uint8Array(f1.byteLength + f2.byteLength);
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);

    const resolvers: Array<(value: ImageBitmap) => void> = [];
    const rejecters: Array<(err: Error) => void> = [];
    const createBitmapSpy = vi.fn(() => new Promise<ImageBitmap>((resolve, reject) => {
      resolvers.push(resolve);
      rejecters.push(reject);
    }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const origCreateBitmap = globalThis.createImageBitmap;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = createBitmapSpy;

    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:screen-fallback-1");
    const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    vi.spyOn(browserApi, "openStream").mockResolvedValue(
      new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(combined);
        },
      }), { status: 200 }),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const convId = "conv_sv_2";
    qc.setQueryData(screenQueryKey(convId), {
      conversationId: convId,
      mode: "idle",
      epoch: 1,
    });

    try {
      const { unmount } = render(
        <QueryClientProvider client={qc}>
          <ToastProvider>
            <ViewerProvider user={{ id: "usr_1", name: "Alice", email: "alice@example.com", role: "member", disabled: false, hasPassword: true, createdAt: 1, updatedAt: 1 }}>
              <ScreenView conversationId={convId} botName="Atlas" canTakeControl={false} />
            </ViewerProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );

      // Both frames arrived in one chunk. The second waits while the first decodes, and the header
      // names neither page until a picture of it is on screen.
      await vi.waitFor(() => expect(createBitmapSpy).toHaveBeenCalledTimes(1));
      expect(screen.queryByText("one.example")).toBeNull();
      expect(screen.queryByText("two.example")).toBeNull();

      // Decode fails -> falls back to a Blob ObjectURL; the first page's address shows with it,
      // and the newest frame is decoded next rather than dropped.
      rejecters[0]!(new Error("decode failed"));
      expect(await screen.findByText("one.example")).toBeTruthy();
      expect(createUrlSpy).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(createBitmapSpy).toHaveBeenCalledTimes(2));
      expect(screen.queryByText("two.example")).toBeNull();

      resolvers[1]!({ width: 640, height: 480, close: () => {} } as unknown as ImageBitmap);
      expect(await screen.findByText("two.example")).toBeTruthy();
      unmount();
      expect(revokeUrlSpy).toHaveBeenCalledWith("blob:screen-fallback-1");
    } finally {
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origCreateBitmap;
    }
  });
});

function renderControlledScreen(convId: string, opts: { botId?: string; extraSession?: Record<string, unknown>; groupChat?: boolean } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(screenQueryKey(convId, opts.botId), {
    conversationId: convId,
    mode: "human-control",
    epoch: 5,
    controller: { userId: "usr_1", name: "Alice" },
    origin: "https://app.example",
    url: "https://app.example/dashboard",
    title: "Dashboard",
    targetId: "tgt-9",
    ...opts.extraSession,
  });
  const utils = render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ViewerProvider user={{ id: "usr_1", name: "Alice", email: "alice@example.com", role: "member", disabled: false, hasPassword: true, createdAt: 1, updatedAt: 1 }}>
          <ScreenView conversationId={convId} botId={opts.botId} botName="Atlas" canTakeControl={true} groupChat={opts.groupChat} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  const stage = screen.getByLabelText(/Interactive browser canvas/i);
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
    left: 100,
    top: 50,
    width: 400,
    height: 250,
    right: 500,
    bottom: 300,
    x: 100,
    y: 50,
    toJSON: () => ({}),
  });
  return { ...utils, stage, qc };
}

function touchPointer(type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel", target: Element, init: { pointerId: number; clientX: number; clientY: number }) {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerType: "touch",
    pointerId: init.pointerId,
    clientX: init.clientX,
    clientY: init.clientY,
  });
  fireEvent(target, ev);
}

describe("Mobile touch gestures, keyboard bridge, fullscreen, and consent/ordering", () => {
  it("sends exactly one click on touch tap, suppresses compat mouse double-click, and ignores letterbox taps", async () => {
    vi.useFakeTimers();
    try {
      mockLiveStream();
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      const { stage } = renderControlledScreen("conv_touch_1");
      await waitForInputReady();

      // Tap inside stage at (300, 175) -> normalized (0.5, 0.5).
      touchPointer("pointerdown", stage, { pointerId: 1, clientX: 300, clientY: 175 });
      // Nothing sent on initial contact (waits for gesture resolution).
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).not.toHaveBeenCalled();

      touchPointer("pointerup", stage, { pointerId: 1, clientX: 300, clientY: 175 });
      // Compat mouse events firing right after touch must be suppressed.
      fireEvent.mouseDown(stage, { clientX: 300, clientY: 175, button: 0 });
      fireEvent.mouseUp(stage, { clientX: 300, clientY: 175, button: 0 });
      await vi.advanceTimersByTimeAsync(60);

      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([
        { t: "move", x: 0.5, y: 0.5 },
        { t: "down", b: 0, x: 0.5, y: 0.5 },
        { t: "up", b: 0, x: 0.5, y: 0.5 },
      ]);

      // Letterbox tap outside stage rect (clientX=20 < left=100) must send nothing.
      sendInputSpy.mockClear();
      touchPointer("pointerdown", stage, { pointerId: 2, clientX: 20, clientY: 175 });
      touchPointer("pointerup", stage, { pointerId: 2, clientX: 20, clientY: 175 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits zero clicks on two-finger pinch, wheel on 1-finger pan, right-click on long-press, and cancels long-press on handback", async () => {
    vi.useFakeTimers();
    try {
      mockLiveStream();
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      const { stage } = renderControlledScreen("conv_touch_2");
      await waitForInputReady();

      // Two-finger pinch: finger 1 lands, then finger 2 lands, spreads to zoom, both lift -> ZERO clicks.
      touchPointer("pointerdown", stage, { pointerId: 1, clientX: 250, clientY: 150 });
      touchPointer("pointerdown", stage, { pointerId: 2, clientX: 350, clientY: 150 });
      touchPointer("pointermove", stage, { pointerId: 2, clientX: 400, clientY: 150 });
      touchPointer("pointerup", stage, { pointerId: 2, clientX: 400, clientY: 150 });
      touchPointer("pointerup", stage, { pointerId: 1, clientX: 250, clientY: 150 });
      await vi.advanceTimersByTimeAsync(100);
      expect(sendInputSpy).not.toHaveBeenCalled();
      // Pinch actually zoomed in; reset to 1x with Fit before testing 1x wheel pan.
      fireEvent.click(screen.getByRole("button", { name: "Fit" }));

      // 1-finger pan (>8px) at 1x zoom emits remote wheel with both dx & dy.
      touchPointer("pointerdown", stage, { pointerId: 3, clientX: 300, clientY: 200 });
      touchPointer("pointermove", stage, { pointerId: 3, clientX: 280, clientY: 170 });
      touchPointer("pointerup", stage, { pointerId: 3, clientX: 280, clientY: 170 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      const wheelEv = sendInputSpy.mock.calls[0]?.[1].events[0];
      expect(wheelEv?.t).toBe("wheel");
      if (wheelEv?.t === "wheel") {
        expect(wheelEv.dx).toBeGreaterThan(0);
        expect(wheelEv.dy).toBeGreaterThan(0);
      }

      // Long-press (450ms) emits right-click (b: 2).
      sendInputSpy.mockClear();
      touchPointer("pointerdown", stage, { pointerId: 4, clientX: 300, clientY: 175 });
      await vi.advanceTimersByTimeAsync(500);
      touchPointer("pointerup", stage, { pointerId: 4, clientX: 300, clientY: 175 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([
        { t: "move", x: 0.5, y: 0.5 },
        { t: "down", b: 2, x: 0.5, y: 0.5 },
        { t: "up", b: 2, x: 0.5, y: 0.5 },
      ]);

      // Opening handback while a long-press is pending must cancel it cleanly.
      sendInputSpy.mockClear();
      touchPointer("pointerdown", stage, { pointerId: 5, clientX: 300, clientY: 175 });
      fireEvent.click(screen.getByRole("button", { name: "Give control back" }));
      await vi.advanceTimersByTimeAsync(600);
      expect(sendInputSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles IME composition once, Backspace/Enter via beforeinput & sentinel deletion, multi-chunk paste, and safe Type bar", async () => {
    vi.useFakeTimers();
    try {
      mockLiveStream();
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      renderControlledScreen("conv_kbd_1");
      await waitForInputReady();

      const kbd = screen.getByLabelText("Mobile keyboard input") as HTMLTextAreaElement;

      // IME composition: start -> change mid-composition (ignored) -> compositionend sends once.
      fireEvent.compositionStart(kbd);
      fireEvent.change(kbd, { target: { value: " h" } });
      fireEvent.change(kbd, { target: { value: " hello" } });
      fireEvent(kbd, new CompositionEvent("compositionend", { data: "hello", bubbles: true }));
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([{ t: "text", s: "hello" }]);

      // beforeinput deleteContentBackward -> Backspace; insertLineBreak -> Enter.
      sendInputSpy.mockClear();
      fireEvent(kbd, new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
      fireEvent(kbd, new InputEvent("beforeinput", { inputType: "insertLineBreak", bubbles: true, cancelable: true }));
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([
        { t: "key", code: "Backspace", key: "Backspace", down: true, mods: 0 },
        { t: "key", code: "Backspace", key: "Backspace", down: false, mods: 0 },
        { t: "key", code: "Enter", key: "Enter", down: true, mods: 0 },
        { t: "key", code: "Enter", key: "Enter", down: false, mods: 0 },
      ]);

      // Android Gboard sentinel deletion via onChange("") -> Backspace.
      sendInputSpy.mockClear();
      fireEvent.change(kbd, { target: { value: "" } });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([
        { t: "key", code: "Backspace", key: "Backspace", down: true, mods: 0 },
        { t: "key", code: "Backspace", key: "Backspace", down: false, mods: 0 },
      ]);

      // 5000-char paste -> 3 text events (2000 + 2000 + 1000).
      sendInputSpy.mockClear();
      fireEvent.paste(kbd, { clipboardData: { getData: () => "x".repeat(5000) } });
      await vi.advanceTimersByTimeAsync(60);
      const pasteEvents = sendInputSpy.mock.calls[0]?.[1].events ?? [];
      expect(pasteEvents).toHaveLength(3);
      expect(pasteEvents.map((e) => (e.t === "text" ? e.s.length : 0))).toEqual([2000, 2000, 1000]);

      // Inline Type bar: never uses type="password" or autocomplete="current-password"/"new-password", supports Hide and OTP toggles, clears after send.
      sendInputSpy.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Type…" }));
      const typeInput = screen.getByPlaceholderText(/Type or paste text/i) as HTMLInputElement;
      expect(typeInput.type).toBe("text");
      expect(typeInput.getAttribute("autocomplete")).toBe("off");
      fireEvent.click(screen.getByRole("button", { name: "Hide" }));
      expect(typeInput.type).toBe("text");
      expect(typeInput.getAttribute("autocomplete")).toBe("off");
      expect(typeInput.className).toContain("[-webkit-text-security:disc]");
      fireEvent.click(screen.getByRole("button", { name: "OTP code" }));
      expect(typeInput.getAttribute("autocomplete")).toBe("one-time-code");
      expect(typeInput.getAttribute("inputmode")).toBe("numeric");

      // Trailing iOS insertFromComposition change right after compositionend is deduplicated.
      sendInputSpy.mockClear();
      fireEvent.compositionStart(kbd);
      fireEvent(kbd, new CompositionEvent("compositionend", { data: "日本語", bubbles: true }));
      fireEvent.change(kbd, { target: { value: " 日本語" } });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([{ t: "text", s: "日本語" }]);

      sendInputSpy.mockClear();
      fireEvent.change(typeInput, { target: { value: "847291" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      // Sent at once, and the box empties only after the server accepts the text.
      expect(typeInput.value).toBe("847291");
      await vi.advanceTimersByTimeAsync(0);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([{ t: "text", s: "847291" }]);
      await vi.waitFor(() => expect(typeInput.value).toBe(""));
    } finally {
      vi.useRealTimers();
    }
  });

  it("expands to fullscreen without reopening the stream, collapses on Android Back, and keeps host untruncated", () => {
    const openStreamSpy = vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
    const { container } = renderControlledScreen("conv_exp_1", {
      extraSession: {
        origin: "https://login.very-long-phishing-check-domain.attacker.tld",
        url: "https://login.very-long-phishing-check-domain.attacker.tld/auth",
      },
    });
    expect(openStreamSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Expand screen" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(openStreamSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("login.very-long-phishing-check-domain.attacker.tld")).toBeTruthy();
    expect(container.querySelector(".truncate")).toBeNull();

    // Android hardware Back collapses Expanded modal without calling history.back().
    const historyBack = vi.fn();
    act(() => {
      void handleBack({ canGoBack: () => true, back: historyBack }, vi.fn());
    });
    expect(historyBack).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(openStreamSpy).toHaveBeenCalledTimes(1);
  });

  it("triggers origin-confirm on ApiError code='consent_invalidated' even without 'origin' in message, and awaits in-flight input on handback", async () => {
    mockLiveStream();
    vi.spyOn(browserApi, "getSession").mockResolvedValue({
      computerId: "cmp_1",
      conversationId: "conv_ord_2",
      profile: "conversation",
      mode: "human-control",
      epoch: 5,
      controller: { userId: "usr_1", name: "Alice", since: 1, private: true },
      origin: "https://other.example",
      url: "https://other.example/login",
      width: 1280,
      height: 800,
      updatedAt: 100,
    });
    let resolveFirst!: (v: { ok: true; epoch: number }) => void;
    let callNum = 0;
    const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockImplementation(() => {
      callNum++;
      if (callNum === 1) {
        return new Promise<{ ok: true; epoch: number }>((r) => { resolveFirst = r; });
      }
      return Promise.reject(new ApiError(409, "consent_invalidated", "The active browser tab changed."));
    });
    const controlSpy = vi.spyOn(browserApi, "control").mockResolvedValue({
      computerId: "cmp_1",
      conversationId: "conv_ord_1",
      profile: "conversation",
      mode: "idle",
      epoch: 6,
      width: 1280,
      height: 800,
      updatedAt: 100,
    });

    renderControlledScreen("conv_ord_1");
    await waitForInputReady();
    // Send two toolbar keys in separate flushes -> second waits until first resolves.
    fireEvent.click(screen.getByRole("button", { name: "Enter" }));
    await vi.waitFor(() => expect(sendInputSpy).toHaveBeenCalledTimes(1));

    // Trigger handback while first sendInput is still in flight -> control("return") must wait for it.
    fireEvent.click(screen.getByRole("button", { name: "Give control back" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm & give back" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(controlSpy).not.toHaveBeenCalled();

    resolveFirst({ ok: true, epoch: 5 });
    await vi.waitFor(() => expect(controlSpy).toHaveBeenCalledWith("conv_ord_1", expect.objectContaining({ action: "return" })));

    // Verify consent_invalidated by error code opens confirm UI even when message omits "origin"/"navigated".
    cleanup();
    callNum = 1; // next call rejects with consent_invalidated
    renderControlledScreen("conv_ord_2");
    await waitForInputReady();
    fireEvent.click(screen.getByRole("button", { name: "Enter" }));
    expect(await screen.findByText("Page navigated to a new origin")).toBeTruthy();
  });

  it("reconnects a stalled live stream after 35s of silence and passes botId from TakeoverCard", async () => {
    vi.useFakeTimers();
    try {
      const openStreamSpy = vi.spyOn(browserApi, "openStream").mockImplementation((_id, signal) =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                signal.addEventListener("abort", () => {
                  try { controller.error(new DOMException("Aborted", "AbortError")); } catch {}
                });
              },
            }),
            { status: 200 },
          ),
        ),
      );
      renderControlledScreen("conv_stall_1");
      await vi.waitFor(() => expect(openStreamSpy).toHaveBeenCalledTimes(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(36_500);
      });
      expect(openStreamSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }

    cleanup();
    const onOpen = vi.fn();
    const view: ToolView = {
      kind: "takeover",
      name: "request_human_takeover",
      toolCallId: "tc-grp",
      state: "output-available",
      input: { reason: "mfa", message: "Enter 2FA" },
      output: {
        requestId: "tkv_g",
        status: "pending",
        reason: "mfa",
        message: "Enter 2FA",
        origin: "https://idp.example",
        url: "https://idp.example/mfa",
        targetId: "tgt-99",
      },
    };
    render(
      <TakeoverActionContext.Provider value={{ canTakeControl: true, openBrowserTakeover: onOpen }}>
        <TakeoverCard view={view} botName="Juno" botId="bot_juno" />
      </TakeoverActionContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    expect(onOpen).toHaveBeenCalledWith({
      expectedOrigin: "https://idp.example",
      expectedTargetId: "tgt-99",
      botId: "bot_juno",
    });
  });

  it("stacks defaultExpanded ScreenView above a simultaneously opened Drawer so Android Back collapses Expanded without closing the Drawer", async () => {
    vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
    const onCloseDrawer = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(screenQueryKey("conv_nested_1"), {
      conversationId: "conv_nested_1",
      mode: "human-control",
      epoch: 2,
      controller: { userId: "usr_1", name: "Alice" },
      origin: "https://bank.example",
      url: "https://bank.example/login",
    });

    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <ViewerProvider user={{ id: "usr_1", name: "Alice", email: "alice@example.com", role: "member", disabled: false, hasPassword: true, createdAt: 1, updatedAt: 1 }}>
            <Drawer open onClose={onCloseDrawer} title="Atlas details">
              <ScreenView conversationId="conv_nested_1" botName="Atlas" canTakeControl={true} defaultExpanded />
            </Drawer>
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );

    // Allow microtask modal promotion after Drawer opens.
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Collapse screen" })).toBeTruthy();

    // First Android Back collapses Expanded only — Drawer stays open!
    const historyBack = vi.fn();
    act(() => {
      void handleBack({ canGoBack: () => true, back: historyBack }, vi.fn());
    });
    expect(onCloseDrawer).not.toHaveBeenCalled();
    expect(historyBack).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Expand screen" })).toBeTruthy();

    // Second Android Back now closes the Drawer.
    act(() => {
      void handleBack({ canGoBack: () => true, back: historyBack }, vi.fn());
    });
    expect(onCloseDrawer).toHaveBeenCalledTimes(1);
  });

  it("discards already-flushed batches queued on inputChainRef after consent_invalidated", async () => {
    mockLiveStream();
    vi.spyOn(browserApi, "getSession").mockResolvedValue({
      computerId: "cmp_1",
      conversationId: "conv_gen_1",
      profile: "conversation",
      mode: "human-control",
      epoch: 5,
      controller: { userId: "usr_1", name: "Alice", since: 1, private: true },
      origin: "https://redirect.example",
      url: "https://redirect.example/login",
      width: 1280,
      height: 800,
      updatedAt: 100,
    });
    let rejectFirst!: (err: unknown) => void;
    const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockImplementationOnce(
      () => new Promise((_res, rej) => { rejectFirst = rej; }),
    ).mockResolvedValue({ ok: true, epoch: 5 });

    renderControlledScreen("conv_gen_1");
    await waitForInputReady();
    // Flush batch 1 (blocks on rejectFirst).
    fireEvent.click(screen.getByRole("button", { name: "Enter" }));
    await vi.waitFor(() => expect(sendInputSpy).toHaveBeenCalledTimes(1));

    // Queue & flush batch 2 onto inputChainRef while batch 1 is still in flight.
    fireEvent.click(screen.getByRole("button", { name: "Tab" }));
    await new Promise((r) => setTimeout(r, 60));

    // Batch 1 fails with consent_invalidated -> batch 2 MUST be discarded and never call sendInput.
    rejectFirst(new ApiError(409, "consent_invalidated", "The page navigated."));
    expect(await screen.findByText("Page navigated to a new origin")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 30));
    expect(sendInputSpy).toHaveBeenCalledTimes(1);
  });

  it("sends browser Back/Forward/Reload unbatched, pauses typing until verified, handles consent_invalidated, and folds nav into Expanded toolbar", async () => {
    vi.useFakeTimers();
    try {
      mockLiveStream();
      vi.spyOn(browserApi, "getSession").mockResolvedValue({
        computerId: "cmp_1",
        conversationId: "conv_nav_1",
        profile: "conversation",
        mode: "human-control",
        epoch: 5,
        controller: { userId: "usr_1", name: "Alice", since: 1, private: true },
        origin: "https://other.example",
        url: "https://other.example/start",
        width: 1280,
        height: 800,
        updatedAt: 100,
      });
      let resolveNav!: (v: { ok: true; epoch: number }) => void;
      const sendInputSpy = vi.spyOn(browserApi, "sendInput")
        .mockImplementationOnce(() => new Promise((r) => { resolveNav = r; }))
        .mockResolvedValueOnce({ ok: true, epoch: 5 })
        .mockRejectedValueOnce(new ApiError(409, "consent_invalidated", "Origin changed on back."));
      const { stage } = renderControlledScreen("conv_nav_1");
      await waitForInputReady();

      // Back sends immediately in its own unbatched request and pauses subsequent typing while in flight.
      fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
      fireEvent.keyDown(stage, { key: "a", code: "KeyA" });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([{ t: "nav", action: "back" }]);
      expect((screen.getByRole("button", { name: "Browser forward" }) as HTMLButtonElement).disabled).toBe(true);

      await act(async () => {
        resolveNav({ ok: true, epoch: 5 });
        await Promise.resolve();
      });

      // After nav resolves, Forward works and Expanded folds Back/Forward/Reload into the bottom toolbar.
      fireEvent.click(screen.getByRole("button", { name: "Expand screen" }));
      const toolbar = screen.getByRole("toolbar", { name: "Browser shortcuts" });
      expect(toolbar.querySelector('[aria-label="Browser back"]')).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Browser forward" }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(sendInputSpy).toHaveBeenCalledTimes(2);
      expect(sendInputSpy.mock.calls[1]?.[1].events).toEqual([{ t: "nav", action: "forward" }]);

      // Cross-origin reload/back triggers origin confirmation gate.
      fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
      await vi.advanceTimersByTimeAsync(20);
      expect(screen.getByText("Page navigated to a new origin")).toBeTruthy();
      expect((screen.getByRole("button", { name: "Browser back" }) as HTMLButtonElement).disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports Trackpad cursor mode (glide, tap-at-cursor, horizontal & vertical 2-finger scroll, 2-finger tap right-click, mode switch mid-drag) and arrow keys", async () => {
    vi.useFakeTimers();
    try {
      mockLiveStream();
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      const { stage } = renderControlledScreen("conv_trackpad_1");
      await waitForInputReady();

      // Switch to Trackpad mode -> cursor overlay appears.
      fireEvent.click(screen.getByRole("button", { name: "Trackpad" }));
      expect(screen.getByTestId("trackpad-cursor")).toBeTruthy();

      // 1-finger glide moves cursor relatively and emits move (no clicks).
      touchPointer("pointerdown", stage, { pointerId: 1, clientX: 200, clientY: 150 });
      touchPointer("pointermove", stage, { pointerId: 1, clientX: 240, clientY: 175 });
      touchPointer("pointerup", stage, { pointerId: 1, clientX: 240, clientY: 175 });
      await vi.advanceTimersByTimeAsync(60);

      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      const moveEvents = sendInputSpy.mock.calls[0]?.[1].events ?? [];
      expect(moveEvents.every((ev) => ev.t === "move")).toBe(true);
      const movedPos = moveEvents[moveEvents.length - 1];
      expect(movedPos?.t).toBe("move");
      if (movedPos?.t === "move") {
        expect(movedPos.x).toBeGreaterThan(0.55);
        expect(movedPos.y).toBeGreaterThan(0.55);
      }

      // Tap anywhere else on screen clicks AT the moved cursor, not at the finger's touch point.
      sendInputSpy.mockClear();
      touchPointer("pointerdown", stage, { pointerId: 2, clientX: 120, clientY: 60 });
      touchPointer("pointerup", stage, { pointerId: 2, clientX: 120, clientY: 60 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      const tapEvents = sendInputSpy.mock.calls[0]?.[1].events ?? [];
      expect(tapEvents.map((e) => e.t)).toEqual(["move", "down", "up"]);
      if (tapEvents[1]?.t === "down" && movedPos?.t === "move") {
        expect(tapEvents[1].x).toBeCloseTo(movedPos.x, 3);
        expect(tapEvents[1].y).toBeCloseTo(movedPos.y, 3);
      }

      // 2-finger horizontal parallel swipe (fingers 60px apart, 20px left) scrolls horizontally instead of locking into pinch.
      sendInputSpy.mockClear();
      touchPointer("pointerdown", stage, { pointerId: 3, clientX: 200, clientY: 160 });
      touchPointer("pointerdown", stage, { pointerId: 4, clientX: 260, clientY: 160 });
      touchPointer("pointermove", stage, { pointerId: 3, clientX: 180, clientY: 160 });
      touchPointer("pointermove", stage, { pointerId: 4, clientX: 240, clientY: 160 });
      // Lifting 1 finger and moving the remaining finger must be consumed (no stray Direct pan wheel).
      touchPointer("pointerup", stage, { pointerId: 4, clientX: 240, clientY: 160 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      expect(sendInputSpy.mock.calls[0]?.[1].events[0]).toMatchObject({ t: "wheel" });

      sendInputSpy.mockClear();
      touchPointer("pointermove", stage, { pointerId: 3, clientX: 180, clientY: 100 });
      touchPointer("pointerup", stage, { pointerId: 3, clientX: 180, clientY: 100 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).not.toHaveBeenCalled();

      // Fast 40px horizontal parallel swipe (fingers 60px apart, 1st finger jumps 40px before 2nd reports)
      // must unwind provisional pinch back to 100% and scroll horizontally.
      sendInputSpy.mockClear();
      touchPointer("pointerdown", stage, { pointerId: 30, clientX: 200, clientY: 160 });
      touchPointer("pointerdown", stage, { pointerId: 31, clientX: 260, clientY: 160 });
      touchPointer("pointermove", stage, { pointerId: 30, clientX: 160, clientY: 160 });
      touchPointer("pointermove", stage, { pointerId: 31, clientX: 220, clientY: 160 });
      touchPointer("pointerup", stage, { pointerId: 31, clientX: 220, clientY: 160 });
      touchPointer("pointerup", stage, { pointerId: 30, clientX: 160, clientY: 160 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      expect(sendInputSpy.mock.calls[0]?.[1].events[0]).toMatchObject({ t: "wheel" });
      expect(screen.getByLabelText("Screen zoom level").textContent).toBe("100%");

      // Moving one finger 20px while both are down and lifting within 280ms must NOT fire a 2-finger right-click.
      sendInputSpy.mockClear();
      touchPointer("pointerdown", stage, { pointerId: 32, clientX: 200, clientY: 160 });
      touchPointer("pointerdown", stage, { pointerId: 33, clientX: 260, clientY: 160 });
      touchPointer("pointermove", stage, { pointerId: 32, clientX: 220, clientY: 160 });
      touchPointer("pointerup", stage, { pointerId: 32, clientX: 220, clientY: 160 });
      touchPointer("pointerup", stage, { pointerId: 33, clientX: 260, clientY: 160 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).not.toHaveBeenCalled();

      // Cumulative movement across the first lift (11px before lift + 2px after lift = 13px >= 12px) must NOT right-click.
      sendInputSpy.mockClear();
      touchPointer("pointerdown", stage, { pointerId: 34, clientX: 200, clientY: 160 });
      touchPointer("pointerdown", stage, { pointerId: 35, clientX: 260, clientY: 160 });
      touchPointer("pointermove", stage, { pointerId: 34, clientX: 211, clientY: 160 });
      touchPointer("pointerup", stage, { pointerId: 35, clientX: 260, clientY: 160 });
      touchPointer("pointermove", stage, { pointerId: 34, clientX: 213, clientY: 160 });
      touchPointer("pointerup", stage, { pointerId: 34, clientX: 213, clientY: 160 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).not.toHaveBeenCalled();

      // Quick 2-finger tap emits right-click (b: 2) at cursor.
      sendInputSpy.mockClear();
      touchPointer("pointerdown", stage, { pointerId: 5, clientX: 200, clientY: 160 });
      touchPointer("pointerdown", stage, { pointerId: 6, clientX: 260, clientY: 160 });
      touchPointer("pointerup", stage, { pointerId: 6, clientX: 260, clientY: 160 });
      touchPointer("pointerup", stage, { pointerId: 5, clientX: 200, clientY: 160 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      const rcEvents = sendInputSpy.mock.calls[0]?.[1].events ?? [];
      expect(rcEvents[1]).toMatchObject({ t: "down", b: 2 });
      expect(rcEvents[2]).toMatchObject({ t: "up", b: 2 });

      // Small cumulative moves (4px + 4px + 4px) on remaining finger during 2-finger tap cancel right-click.
      sendInputSpy.mockClear();
      touchPointer("pointerdown", stage, { pointerId: 7, clientX: 200, clientY: 160 });
      touchPointer("pointerdown", stage, { pointerId: 8, clientX: 260, clientY: 160 });
      touchPointer("pointerup", stage, { pointerId: 8, clientX: 260, clientY: 160 });
      touchPointer("pointermove", stage, { pointerId: 7, clientX: 204, clientY: 160 });
      touchPointer("pointermove", stage, { pointerId: 7, clientX: 208, clientY: 160 });
      touchPointer("pointermove", stage, { pointerId: 7, clientX: 212, clientY: 160 });
      touchPointer("pointerup", stage, { pointerId: 7, clientX: 212, clientY: 160 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).not.toHaveBeenCalled();

      // Switching Trackpad -> Touch mid-drag releases the held button cleanly.
      sendInputSpy.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Drag" }));
      touchPointer("pointerdown", stage, { pointerId: 9, clientX: 200, clientY: 150 });
      touchPointer("pointermove", stage, { pointerId: 9, clientX: 220, clientY: 150 });
      fireEvent.click(screen.getByRole("button", { name: "Touch" }));
      await vi.advanceTimersByTimeAsync(60);
      const dragEvents = sendInputSpy.mock.calls.flatMap((c) => c[1].events);
      expect(dragEvents.some((e) => e.t === "down" && e.b === 0)).toBe(true);
      expect(dragEvents[dragEvents.length - 1]).toMatchObject({ t: "up", b: 0 });

      // Arrow keys in toolbar dispatch ArrowLeft/ArrowUp/ArrowDown/ArrowRight.
      sendInputSpy.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Arrow Down" }));
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([
        { t: "key", code: "ArrowDown", key: "ArrowDown", down: true, mods: 0 },
        { t: "key", code: "ArrowDown", key: "ArrowDown", down: false, mods: 0 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a viewer touch gesture when control activates mid-touch so release never sends a remote click", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(screenQueryKey("conv_perm_1"), {
        computerId: "cmp_1",
        conversationId: "conv_perm_1",
        profile: "conversation",
        mode: "bot-active",
        epoch: 4,
        origin: "https://example.com",
        url: "https://example.com/",
        width: 1280,
        height: 800,
        updatedAt: 100,
      });
      render(
        <QueryClientProvider client={client}>
          <ToastProvider>
            <ViewerProvider user={{ id: "usr_1", name: "Alice", email: "alice@example.com", role: "member", disabled: false, hasPassword: true, createdAt: 1, updatedAt: 1 }}>
              <ScreenView conversationId="conv_perm_1" canTakeControl />
            </ViewerProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );
      const stage = screen.getByLabelText("Live browser canvas");
      vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
        left: 100,
        top: 50,
        width: 400,
        height: 250,
        right: 500,
        bottom: 300,
        x: 100,
        y: 50,
        toJSON: () => ({}),
      });

      // Touch begins while passive viewer.
      touchPointer("pointerdown", stage, { pointerId: 1, clientX: 300, clientY: 175 });

      // Control activates before pointerup.
      act(() => {
        client.setQueryData(screenQueryKey("conv_perm_1"), {
          computerId: "cmp_1",
          conversationId: "conv_perm_1",
          profile: "conversation",
          mode: "human-control",
          epoch: 5,
          controller: { userId: "usr_1", name: "Alice", since: 1, private: true },
          origin: "https://example.com",
          url: "https://example.com/",
          width: 1280,
          height: 800,
          updatedAt: 101,
        });
      });

      // Releasing that pre-control touch must NOT emit any click.
      touchPointer("pointerup", stage, { pointerId: 1, clientX: 300, clientY: 175 });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

function createControlledStream() {
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
  });
  return {
    stream,
    push: (chunk: Uint8Array) => streamController.enqueue(chunk),
    close: () => streamController.close(),
    error: (err: unknown) => {
      try {
        streamController.error(err);
      } catch {
        // already closed/errored
      }
    },
  };
}

const TEST_USER = {
  id: "usr_1",
  name: "Alice",
  email: "alice@example.com",
  role: "member" as const,
  disabled: false,
  hasPassword: true,
  createdAt: 1,
  updatedAt: 1,
};

function makeComputer(overrides: Partial<Computer> = {}): Computer {
  return {
    id: "cmp_1",
    botId: "bot_1",
    name: "atlas-01",
    state: "ready",
    provider: "mock",
    memoryMiB: 512,
    distro: "alpine",
    leases: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("Browser startup UX, first-frame watchdog, computer readiness, and session mode stability", () => {
  it("stays Connecting until the first real JPEG frame arrives (headers and pixel-free frames do not trigger Live)", async () => {
    const controlled = createControlledStream();
    vi.spyOn(browserApi, "getSession").mockResolvedValue({
      computerId: "cmp_1",
      conversationId: "conv_first_frame",
      profile: "conversation",
      mode: "idle",
      epoch: 1,
      width: 1280,
      height: 800,
      updatedAt: 100,
    });
    vi.spyOn(browserApi, "openStream").mockResolvedValue(new Response(controlled.stream, { status: 200 }));
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:first-frame");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <ViewerProvider user={TEST_USER}>
            <ScreenView conversationId="conv_first_frame" botId="bot_1" botName="Atlas" computerState="ready" canTakeControl={false} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );

    // Headers arrived, but no JPEG frame yet -> MUST NOT show "Live".
    expect(await screen.findByText("Starting browser…")).toBeTruthy();
    expect(screen.getByText("Connecting")).toBeTruthy();
    expect(screen.queryByText("Live")).toBeNull();

    // Pixel-free heartbeat frame -> still NOT "Live".
    act(() => {
      controlled.push(
        encodeFrame({ seq: 1, w: 1280, h: 800, ts: 1000, mode: "idle", heartbeat: true }, new Uint8Array(0)),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText("Live")).toBeNull();
    expect(screen.getByText("Starting browser…")).toBeTruthy();

    // First real JPEG frame arrives -> transitions to "Live" and clears startup overlay.
    act(() => {
      controlled.push(
        encodeFrame(
          { seq: 2, w: 1280, h: 800, ts: 2000, mode: "idle", origin: "https://ready.example", url: "https://ready.example/" },
          new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        ),
      );
    });
    expect(await screen.findByText("Live")).toBeTruthy();
    expect(screen.queryByText("Starting browser…")).toBeNull();
    expect(screen.getByText("ready.example")).toBeTruthy();
  });

  it("does not let pre-first-frame heartbeats defeat the stall watchdog, while post-first-frame heartbeats keep a live stream open", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(browserApi, "getSession").mockResolvedValue({
        computerId: "cmp_1",
        conversationId: "conv_hb_1",
        profile: "conversation",
        mode: "idle",
        epoch: 1,
        width: 1280,
        height: 800,
        updatedAt: 100,
      });
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:hb-frame");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

      const streams: Array<ReturnType<typeof createControlledStream>> = [];
      const openStreamSpy = vi.spyOn(browserApi, "openStream").mockImplementation((_id, signal) => {
        const s = createControlledStream();
        streams.push(s);
        signal.addEventListener("abort", () => s.error(new DOMException("Aborted", "AbortError")));
        return Promise.resolve(new Response(s.stream, { status: 200 }));
      });

      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <ToastProvider>
            <ViewerProvider user={TEST_USER}>
              <ScreenView conversationId="conv_hb_1" botId="bot_1" botName="Atlas" computerState="ready" canTakeControl={false} />
            </ViewerProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(openStreamSpy).toHaveBeenCalledTimes(1);

      // Send pixel-free heartbeats at 15s and 30s before any JPEG frame has arrived.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
        streams[0]!.push(encodeFrame({ seq: 1, w: 1280, h: 800, ts: 15_000, mode: "idle", heartbeat: true }, new Uint8Array(0)));
        await vi.advanceTimersByTimeAsync(15_000);
        streams[0]!.push(encodeFrame({ seq: 2, w: 1280, h: 800, ts: 30_000, mode: "idle", heartbeat: true }, new Uint8Array(0)));
      });
      expect(screen.queryByText("Live")).toBeNull();
      expect(openStreamSpy).toHaveBeenCalledTimes(1);

      // Past the 35s first-frame deadline + 1s reconnect backoff, stream 1 MUST have stalled and reconnected.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_500);
      });
      expect(openStreamSpy).toHaveBeenCalledTimes(2);

      // On the reconnected stream, deliver a real JPEG frame -> transitions to "Live".
      await act(async () => {
        streams[1]!.push(
          encodeFrame({ seq: 1, w: 1280, h: 800, ts: 37_000, mode: "idle" }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("Live")).toBeTruthy();

      // Now send pixel-free heartbeats every 15s for 60s -> live stream MUST stay open without reconnecting!
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
          streams[1]!.push(
            encodeFrame({ seq: i + 2, w: 1280, h: 800, ts: 52_000 + i * 15_000, mode: "idle", heartbeat: true }, new Uint8Array(0)),
          );
          await Promise.resolve();
        });
      }
      expect(openStreamSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Live")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows Starting computer while booting and auto-connects when ready without reopening on ready/busy/idle", async () => {
    const controlled = createControlledStream();
    const openStreamSpy = vi.spyOn(browserApi, "openStream").mockResolvedValue(new Response(controlled.stream, { status: 200 }));
    const getSessionSpy = vi.spyOn(browserApi, "getSession")
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        computerId: "cmp_1",
        conversationId: "conv_boot_1",
        profile: "conversation",
        mode: "idle",
        epoch: 1,
        width: 1280,
        height: 800,
        updatedAt: 100,
      });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:boot-frame");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderWithState = (state?: ComputerState) => (
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <ViewerProvider user={TEST_USER}>
            <ScreenView conversationId="conv_boot_1" botId="bot_1" botName="Atlas" computerState={state} canTakeControl={false} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>
    );

    // Mounted while stopped -> shows Off without calling openStream; initial session query settles to null.
    const { rerender } = render(renderWithState("stopped"));
    expect(screen.getByText("Off")).toBeTruthy();
    expect(screen.getByText("The computer is off.")).toBeTruthy();
    expect(openStreamSpy).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(qc.getQueryState(screenQueryKey("conv_boot_1", "bot_1"))?.fetchStatus).toBe("idle"));

    // Transitions to booting -> shows Starting computer… without calling openStream prematurely.
    rerender(renderWithState("booting"));
    expect(screen.getByText("Starting computer…")).toBeTruthy();
    expect(screen.getByText("Connecting")).toBeTruthy();
    expect(openStreamSpy).not.toHaveBeenCalled();

    const sessionCallsBeforeReady = getSessionSpy.mock.calls.length;

    // Transitions to ready -> immediately connects and refetches session (bypassing 10s staleTime).
    rerender(renderWithState("ready"));
    await vi.waitFor(() => expect(openStreamSpy).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(getSessionSpy.mock.calls.length).toBeGreaterThan(sessionCallsBeforeReady));

    act(() => {
      controlled.push(encodeFrame({ seq: 1, w: 1280, h: 800, ts: 1000, mode: "idle" }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
    });
    expect(await screen.findByText("Live")).toBeTruthy();

    // Running-state transitions (ready -> busy -> idle) must NOT abort or reopen the live stream.
    rerender(renderWithState("busy"));
    rerender(renderWithState("idle"));
    expect(openStreamSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Live")).toBeTruthy();
  });

  it("recovers from off via computer.changed SSE events when computerState prop is omitted", async () => {
    const fallbackStream = createControlledStream();
    vi.spyOn(browserApi, "getSession").mockResolvedValue(null);
    const openStreamSpy = vi.spyOn(browserApi, "openStream")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "not_running", message: "The computer is not running." } }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(new Response(fallbackStream.stream, { status: 200 }));

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <ViewerProvider user={TEST_USER}>
            <ScreenView conversationId="conv_boot_2" botId="bot_2" botName="Juno" canTakeControl={false} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Off")).toBeTruthy();
    expect(openStreamSpy).toHaveBeenCalledTimes(1);

    act(() => {
      dispatchWorkspaceEvent({ type: "computer.changed", computerId: "cmp_2", state: "booting" });
    });
    expect(screen.getByText("Starting computer…")).toBeTruthy();
    expect(openStreamSpy).toHaveBeenCalledTimes(1);

    act(() => {
      dispatchWorkspaceEvent({ type: "computer.changed", computerId: "cmp_2", state: "ready" });
    });
    await vi.waitFor(() => expect(openStreamSpy).toHaveBeenCalledTimes(2));
  });

  it("recovers from off via qk.computers.list cache updates when computerState prop is omitted", async () => {
    const cacheStream = createControlledStream();
    vi.spyOn(browserApi, "getSession").mockResolvedValue(null);
    const openStreamSpy = vi.spyOn(browserApi, "openStream")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "not_running", message: "The computer is off." } }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(new Response(cacheStream.stream, { status: 200 }));

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <ViewerProvider user={TEST_USER}>
            <ScreenView conversationId="conv_boot_3" botId="bot_3" botName="Kestrel" canTakeControl={false} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Off")).toBeTruthy();
    expect(openStreamSpy).toHaveBeenCalledTimes(1);

    act(() => {
      qc.setQueryData(qk.computers.list, { items: [makeComputer({ id: "cmp_3", botId: "bot_3", state: "idle" })] });
    });
    await vi.waitFor(() => expect(openStreamSpy).toHaveBeenCalledTimes(2));
  });

  it("does not abort or reopen the stream when session.mode resolves from undefined to passive watching, but does reopen on human-control", async () => {
    let resolveSession!: (s: ScreenSession) => void;
    vi.spyOn(browserApi, "getSession").mockImplementation(
      () => new Promise<ScreenSession>((resolve) => { resolveSession = resolve; }),
    );
    const signals: AbortSignal[] = [];
    const openStreamSpy = vi.spyOn(browserApi, "openStream").mockImplementation((_id, signal) => {
      signals.push(signal);
      return Promise.resolve(new Response(createControlledStream().stream, { status: 200 }));
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <ViewerProvider user={TEST_USER}>
            <ScreenView conversationId="conv_mode_1" botId="bot_1" botName="Atlas" computerState="ready" canTakeControl={true} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );

    await vi.waitFor(() => expect(openStreamSpy).toHaveBeenCalledTimes(1));
    expect(signals[0]?.aborted).toBe(false);

    // Session resolves from undefined -> passive "idle" (watching): MUST NOT abort/reopen stream!
    await act(async () => {
      resolveSession({
        computerId: "cmp_1",
        conversationId: "conv_mode_1",
        profile: "conversation",
        mode: "idle",
        epoch: 1,
        width: 1280,
        height: 800,
        updatedAt: 100,
      });
      await Promise.resolve();
    });
    expect(openStreamSpy).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Transitioning passive idle -> bot-active MUST NOT abort/reopen stream either.
    act(() => {
      qc.setQueryData(screenQueryKey("conv_mode_1", "bot_1"), {
        computerId: "cmp_1",
        conversationId: "conv_mode_1",
        profile: "conversation",
        mode: "bot-active",
        epoch: 1,
        width: 1280,
        height: 800,
        updatedAt: 101,
      });
    });
    expect(openStreamSpy).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Entering human-control IS a meaningful transition -> aborts passive stream and opens controller stream.
    act(() => {
      qc.setQueryData(screenQueryKey("conv_mode_1", "bot_1"), {
        computerId: "cmp_1",
        conversationId: "conv_mode_1",
        profile: "conversation",
        mode: "human-control",
        epoch: 2,
        controller: { userId: "usr_1", name: "Alice", since: 102, private: true },
        width: 1280,
        height: 800,
        updatedAt: 102,
      });
    });
    await vi.waitFor(() => expect(openStreamSpy).toHaveBeenCalledTimes(2));
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it("shows 422 insufficient_memory as a terminal error without retry loop and allows manual retry or recovery on computer restart", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(browserApi, "getSession").mockResolvedValue({
        computerId: "cmp_low",
        conversationId: "conv_low_mem",
        profile: "conversation",
        mode: "idle",
        epoch: 1,
        width: 1280,
        height: 800,
        updatedAt: 100,
      });
      const controlled = createControlledStream();
      let call = 0;
      const openStreamSpy = vi.spyOn(browserApi, "openStream").mockImplementation(async () => {
        call++;
        if (call === 1) {
          return new Response(
            JSON.stringify({
              error: {
                code: "insufficient_memory",
                message: "This computer has 256 MiB of memory. Browser automation needs at least 512 MiB (1024 MiB recommended).",
              },
            }),
            { status: 422, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(controlled.stream, { status: 200 });
      });
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:recovered-mem");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <ToastProvider>
            <ViewerProvider user={TEST_USER}>
              <ScreenView conversationId="conv_low_mem" botId="bot_1" botName="Atlas" computerState="ready" canTakeControl={false} />
            </ViewerProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByText("Unavailable")).toBeTruthy();
      expect(screen.getByText(/at least 512 MiB/)).toBeTruthy();
      expect(openStreamSpy).toHaveBeenCalledTimes(1);

      // Must NOT retry in an infinite backoff loop.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(openStreamSpy).toHaveBeenCalledTimes(1);

      // Clicking "Try again" retries immediately and renders live stream once a JPEG arrives.
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(openStreamSpy).toHaveBeenCalledTimes(2);
      act(() => {
        controlled.push(
          encodeFrame(
            { seq: 1, w: 1280, h: 800, ts: 2000, mode: "idle", origin: "https://ok.example", url: "https://ok.example/" },
            new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          ),
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("Live")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Control status line and acknowledged input", () => {
  function withClipboard(readText: () => Promise<string>) {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
    return () => {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    };
  }

  it("says Connecting until the first picture, then pauses input and drops queued input when the stream drops", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:live-frame");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
      let streamCtl!: ReadableStreamDefaultController<Uint8Array>;
      vi.spyOn(browserApi, "openStream")
        .mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({ start: (c) => void (streamCtl = c) }), { status: 200 }))
        .mockImplementation(() => new Promise<Response>(() => {}));
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      const { stage } = renderControlledScreen("conv_status_1");

      // Headers alone are not a picture: input stays off.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Connecting. Input starts once the picture appears.")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Enter" }));
      await vi.advanceTimersByTimeAsync(100);
      expect(sendInputSpy).not.toHaveBeenCalled();

      await act(async () => {
        streamCtl.enqueue(encodeFrame({ seq: 1, w: 1280, h: 800, ts: 1, mode: "human-control" }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("You have control. Input is ready.")).toBeTruthy();

      // A key queued against the last picture, then the stream drops before the batch is sent.
      fireEvent.keyDown(stage, { key: "a", code: "KeyA" });
      await act(async () => {
        streamCtl.close();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText(/^Connection lost\. Input is paused until the picture is back\./)).toBeTruthy();
      await vi.advanceTimersByTimeAsync(100);
      expect(sendInputSpy).not.toHaveBeenCalled();

      // Nothing new gets through while it reconnects.
      fireEvent.keyDown(stage, { key: "b", code: "KeyB" });
      fireEvent.click(screen.getByRole("button", { name: "Enter" }));
      await vi.advanceTimersByTimeAsync(100);
      expect(sendInputSpy).not.toHaveBeenCalled();
      expect((screen.getByRole("button", { name: "Browser back" }) as HTMLButtonElement).disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the phone keyboard open through a reconnect, and never sends what was typed while input was paused", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:live-frame");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
      const picture = () => encodeFrame({ seq: 1, w: 1280, h: 800, ts: 1, mode: "human-control" }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
      let first!: ReadableStreamDefaultController<Uint8Array>;
      let second!: ReadableStreamDefaultController<Uint8Array>;
      vi.spyOn(browserApi, "openStream")
        .mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({ start: (c) => { first = c; c.enqueue(picture()); } }), { status: 200 }))
        .mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({ start: (c) => void (second = c) }), { status: 200 }))
        .mockImplementation(() => new Promise<Response>(() => {}));
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      renderControlledScreen("conv_kbd_reconnect");
      await waitForInputReady();

      const kbd = screen.getByLabelText("Mobile keyboard input") as HTMLTextAreaElement;
      kbd.focus();
      await act(async () => {
        first.close();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText(/^Connection lost\./)).toBeTruthy();
      expect(document.activeElement).toBe(kbd);

      // Typed while paused: dropped, and not held for later.
      fireEvent.change(kbd, { target: { value: " abc" } });
      await vi.advanceTimersByTimeAsync(100);
      expect(sendInputSpy).not.toHaveBeenCalled();

      // Reconnect (1 s backoff) and a new picture: typing resumes with only what is typed now.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      await act(async () => {
        second.enqueue(picture());
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("You have control. Input is ready.")).toBeTruthy();
      fireEvent.change(kbd, { target: { value: kbd.value + "d" } });
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy).toHaveBeenCalledTimes(1);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([{ t: "text", s: "d" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists what giving control back shares: page text, tabs and a covered screenshot in a direct chat; only site and title in a group", async () => {
    mockLiveStream();
    const session = { url: "https://shop.example/checkout?token=abc#step2", origin: "https://shop.example", title: "Checkout" };
    renderControlledScreen("conv_disclose_1", { extraSession: session });
    await waitForInputReady();
    fireEvent.click(screen.getByRole("button", { name: "Give control back" }));
    let card = screen.getByRole("region", { name: "Hand back browser control" });
    expect(card.textContent).toContain("Atlas and its model provider will get:");
    expect(card.textContent).toContain("https://shop.example/checkout (without anything after ? or #)");
    expect(card.textContent).not.toContain("token=abc");
    expect(card.textContent).toContain("The page's text and the list of open tabs.");
    expect(card.textContent).toContain("If they can't all be covered, no screenshot is sent.");
    expect(screen.getByText("Input is paused while you review what will be shared.")).toBeTruthy();

    cleanup();
    renderControlledScreen("conv_disclose_2", { extraSession: session, groupChat: true });
    fireEvent.click(screen.getByRole("button", { name: "Give control back" }));
    card = screen.getByRole("region", { name: "Hand back browser control" });
    expect(card.textContent).toContain("Everyone in this group will see a message with the site and page title:");
    expect(card.textContent).toContain("https://shop.example");
    expect(card.textContent).not.toContain("/checkout");
    expect(card.textContent).toContain("Not the page's text or a screenshot");
  });

  it("says when input is slow to reach the browser, and clears it once the server answers", async () => {
    vi.useFakeTimers();
    try {
      mockLiveStream();
      let resolveSend!: (v: { ok: true; epoch: number }) => void;
      vi.spyOn(browserApi, "sendInput").mockImplementation(() => new Promise((r) => { resolveSend = r; }));
      renderControlledScreen("conv_status_2");
      await waitForInputReady();

      fireEvent.click(screen.getByRole("button", { name: "Enter" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(screen.getByText("You have control. Input is ready.")).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(screen.getByText("Slow connection: your last input has not reached the browser yet.")).toBeTruthy();

      await act(async () => {
        resolveSend({ ok: true, epoch: 5 });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("You have control. Input is ready.")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports Paste only after the server accepts it, and says so when it does not", async () => {
    mockLiveStream();
    const restoreClipboard = withClipboard(() => Promise.resolve("hunter2"));
    try {
      let resolveSend!: (v: { ok: true; epoch: number }) => void;
      const sendInputSpy = vi.spyOn(browserApi, "sendInput")
        .mockImplementationOnce(() => new Promise((r) => { resolveSend = r; }))
        .mockRejectedValueOnce(new ApiError(502, "browser_unavailable", "The browser did not answer."));
      renderControlledScreen("conv_paste_1");
      await waitForInputReady();

      fireEvent.click(screen.getByRole("button", { name: "Paste" }));
      await vi.waitFor(() => expect(sendInputSpy).toHaveBeenCalledTimes(1));
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([{ t: "text", s: "hunter2" }]);
      expect(screen.getByText("Sending text…")).toBeTruthy();
      expect(screen.queryByText("Pasted into browser.")).toBeNull();
      resolveSend({ ok: true, epoch: 5 });
      expect(await screen.findByText("Pasted into browser.")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Paste" }));
      expect(await screen.findByText("The browser did not answer.")).toBeTruthy();
      expect(screen.getAllByText("Pasted into browser.")).toHaveLength(1);
    } finally {
      restoreClipboard();
    }
  });

  it("keeps typed text in the box when the server does not accept it, so it can be sent again", async () => {
    mockLiveStream();
    // A failed send re-reads the session; control has not changed.
    vi.spyOn(browserApi, "getSession").mockResolvedValue({
      computerId: "cmp_1",
      conversationId: "conv_type_1",
      profile: "conversation",
      mode: "human-control",
      epoch: 5,
      controller: { userId: "usr_1", name: "Alice", since: 1, private: true },
      origin: "https://app.example",
      url: "https://app.example/dashboard",
      targetId: "tgt-9",
      width: 1280,
      height: 800,
      updatedAt: 100,
    });
    const sendInputSpy = vi.spyOn(browserApi, "sendInput")
      .mockRejectedValueOnce(new ApiError(502, "browser_unavailable", "The browser did not answer."))
      .mockResolvedValueOnce({ ok: true, epoch: 5 });
    renderControlledScreen("conv_type_1");
    await waitForInputReady();

    fireEvent.click(screen.getByRole("button", { name: "Type…" }));
    const typeInput = screen.getByPlaceholderText(/Type or paste text/i) as HTMLInputElement;
    fireEvent.change(typeInput, { target: { value: "order 1182" } });
    fireEvent.click(screen.getByRole("button", { name: "Send and press Enter" }));
    expect(await screen.findByText("The browser did not answer.")).toBeTruthy();
    expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([
      { t: "text", s: "order 1182" },
      { t: "key", code: "Enter", key: "Enter", down: true, mods: 0 },
      { t: "key", code: "Enter", key: "Enter", down: false, mods: 0 },
    ]);
    expect(typeInput.value).toBe("order 1182");

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(typeInput.value).toBe(""));
    expect(sendInputSpy).toHaveBeenCalledTimes(2);
  });
});
