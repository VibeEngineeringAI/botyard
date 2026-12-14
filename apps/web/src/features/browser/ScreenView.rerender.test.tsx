/**
 * The live browser view must not re-render for every video frame, mouse move or pinch step: frames
 * that carry the same page details change nothing, the remote pointer is drawn only in Trackpad mode
 * and straight onto its element, and a pinch draws onto the stage until the fingers lift.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Profiler } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { ToastProvider } from "../../ui/index.ts";
import { browserApi } from "./api.ts";
import { ScreenView } from "./ScreenView.tsx";
import { screenQueryKey } from "./useScreenSession.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const alice = { id: "usr_1", name: "Alice", email: "alice@example.com", role: "member" as const, disabled: false, hasPassword: true, createdAt: 1, updatedAt: 1 };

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

function renderScreen(convId: string, session: Record<string, unknown>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(screenQueryKey(convId), { conversationId: convId, epoch: 5, ...session });
  const commits = { n: 0 };
  const view = render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ViewerProvider user={alice}>
          <Profiler id="screen" onRender={() => void commits.n++}>
            <ScreenView conversationId={convId} botName="Atlas" canTakeControl={true} />
          </Profiler>
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...view, commits };
}

const controlled = { mode: "human-control", controller: { userId: "usr_1", name: "Alice" }, origin: "https://app.example", url: "https://app.example/", title: "App", targetId: "tgt-1" };

function stageOf() {
  const stage = screen.getByLabelText(/Interactive browser canvas/i);
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, width: 400, height: 250, right: 500, bottom: 300, x: 100, y: 50, toJSON: () => ({}) } as DOMRect);
  return stage;
}

it("does not re-render for video frames whose page details are unchanged", async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  vi.spyOn(browserApi, "openStream").mockResolvedValue(new Response(new ReadableStream({ start: (c) => void (stream = c) }), { status: 200 }));
  vi.stubGlobal("createImageBitmap", async () => ({ width: 640, height: 400, close() {} }));
  const meta = { w: 640, h: 400, mode: "idle", origin: "https://one.example", url: "https://one.example/", title: "One" };
  const { commits } = renderScreen("conv_frames", { mode: "idle" });
  await act(async () => {
    stream.enqueue(encodeFrame({ seq: 1, ts: 1, ...meta }, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(await screen.findByText("one.example")).toBeTruthy();
  await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  const before = commits.n;
  // One frame per read, as a live stream delivers them.
  for (let i = 2; i < 40; i++) {
    await act(async () => {
      stream.enqueue(encodeFrame({ seq: i, ts: i, ...meta }, new Uint8Array([0xff, 0xd8, i, 0xd9])));
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  // React may render once to find the state unchanged (its eager bail-out needs an idle fiber); not once per frame.
  expect(commits.n - before).toBeLessThanOrEqual(1);

  // A new page still shows.
  await act(async () => {
    stream.enqueue(encodeFrame({ seq: 40, ts: 40, ...meta, origin: "https://two.example", url: "https://two.example/" }, new Uint8Array([0xff, 0xd8, 0xd9])));
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(await screen.findByText("two.example")).toBeTruthy();
});

it("moves the mouse without re-rendering, and draws the pointer only in Trackpad mode, once per frame", async () => {
  // Input is accepted only once a picture is on screen.
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mouse-frame");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(browserApi, "openStream").mockImplementation(async () => new Response(new ReadableStream({
    start: (c) => c.enqueue(encodeFrame({ seq: 1, w: 1280, h: 800, ts: 1, mode: "human-control" }, new Uint8Array([0xff, 0xd8, 0xd9]))),
  }), { status: 200 }));
  vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const { commits } = renderScreen("conv_mouse", controlled);
  await screen.findByText("You have control. Input is ready.");
  const stage = stageOf();
  const before = commits.n;
  for (let i = 0; i < 20; i++) fireEvent.mouseMove(stage, { clientX: 120 + i * 10, clientY: 100 });
  expect(commits.n - before).toBe(0);
  // Direct mode draws no pointer, so nothing is scheduled for it.
  expect(frames).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "Trackpad" }));
  const cursor = screen.getByTestId("trackpad-cursor");
  const afterSwitch = commits.n;
  for (let i = 0; i < 20; i++) fireEvent.mouseMove(stage, { clientX: 300, clientY: 60 + i * 10 });
  expect(commits.n - afterSwitch).toBe(0);
  expect(frames).toHaveLength(1);
  act(() => frames.splice(0).forEach((cb) => cb(0)));
  // (300 - 100) / 400 and (250 - 50) / 250: the last position.
  expect(cursor.style.left).toBe("50%");
  expect(cursor.style.top).toBe("80%");
});

it("pinches without re-rendering per move, and shows the zoom level once the fingers lift", async () => {
  vi.spyOn(browserApi, "openStream").mockImplementation(() => new Promise<Response>(() => {}));
  vi.spyOn(browserApi, "sendInput").mockResolvedValue({ ok: true, epoch: 5 });
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const { commits } = renderScreen("conv_pinch", { mode: "idle" });
  const stage = screen.getByLabelText(/Live browser canvas/i);
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, width: 400, height: 250, right: 500, bottom: 300, x: 100, y: 50, toJSON: () => ({}) } as DOMRect);
  const touch = (type: string, pointerId: number, clientX: number, clientY: number) =>
    fireEvent(stage, new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch", pointerId, clientX, clientY }));
  touch("pointerdown", 1, 250, 175);
  touch("pointerdown", 2, 350, 175);
  const before = commits.n;
  for (let i = 1; i <= 10; i++) {
    touch("pointermove", 1, 250 - i * 8, 175);
    touch("pointermove", 2, 350 + i * 8, 175);
  }
  expect(commits.n - before).toBe(0);
  act(() => frames.splice(0).forEach((cb) => cb(0)));
  expect(stage.style.transform).toMatch(/scale\(/);
  touch("pointerup", 1, 170, 175);
  touch("pointerup", 2, 430, 175);
  const level = Number(screen.getByLabelText("Screen zoom level").textContent!.replace("%", ""));
  expect(level).toBeGreaterThan(150);
});
