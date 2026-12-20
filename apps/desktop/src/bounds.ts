import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Rectangle } from "electron";

const preferred = { width: 1180, height: 800 };

function overlap(a: Rectangle, b: Rectangle): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

// `primary` and `displays` are work areas in DIP. Without x and y, Electron centers the window on the primary display.
export function restoreBounds(file: string, primary: Rectangle, displays: Rectangle[]): Partial<Rectangle> {
  const fallback = { width: Math.min(preferred.width, primary.width), height: Math.min(preferred.height, primary.height) };
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("Could not read the saved window position.");
    }
    return fallback;
  }
  if (typeof saved !== "object" || saved === null) return fallback;
  const { x, y, width, height } = saved as Record<string, unknown>;
  if (![x, y, width, height].every(Number.isSafeInteger)) return fallback;
  const rect = { x, y, width, height } as Rectangle;
  if (rect.width < 320 || rect.height < 240) return fallback;

  // The display showing most of the window keeps it, so a layout spanning monitors at negative
  // coordinates survives; a window on no current display goes back to the primary one.
  let area: Rectangle | undefined;
  let best = 0;
  for (const candidate of displays) {
    const shared = overlap(rect, candidate);
    if (shared > best) [area, best] = [candidate, shared];
  }
  if (!area) return fallback;
  const w = Math.min(rect.width, area.width);
  const h = Math.min(rect.height, area.height);
  return {
    x: clamp(rect.x, area.x, area.x + area.width - w),
    y: clamp(rect.y, area.y, area.y + area.height - h),
    width: w,
    height: h,
  };
}

export function saveBounds(file: string, bounds: Rectangle): void {
  try {
    writeFileSync(file + ".new", JSON.stringify(bounds));
    renameSync(file + ".new", file);
  } catch {
    console.warn("Could not save the window position.");
  }
}
