import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { restoreBounds, saveBounds } from "./bounds.ts";

const dir = mkdtempSync(path.join(tmpdir(), "botyard-bounds-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function saved(value: unknown): string {
  const file = path.join(dir, `window-${n++}.json`);
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}

const hd = { x: 0, y: 0, width: 1920, height: 1080 };
const left = { x: -2560, y: -360, width: 2560, height: 1440 };
const above = { x: 0, y: -1080, width: 1920, height: 1080 };

it("moves a window that hangs off the bottom-right corner fully back inside the work area", () => {
  expect(restoreBounds(saved({ x: 1800, y: 1000, width: 1180, height: 800 }), hd, [hd]))
    .toEqual({ x: 740, y: 280, width: 1180, height: 800 });
});

it("keeps a window that is already fully visible exactly where it was", () => {
  expect(restoreBounds(saved({ x: 100, y: 50, width: 1180, height: 800 }), hd, [hd]))
    .toEqual({ x: 100, y: 50, width: 1180, height: 800 });
});

it("shrinks and repositions a window saved on a larger display that is now smaller", () => {
  const small = { x: 0, y: 0, width: 1024, height: 600 };
  expect(restoreBounds(saved({ x: 200, y: 100, width: 1600, height: 1000 }), small, [small]))
    .toEqual({ x: 0, y: 0, width: 1024, height: 600 });
});

it("respects a work area offset by a taskbar or menu bar", () => {
  const area = { x: 0, y: 25, width: 1440, height: 875 };
  expect(restoreBounds(saved({ x: -50, y: 0, width: 1180, height: 800 }), area, [area]))
    .toEqual({ x: 0, y: 25, width: 1180, height: 800 });
});

it("treats a window touching an edge from outside as offscreen and a 1px overlap as on the display", () => {
  expect(restoreBounds(saved({ x: 1920, y: 0, width: 1180, height: 800 }), hd, [hd])).toEqual({ width: 1180, height: 800 });
  expect(restoreBounds(saved({ x: 1919, y: 1079, width: 1180, height: 800 }), hd, [hd]))
    .toEqual({ x: 740, y: 280, width: 1180, height: 800 });
  expect(restoreBounds(saved({ x: 740, y: 280, width: 1180, height: 800 }), hd, [hd]))
    .toEqual({ x: 740, y: 280, width: 1180, height: 800 });
});

it("accepts the minimum window size and rejects anything smaller", () => {
  expect(restoreBounds(saved({ x: 10, y: 10, width: 320, height: 240 }), hd, [hd])).toEqual({ x: 10, y: 10, width: 320, height: 240 });
  expect(restoreBounds(saved({ x: 10, y: 10, width: 319, height: 240 }), hd, [hd])).toEqual({ width: 1180, height: 800 });
  expect(restoreBounds(saved({ x: 10, y: 10, width: 320, height: 239 }), hd, [hd])).toEqual({ width: 1180, height: 800 });
});

it("keeps a window on a monitor at negative coordinates", () => {
  expect(restoreBounds(saved({ x: -2000, y: -200, width: 1180, height: 800 }), hd, [hd, left]))
    .toEqual({ x: -2000, y: -200, width: 1180, height: 800 });
  expect(restoreBounds(saved({ x: 300, y: -900, width: 1180, height: 800 }), hd, [hd, above]))
    .toEqual({ x: 300, y: -900, width: 1180, height: 800 });
});

it("pulls a window partly past the outer edge of a negative-coordinate monitor back onto it", () => {
  expect(restoreBounds(saved({ x: -2700, y: -500, width: 1180, height: 800 }), hd, [hd, left]))
    .toEqual({ x: -2560, y: -360, width: 1180, height: 800 });
});

it("gives a window straddling two monitors to the one that shows most of it", () => {
  // 900px on the left monitor, 280px on the primary one.
  expect(restoreBounds(saved({ x: -900, y: 100, width: 1180, height: 800 }), hd, [hd, left]))
    .toEqual({ x: -1180, y: 100, width: 1180, height: 800 });
  // 280px on the left monitor, 900px on the primary one.
  expect(restoreBounds(saved({ x: -280, y: 100, width: 1180, height: 800 }), hd, [hd, left]))
    .toEqual({ x: 0, y: 100, width: 1180, height: 800 });
});

it("falls back to a centered default when the saved monitor is gone", () => {
  expect(restoreBounds(saved({ x: -2000, y: -200, width: 1180, height: 800 }), hd, [hd]))
    .toEqual({ width: 1180, height: 800 });
});

it("fits the fallback size to a primary display smaller than the default window", () => {
  const small = { x: 0, y: 0, width: 1024, height: 600 };
  expect(restoreBounds(path.join(dir, "missing.json"), small, [small])).toEqual({ width: 1024, height: 600 });
  expect(restoreBounds(saved({ x: 5000, y: 5000, width: 1180, height: 800 }), small, [small]))
    .toEqual({ width: 1024, height: 600 });
});

it("ignores missing, corrupt and implausible files", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const fallback = { width: 1180, height: 800 };
  expect(restoreBounds(path.join(dir, "missing.json"), hd, [hd])).toEqual(fallback);
  for (const bad of ["{", "null", "[]", "42", { x: 0, y: 0, width: 100, height: 100 }, { x: 0.5, y: 0, width: 1180, height: 800 },
    { x: "0", y: 0, width: 1180, height: 800 }, { x: 0, y: 0, width: 1180 }]) {
    expect(restoreBounds(saved(bad), hd, [hd])).toEqual(fallback);
  }
  expect(restoreBounds(saved({ x: 0, y: 0, width: 1180, height: 800 }), hd, [])).toEqual(fallback);
  expect(warn).not.toHaveBeenCalled();
  warn.mockRestore();
});

it("round-trips saved bounds", () => {
  const file = path.join(dir, "roundtrip.json");
  saveBounds(file, { x: -1500, y: 40, width: 1000, height: 700 });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ x: -1500, y: 40, width: 1000, height: 700 });
  expect(restoreBounds(file, hd, [hd, left])).toEqual({ x: -1500, y: 40, width: 1000, height: 700 });
});
