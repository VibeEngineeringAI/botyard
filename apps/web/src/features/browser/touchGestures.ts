export interface ZoomTransform {
  scale: number;
  tx: number;
  ty: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export type TwoFingerClassification = "undecided" | "scroll" | "pinch";

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 4;
export const ZOOM_STEPS = [1, 1.5, 2, 3, 4] as const;
export const IDENTITY_TRANSFORM: ZoomTransform = { scale: 1, tx: 0, ty: 0 };
/** Slight scroll boost so scrolling a 1280x800 page on a ~390px phone feels responsive. */
export const DIRECT_SCROLL_BOOST = 1.4;
/** Relative pointer acceleration for Trackpad cursor mode on phones. */
export const TRACKPAD_ACCEL = 1.35;

/** Moves a normalized [0, 1] cursor by a relative CSS pixel delta across a stage of `(stageW, stageH)`. */
export function moveCursorRelative(
  current: { x: number; y: number },
  dxCss: number,
  dyCss: number,
  stageW: number,
  stageH: number,
  accel = TRACKPAD_ACCEL,
): { x: number; y: number } {
  if (stageW <= 0 || stageH <= 0) return current;
  return {
    x: Math.max(0, Math.min(1, current.x + (dxCss * accel) / stageW)),
    y: Math.max(0, Math.min(1, current.y + (dyCss * accel) / stageH)),
  };
}

/**
 * Classifies an undecided two-finger gesture using both fingers' individual displacements from landing.
 * Comparing both fingers prevents staggered pointermove events (finger A reported before finger B)
 * during horizontal or vertical parallel swipes from falsely locking into pinch zoom.
 */
export function classifyTwoFingerGesture(params: {
  startA: Point2D;
  startB: Point2D;
  curA: Point2D;
  curB: Point2D;
  allowScroll: boolean;
  tapSlopPx?: number;
  pinchRatioThreshold?: number;
}): TwoFingerClassification {
  const tapSlopPx = params.tapSlopPx ?? 12;
  const pinchRatioThreshold = params.pinchRatioThreshold ?? 0.16;

  const daX = params.curA.x - params.startA.x;
  const daY = params.curA.y - params.startA.y;
  const dbX = params.curB.x - params.startB.x;
  const dbY = params.curB.y - params.startB.y;
  const lenA = Math.hypot(daX, daY);
  const lenB = Math.hypot(dbX, dbY);

  const startDist = Math.max(1, Math.hypot(params.startB.x - params.startA.x, params.startB.y - params.startA.y));
  const curDist = Math.max(1, Math.hypot(params.curB.x - params.curA.x, params.curB.y - params.curA.y));
  const distChange = Math.abs(curDist - startDist);
  const distRatio = distChange / startDist;

  const startMidX = (params.startA.x + params.startB.x) / 2;
  const startMidY = (params.startA.y + params.startB.y) / 2;
  const curMidX = (params.curA.x + params.curB.x) / 2;
  const curMidY = (params.curA.y + params.curB.y) / 2;
  const midMoved = Math.hypot(curMidX - startMidX, curMidY - startMidY);

  if (lenA >= 4 && lenB >= 4) {
    const cos = (daX * dbX + daY * dbY) / (lenA * lenB);
    if (params.allowScroll && cos >= 0.45 && midMoved >= tapSlopPx) {
      return "scroll";
    }
    if (cos <= 0.35 && distChange >= 16 && distRatio >= pinchRatioThreshold) {
      return "pinch";
    }
    if (!params.allowScroll && (midMoved >= tapSlopPx || distChange >= tapSlopPx)) {
      return "pinch";
    }
    return "undecided";
  }

  // Only one finger has moved so far: wait for the second finger unless the spread/pinch is unambiguous.
  if (distChange >= 32 && distRatio >= 0.25) {
    return "pinch";
  }
  return "undecided";
}

/** Clamps scale to [1, 4] and keeps the zoomed surface covering the viewport without exposing empty margins. */
export function clampTransform(t: ZoomTransform, viewportW: number, viewportH: number): ZoomTransform {
  const scale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number.isFinite(t.scale) ? t.scale : 1));
  if (scale <= 1.001 || viewportW <= 0 || viewportH <= 0) {
    return IDENTITY_TRANSFORM;
  }
  const minTx = viewportW - viewportW * scale;
  const minTy = viewportH - viewportH * scale;
  return {
    scale,
    tx: Math.max(minTx, Math.min(0, Number.isFinite(t.tx) ? t.tx : 0)),
    ty: Math.max(minTy, Math.min(0, Number.isFinite(t.ty) ? t.ty : 0)),
  };
}

/**
 * Zooms to `nextScale` while keeping the viewport-local point `(anchorX, anchorY)` stationary on screen.
 */
export function zoomAroundPoint(
  current: ZoomTransform,
  nextScale: number,
  anchorX: number,
  anchorY: number,
  viewportW: number,
  viewportH: number,
): ZoomTransform {
  const clampedScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number.isFinite(nextScale) ? nextScale : 1));
  if (clampedScale <= 1.001 || viewportW <= 0 || viewportH <= 0) {
    return IDENTITY_TRANSFORM;
  }
  const ratio = clampedScale / (current.scale || 1);
  const tx = anchorX - (anchorX - current.tx) * ratio;
  const ty = anchorY - (anchorY - current.ty) * ratio;
  return clampTransform({ scale: clampedScale, tx, ty }, viewportW, viewportH);
}

/**
 * Pans the local zoomed surface by `(dx, dy)` in CSS pixels and returns any leftover movement (`spillX`, `spillY`)
 * once the viewport hits the surface edge, so a zoomed-in user can keep scrolling the remote page seamlessly.
 */
export function panTransform(
  current: ZoomTransform,
  dx: number,
  dy: number,
  viewportW: number,
  viewportH: number,
): { next: ZoomTransform; spillX: number; spillY: number } {
  if (current.scale <= 1.001 || viewportW <= 0 || viewportH <= 0) {
    return { next: IDENTITY_TRANSFORM, spillX: dx, spillY: dy };
  }
  const rawTx = current.tx + dx;
  const rawTy = current.ty + dy;
  const next = clampTransform({ scale: current.scale, tx: rawTx, ty: rawTy }, viewportW, viewportH);
  return {
    next,
    spillX: rawTx - next.tx,
    spillY: rawTy - next.ty,
  };
}

/**
 * Maps a viewport point `(clientX, clientY)` to normalized `[0, 1]` coordinates on the transformed surface rect.
 * Returns `null` when the point lies outside the rendered surface (e.g. on a letterbox bar) unless `allowOutside` is true.
 */
export function normalizedSurfacePos(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  allowOutside = false,
): { x: number; y: number } | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const rx = (clientX - rect.left) / rect.width;
  const ry = (clientY - rect.top) / rect.height;
  if (!allowOutside && (rx < 0 || rx > 1 || ry < 0 || ry > 1)) return null;
  return {
    x: Math.max(0, Math.min(1, rx)),
    y: Math.max(0, Math.min(1, ry)),
  };
}

/** Splits text into chunks of at most `maxChars` UTF-16 code units without splitting surrogate pairs. */
export function chunkText(text: string, maxChars = 2000): string[] {
  if (!text) return [];
  const limit = Math.max(2, maxChars);
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(text.length, i + limit);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      // Avoid splitting a high surrogate from its trailing low surrogate.
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

/**
 * Computes the exact aspect-ratio-fitted box for a remote screen of `(srcW, srcH)` inside a viewport `(vpW, vpH)`.
 */
export function fitScreenSize(srcW: number, srcH: number, vpW: number, vpH: number): { width: number; height: number } | null {
  if (srcW <= 0 || srcH <= 0 || vpW <= 0 || vpH <= 0) return null;
  const s = Math.min(vpW / srcW, vpH / srcH);
  return {
    width: Math.max(1, Math.floor(srcW * s)),
    height: Math.max(1, Math.floor(srcH * s)),
  };
}

/** Next zoom stop above or below `currentScale`. */
export function stepZoom(currentScale: number, direction: 1 | -1): number {
  if (direction > 0) {
    for (const s of ZOOM_STEPS) {
      if (s > currentScale + 0.05) return s;
    }
    return MAX_ZOOM;
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
    const s = ZOOM_STEPS[i]!;
    if (s < currentScale - 0.05) return s;
  }
  return MIN_ZOOM;
}
