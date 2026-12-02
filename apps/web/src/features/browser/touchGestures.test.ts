import { describe, expect, it, vi } from "vitest";
import { InputBatcher } from "./frameParser.ts";
import {
  chunkText,
  clampTransform,
  classifyTwoFingerGesture,
  fitScreenSize,
  IDENTITY_TRANSFORM,
  moveCursorRelative,
  normalizedSurfacePos,
  panTransform,
  stepZoom,
  zoomAroundPoint,
} from "./touchGestures.ts";

describe("touchGestures & viewport math", () => {
  it("clamps zoom scale to [1, 4] and constrains translation within viewport bounds", () => {
    expect(clampTransform({ scale: 0.5, tx: 50, ty: 50 }, 300, 200)).toEqual(IDENTITY_TRANSFORM);
    expect(clampTransform({ scale: 10, tx: 40, ty: -9999 }, 300, 200)).toEqual({
      scale: 4,
      tx: 0,
      ty: -600,
    });
  });

  it("zooms around a specific anchor point so the pinched spot stays fixed on screen", () => {
    const next = zoomAroundPoint(IDENTITY_TRANSFORM, 2, 150, 100, 300, 200);
    expect(next).toEqual({ scale: 2, tx: -150, ty: -100 });
    // Anchor at (150, 100) still maps to surface local (150, 100).
    expect((150 - next.tx) / next.scale).toBeCloseTo(150);
    expect((100 - next.ty) / next.scale).toBeCloseTo(100);
  });

  it("pans locally when zoomed and spills excess movement into remote scroll deltas", () => {
    const zoomed = { scale: 2, tx: -100, ty: -50 };
    // Viewport 300x200 at 2x has pan range [-300, 0] x [-200, 0].
    const within = panTransform(zoomed, -50, -50, 300, 200);
    expect(within.next).toEqual({ scale: 2, tx: -150, ty: -100 });
    expect(within.spillX).toBe(0);
    expect(within.spillY).toBe(0);

    // Dragging past left/top edges returns exact overflow spill.
    const pastEdge = panTransform(zoomed, 160, 80, 300, 200);
    expect(pastEdge.next).toEqual({ scale: 2, tx: 0, ty: 0 });
    expect(pastEdge.spillX).toBe(60);
    expect(pastEdge.spillY).toBe(30);
  });

  it("maps zoomed & panned surface clicks accurately and rejects letterbox clicks", () => {
    // Simulated 2x zoomed rect shifted left by 100px and up by 50px (base 400x250 -> 800x500).
    const rect = { left: -100, top: -50, width: 800, height: 500 };
    expect(normalizedSurfacePos(300, 200, rect)).toEqual({ x: 0.5, y: 0.5 });
    // Outside surface (letterbox bar) returns null unless allowOutside is set.
    expect(normalizedSurfacePos(-120, 200, rect)).toBeNull();
    expect(normalizedSurfacePos(750, 200, rect)).toBeNull();
    expect(normalizedSurfacePos(-120, 200, rect, true)).toEqual({ x: 0, y: 0.5 });
  });

  it("chunks long pastes into <= 2000-char slices without splitting surrogate pairs", () => {
    expect(chunkText("a".repeat(5000), 2000).map((s) => s.length)).toEqual([2000, 2000, 1000]);
    const emoji = "😀"; // 2 UTF-16 code units
    const withBoundaryEmoji = "x".repeat(1999) + emoji + "y";
    const chunks = chunkText(withBoundaryEmoji, 2000);
    expect(chunks).toEqual(["x".repeat(1999), emoji + "y"]);
  });

  it("computes exact aspect-fitted dimensions for portrait, landscape, and keyboard-shrunk viewports", () => {
    // Portrait phone (390x600) fitting 1280x800 -> width-limited (390x243)
    expect(fitScreenSize(1280, 800, 390, 600)).toEqual({ width: 390, height: 243 });
    // Portrait with keyboard open (390x180) -> height-limited (288x180)
    expect(fitScreenSize(1280, 800, 390, 180)).toEqual({ width: 288, height: 180 });
    // Landscape phone (800x260) -> height-limited (416x260)
    expect(fitScreenSize(1280, 800, 800, 260)).toEqual({ width: 416, height: 260 });
    expect(fitScreenSize(1280, 800, 0, 260)).toBeNull();
  });

  it("moves trackpad cursor relatively with acceleration and clamps to [0, 1]", () => {
    const moved = moveCursorRelative({ x: 0.5, y: 0.5 }, 40, -25, 400, 250, 1.5);
    expect(moved.x).toBeCloseTo(0.65);
    expect(moved.y).toBeCloseTo(0.35);
    expect(moveCursorRelative({ x: 0.9, y: 0.1 }, 500, -500, 400, 250)).toEqual({ x: 1, y: 0 });
    expect(moveCursorRelative({ x: 0.5, y: 0.5 }, 10, 10, 0, 0)).toEqual({ x: 0.5, y: 0.5 });
  });

  it("distinguishes horizontal & vertical parallel scroll from symmetric & anchored pinch regardless of pointer order", () => {
    const startA = { x: 200, y: 160 };
    const startB = { x: 260, y: 160 };

    // Horizontal parallel swipe left by 20px: pointer A moves first -> stays undecided until B reports, then locks to scroll.
    expect(classifyTwoFingerGesture({ startA, startB, curA: { x: 180, y: 160 }, curB: startB, allowScroll: true })).toBe("undecided");
    expect(classifyTwoFingerGesture({ startA, startB, curA: { x: 180, y: 160 }, curB: { x: 240, y: 160 }, allowScroll: true })).toBe("scroll");

    // Reverse order (pointer B moves left first) -> still undecided until A reports, then scroll.
    expect(classifyTwoFingerGesture({ startA, startB, curA: startA, curB: { x: 240, y: 160 }, allowScroll: true })).toBe("undecided");
    expect(classifyTwoFingerGesture({ startA, startB, curA: { x: 180, y: 160 }, curB: { x: 240, y: 160 }, allowScroll: true })).toBe("scroll");

    // Vertical parallel swipe up by 30px in either order -> undecided after 1st finger, scroll after 2nd.
    expect(classifyTwoFingerGesture({ startA, startB, curA: { x: 200, y: 130 }, curB: startB, allowScroll: true })).toBe("undecided");
    expect(classifyTwoFingerGesture({ startA, startB, curA: { x: 200, y: 130 }, curB: { x: 260, y: 130 }, allowScroll: true })).toBe("scroll");

    // Symmetric pinch spread (both fingers move apart) -> pinch.
    expect(classifyTwoFingerGesture({ startA, startB, curA: { x: 180, y: 160 }, curB: { x: 280, y: 160 }, allowScroll: true })).toBe("pinch");

    // Anchored 1-finger spread (A stationary, B moves +50px from 100px apart) -> pinch.
    expect(classifyTwoFingerGesture({
      startA: { x: 250, y: 150 },
      startB: { x: 350, y: 150 },
      curA: { x: 250, y: 150 },
      curB: { x: 400, y: 150 },
      allowScroll: true,
    })).toBe("pinch");

    // Small 2-finger tap jitter -> stays undecided.
    expect(classifyTwoFingerGesture({ startA, startB, curA: { x: 202, y: 161 }, curB: { x: 259, y: 162 }, allowScroll: true })).toBe("undecided");
  });

  it("steps zoom cleanly up and down", () => {
    expect(stepZoom(1, 1)).toBe(1.5);
    expect(stepZoom(1.5, 1)).toBe(2);
    expect(stepZoom(4, 1)).toBe(4);
    expect(stepZoom(2, -1)).toBe(1.5);
    expect(stepZoom(1, -1)).toBe(1);
  });

  it("coalesces consecutive wheel events and discards queued events on clear()", () => {
    vi.useFakeTimers();
    try {
      const batches: unknown[][] = [];
      const batcher = new InputBatcher((events) => batches.push(events), { intervalMs: 40 });
      batcher.enqueue({ t: "wheel", dx: 10, dy: 25, x: 0.2, y: 0.3 });
      batcher.enqueue({ t: "wheel", dx: -4, dy: 15, x: 0.5, y: 0.6 });
      vi.advanceTimersByTime(45);
      expect(batches).toEqual([[{ t: "wheel", dx: 6, dy: 40, x: 0.5, y: 0.6 }]]);

      batcher.enqueue({ t: "text", s: "secret" });
      expect(batcher.hasPending()).toBe(true);
      batcher.clear();
      expect(batcher.hasPending()).toBe(false);
      vi.advanceTimersByTime(100);
      expect(batches).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
