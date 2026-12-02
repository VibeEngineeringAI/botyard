import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "../../lib/api.ts";
import { handleBack } from "../../lib/native.ts";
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

  it("drops incoming frames while createImageBitmap is in flight and revokes fallback ObjectURL on unmount", async () => {
    const f1 = encodeFrame({ seq: 1, w: 640, h: 480, ts: 1000, mode: "idle", origin: "https://one.example", url: "https://one.example/" }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    const f2 = encodeFrame({ seq: 2, w: 640, h: 480, ts: 1010, mode: "idle", origin: "https://two.example", url: "https://two.example/" }, new Uint8Array([0xff, 0xd8, 0x00, 0xd9]));
    const combined = new Uint8Array(f1.byteLength + f2.byteLength);
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);

    let resolveBitmap!: (value: ImageBitmap) => void;
    let rejectBitmap!: (err: Error) => void;
    const createBitmapSpy = vi.fn(() => new Promise<ImageBitmap>((resolve, reject) => {
      resolveBitmap = resolve;
      rejectBitmap = reject;
    }));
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

      // Both frames arrived in one chunk: second frame's JPEG decode must be dropped while first decode is in flight,
      // while origin metadata still updates to the latest frame.
      await screen.findByText("two.example");
      expect(createBitmapSpy).toHaveBeenCalledTimes(1);

      // Reject decode -> falls back to Blob ObjectURL, which MUST be revoked on unmount.
      rejectBitmap(new Error("decode failed"));
      await vi.waitFor(() => expect(createUrlSpy).toHaveBeenCalledTimes(1));
      unmount();
      expect(revokeUrlSpy).toHaveBeenCalledWith("blob:screen-fallback-1");
      void resolveBitmap;
    } finally {
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origCreateBitmap;
    }
  });
});

function renderControlledScreen(convId: string, opts: { botId?: string; extraSession?: Record<string, unknown> } = {}) {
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
          <ScreenView conversationId={convId} botId={opts.botId} botName="Atlas" canTakeControl={true} />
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
      vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      const { stage } = renderControlledScreen("conv_touch_1");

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
      vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      const { stage } = renderControlledScreen("conv_touch_2");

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
      vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      renderControlledScreen("conv_kbd_1");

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
      expect(typeInput.value).toBe("");
      await vi.advanceTimersByTimeAsync(60);
      expect(sendInputSpy.mock.calls[0]?.[1].events).toEqual([{ t: "text", s: "847291" }]);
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
    vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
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
    vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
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
      vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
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
      vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
      const sendInputSpy = vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
      const { stage } = renderControlledScreen("conv_trackpad_1");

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
