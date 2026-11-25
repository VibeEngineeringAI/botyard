import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Rectangle } from "electron";

export function restoreBounds(file: string, displays: Rectangle[]): Partial<Rectangle> {
  const fallback = { width: 1180, height: 800 };
  try {
    const { x, y, width, height } = JSON.parse(readFileSync(file, "utf8"));
    if (![x, y, width, height].every(Number.isSafeInteger) || width < 320 || height < 240) return fallback;
    const area = displays.find(a => x >= a.x && x + 100 <= a.x + a.width && y >= a.y && y + 50 <= a.y + a.height);
    return area ? { x, y, width: Math.min(width, area.width), height: Math.min(height, area.height) } : fallback;
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof TypeError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("Could not read the saved window position.");
    }
    return fallback;
  }
}

export function saveBounds(file: string, bounds: Rectangle): void {
  try {
    writeFileSync(file + ".new", JSON.stringify(bounds));
    renameSync(file + ".new", file);
  } catch {
    console.warn("Could not save the window position.");
  }
}
