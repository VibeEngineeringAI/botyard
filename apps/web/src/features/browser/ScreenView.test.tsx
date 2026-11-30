import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FrameStreamParser, InputBatcher } from "./frameParser.ts";
import { extractOriginHost, stripBidi } from "./originDisplay.ts";
import { ScreenView } from "./ScreenView.tsx";
import { browserApi } from "./api.ts";
import { screenQueryKey } from "./useScreenSession.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { ToastProvider } from "../../ui/index.ts";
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
